-- Distributions: recallable amounts per investor, reconciliation on posting, and one payment per vehicle.

ALTER TABLE investor_line_amount
  ADD COLUMN recallable_cents bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT line_recallable_within_amount CHECK (recallable_cents >= 0 AND recallable_cents <= amount_cents);

-- On posting, every vehicle and purpose must reconcile — amounts AND recallable amounts.
CREATE OR REPLACE FUNCTION check_fund_event_posted_reconciles() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad record;
BEGIN
  IF NEW.status <> 'posted' OR OLD.status = 'posted' THEN RETURN NULL; END IF;
  SELECT ca.purpose, ca.amount_cents AS set_cents, ca.recallable_cents AS set_recallable,
         coalesce(sum(la.amount_cents), 0) AS lines_cents, coalesce(sum(la.recallable_cents), 0) AS lines_recallable
    INTO bad
  FROM event_component c
  JOIN event_component_amount ca ON ca.component_id = c.id
  LEFT JOIN investor_line il ON il.component_id = c.id
  LEFT JOIN investor_line_amount la ON la.investor_line_id = il.id AND la.purpose = ca.purpose
  WHERE c.fund_event_id = NEW.id
  GROUP BY ca.component_id, ca.purpose, ca.amount_cents, ca.recallable_cents
  HAVING coalesce(sum(la.amount_cents), 0) <> ca.amount_cents
      OR coalesce(sum(la.recallable_cents), 0) <> ca.recallable_cents
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Fund event refused: % lines total % cents (% recallable) but % cents (% recallable) was set',
      bad.purpose, bad.lines_cents, bad.lines_recallable, bad.set_cents, bad.set_recallable
      USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM event_component WHERE fund_event_id = NEW.id) THEN
    RAISE EXCEPTION 'Fund event refused: it has no vehicle components' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;

-- A distribution is paid once per vehicle.
CREATE UNIQUE INDEX journal_one_payment_per_event_vehicle
  ON journal (source_id, vehicle_id) WHERE source_type = 'payment';

-- Paying a distribution is its own maker-checker step: one person requests payment, another approves it,
-- and approval posts the payment journals. Payment is refused unless every payee's bank details are verified.
CREATE TABLE payment_batch (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_event_id  uuid NOT NULL REFERENCES fund_event(id),
  payment_date   date NOT NULL,
  status         text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'paid', 'rejected')),
  requested_by   uuid NOT NULL REFERENCES app_user(id),
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid REFERENCES app_user(id),
  decided_at     timestamptz,
  rejection_reason text,
  CONSTRAINT payment_maker_checker CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CONSTRAINT payment_decision_recorded CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT payment_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> '')
);

-- One live payment request per distribution (a rejected request frees it for a new one).
CREATE UNIQUE INDEX payment_batch_one_live_per_event ON payment_batch (fund_event_id) WHERE status <> 'rejected';

CREATE FUNCTION check_payment_batch_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'This payment has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.fund_event_id, NEW.payment_date, NEW.requested_by) IS DISTINCT FROM (OLD.fund_event_id, OLD.payment_date, OLD.requested_by) THEN
    RAISE EXCEPTION 'A payment request cannot be edited; reject it and request again' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payment_batch_rules
  BEFORE UPDATE ON payment_batch
  FOR EACH ROW EXECUTE FUNCTION check_payment_batch_update();

CREATE TRIGGER payment_batch_no_delete
  BEFORE DELETE ON payment_batch
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

CREATE TRIGGER payment_batch_audit
  AFTER INSERT OR UPDATE ON payment_batch
  FOR EACH ROW EXECUTE FUNCTION audit_row();
