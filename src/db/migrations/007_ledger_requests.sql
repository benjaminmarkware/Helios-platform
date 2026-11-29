-- Ledger requests: manual journals, reversals and period reopening, prepared by one person and
-- approved by another at a different time. Until now these needed both people in the same call; the admin
-- interface needs the request to wait for its approver. Approval runs the existing ledger functions with
-- preparedBy = the request's preparer and approvedBy = the approver, so every ledger rule still applies.

CREATE TABLE ledger_request (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL CHECK (kind IN ('post_journal', 'reverse_journal', 'reopen_period')),
  vehicle_id       uuid NOT NULL REFERENCES vehicle(id),
  summary          text NOT NULL CHECK (trim(summary) <> ''),
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected')),
  prepared_by      uuid NOT NULL REFERENCES app_user(id),
  prepared_at      timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES app_user(id),
  decided_at       timestamptz,
  rejection_reason text,
  result_journal_id uuid REFERENCES journal(id),
  CONSTRAINT ledger_request_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT ledger_request_decision_recorded CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT ledger_request_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> '')
);

CREATE FUNCTION check_ledger_request_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'This request has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.prepared_by <> OLD.prepared_by OR NEW.vehicle_id <> OLD.vehicle_id THEN
    RAISE EXCEPTION 'A request cannot be edited; reject it and prepare a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_request_rules BEFORE UPDATE ON ledger_request FOR EACH ROW EXECUTE FUNCTION check_ledger_request_update();
CREATE TRIGGER ledger_request_no_delete BEFORE DELETE ON ledger_request FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER ledger_request_audit AFTER INSERT OR UPDATE ON ledger_request FOR EACH ROW EXECUTE FUNCTION audit_row();
