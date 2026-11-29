-- Quarter-end: call receipts, the period close (inputs, checks, approval) and the rule that a period
-- can only be locked by an approved close whose checks all passed.

-- ---------------------------------------------------------------------------
-- Call receipts: money received from investors against their call lines. Prepared by one person,
-- approved by another; approval posts Dr Cash at bank / Cr Capital call receivable.
-- ---------------------------------------------------------------------------

CREATE TABLE receipt_batch (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'posted', 'rejected')),
  prepared_by      uuid NOT NULL REFERENCES app_user(id),
  prepared_at      timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES app_user(id),
  decided_at       timestamptz,
  rejection_reason text,
  CONSTRAINT receipt_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT receipt_decision_recorded CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT receipt_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> '')
);

CREATE TABLE call_receipt (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id          uuid NOT NULL REFERENCES receipt_batch(id),
  investor_line_id  uuid NOT NULL REFERENCES investor_line(id),
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  received_date     date NOT NULL
);

-- Receipts can never exceed what was called on the line (counting live, i.e. not rejected, receipts).
CREATE FUNCTION check_receipt_within_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  called bigint;
  received bigint;
  etype text;
BEGIN
  SELECT il.amount_cents, fe.event_type INTO called, etype
  FROM investor_line il JOIN event_component ec ON ec.id = il.component_id JOIN fund_event fe ON fe.id = ec.fund_event_id
  WHERE il.id = NEW.investor_line_id;
  IF etype <> 'capital_call' THEN
    RAISE EXCEPTION 'Receipts can only be recorded against capital call lines' USING ERRCODE = 'P0001';
  END IF;
  SELECT coalesce(sum(r.amount_cents), 0) INTO received
  FROM call_receipt r JOIN receipt_batch b ON b.id = r.batch_id
  WHERE r.investor_line_id = NEW.investor_line_id AND b.status <> 'rejected';
  IF received > called THEN
    RAISE EXCEPTION 'Receipt refused: receipts of % cents would exceed the % cents called on this line', received, called
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER call_receipt_within_line
  AFTER INSERT ON call_receipt
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_receipt_within_line();

CREATE FUNCTION check_receipt_batch_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'This receipt batch has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER receipt_batch_rules BEFORE UPDATE ON receipt_batch FOR EACH ROW EXECUTE FUNCTION check_receipt_batch_update();
CREATE TRIGGER receipt_batch_no_delete BEFORE DELETE ON receipt_batch FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER call_receipt_append_only BEFORE UPDATE OR DELETE ON call_receipt FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER receipt_batch_audit AFTER INSERT OR UPDATE ON receipt_batch FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER call_receipt_audit AFTER INSERT ON call_receipt FOR EACH ROW EXECUTE FUNCTION audit_row();

-- What each call line has received so far (posted receipts only) and what is still outstanding.
CREATE VIEW v_call_line_receipts AS
SELECT il.id AS investor_line_id,
       il.amount_cents AS called_cents,
       coalesce(sum(r.amount_cents) FILTER (WHERE b.status = 'posted'), 0)::bigint AS received_cents,
       (il.amount_cents - coalesce(sum(r.amount_cents) FILTER (WHERE b.status = 'posted'), 0))::bigint AS outstanding_cents
FROM investor_line il
JOIN event_component ec ON ec.id = il.component_id
JOIN fund_event fe ON fe.id = ec.fund_event_id AND fe.event_type = 'capital_call'
LEFT JOIN call_receipt r ON r.investor_line_id = il.id
LEFT JOIN receipt_batch b ON b.id = r.batch_id
GROUP BY il.id;

-- ---------------------------------------------------------------------------
-- Period close: the administrator's inputs (bank statement balance, investment fair value from the
-- underlying statements), the checks the system ran, and the approval. One person prepares, another approves.
-- ---------------------------------------------------------------------------

ALTER TABLE period ADD COLUMN reopened_at timestamptz;

CREATE TABLE period_close (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_id                   uuid NOT NULL REFERENCES period(id),
  bank_statement_balance_cents bigint NOT NULL,
  investments_fair_value_cents bigint NOT NULL CHECK (investments_fair_value_cents >= 0),
  note                        text,
  status                      text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'approved', 'rejected')),
  prepared_by                 uuid NOT NULL REFERENCES app_user(id),
  prepared_at                 timestamptz NOT NULL DEFAULT now(),
  decided_by                  uuid REFERENCES app_user(id),
  decided_at                  timestamptz,
  rejection_reason            text,
  checks                      jsonb,
  CONSTRAINT close_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT close_decision_recorded CHECK (status = 'prepared' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT close_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> ''),
  CONSTRAINT close_approved_has_checks CHECK (status <> 'approved' OR checks IS NOT NULL)
);

CREATE UNIQUE INDEX period_close_one_open_per_period ON period_close (period_id) WHERE status = 'prepared';

CREATE FUNCTION check_period_close_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'prepared' THEN
    RAISE EXCEPTION 'This close has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.period_id, NEW.bank_statement_balance_cents, NEW.investments_fair_value_cents, NEW.prepared_by)
     IS DISTINCT FROM (OLD.period_id, OLD.bank_statement_balance_cents, OLD.investments_fair_value_cents, OLD.prepared_by) THEN
    RAISE EXCEPTION 'A prepared close cannot be edited; reject it and prepare a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER period_close_rules BEFORE UPDATE ON period_close FOR EACH ROW EXECUTE FUNCTION check_period_close_update();
CREATE TRIGGER period_close_no_delete BEFORE DELETE ON period_close FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER period_close_audit AFTER INSERT OR UPDATE ON period_close FOR EACH ROW EXECUTE FUNCTION audit_row();

-- A period can only be locked by an approved close (decided after any reopening) whose checks all passed.
CREATE FUNCTION check_period_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'locked' AND OLD.status <> 'locked' THEN
    IF NOT EXISTS (
      SELECT 1 FROM period_close pc
      WHERE pc.period_id = NEW.id AND pc.status = 'approved'
        AND (pc.checks ->> 'allPassed')::boolean IS TRUE
        AND pc.decided_at >= coalesce(NEW.reopened_at, '-infinity'::timestamptz)
    ) THEN
      RAISE EXCEPTION 'A period can only be locked by an approved quarter-end close whose checks all passed'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.status = 'locked' AND NEW.status <> 'locked' THEN
    NEW.reopened_at := now();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER period_lock_rules BEFORE UPDATE ON period FOR EACH ROW EXECUTE FUNCTION check_period_lock();

-- One capital statement per investor per period end.
CREATE UNIQUE INDEX document_one_statement_per_period
  ON document (commitment_id, period_end) WHERE document_type = 'capital_statement';
