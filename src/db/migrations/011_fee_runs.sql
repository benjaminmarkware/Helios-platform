-- Milestone 2, part 1 (docs/SPEC-M2-FEES.md): the quarterly management fee run.

-- Fee journals have their own source.
ALTER TABLE journal DROP CONSTRAINT journal_source_type_check;
ALTER TABLE journal ADD CONSTRAINT journal_source_type_check CHECK (source_type IN
  ('capital_call', 'distribution', 'cash_receipt', 'payment', 'valuation', 'quarter_end', 'manual', 'reversal', 'management_fee'));

-- A registry change that adds any standard accounts a fund's vehicles are missing (vehicles made before the chart grew).
ALTER TABLE change_request DROP CONSTRAINT change_request_kind_check;
ALTER TABLE change_request ADD CONSTRAINT change_request_kind_check CHECK (kind IN (
  'create_client', 'create_fund', 'create_investor', 'update_investor_entity', 'verify_banking', 'create_commitment',
  'set_fee_terms', 'add_standard_accounts'));

-- One fee run per fund per quarter. Prepared by one person (the calculation is stored with a fingerprint);
-- approved by another, when it is recalculated and must match exactly before anything posts.
CREATE TABLE fee_run (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id          uuid NOT NULL REFERENCES fund(id),
  quarter_start    date NOT NULL,
  charge_date      date NOT NULL,
  fee_terms_id     uuid NOT NULL REFERENCES fund_fee_terms(id),
  proposal         jsonb NOT NULL,
  fingerprint      text NOT NULL,
  status           text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'approved', 'rejected')),
  prepared_by      uuid NOT NULL REFERENCES app_user(id),
  prepared_at      timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES app_user(id),
  decided_at       timestamptz,
  rejection_reason text,
  CONSTRAINT fee_run_quarter_start CHECK (extract(day FROM quarter_start) = 1 AND extract(month FROM quarter_start) IN (1, 4, 7, 10)),
  CONSTRAINT fee_run_charge_in_quarter CHECK (charge_date >= quarter_start AND charge_date < quarter_start + interval '3 months'),
  CONSTRAINT fee_run_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT fee_run_decision_recorded CHECK (status = 'prepared' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT fee_run_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> '')
);

-- No double charging: at most one live (prepared or approved) run per fund per quarter.
CREATE UNIQUE INDEX fee_run_one_per_quarter ON fee_run (fund_id, quarter_start) WHERE status IN ('prepared', 'approved');

CREATE FUNCTION check_fee_run_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'prepared' THEN
    RAISE EXCEPTION 'This fee run has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.fund_id, NEW.quarter_start, NEW.charge_date, NEW.fee_terms_id, NEW.proposal, NEW.fingerprint, NEW.prepared_by)
     IS DISTINCT FROM (OLD.fund_id, OLD.quarter_start, OLD.charge_date, OLD.fee_terms_id, OLD.proposal, OLD.fingerprint, OLD.prepared_by) THEN
    RAISE EXCEPTION 'A fee run cannot be edited; reject it and prepare a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER fee_run_rules BEFORE UPDATE ON fee_run FOR EACH ROW EXECUTE FUNCTION check_fee_run_update();
CREATE TRIGGER fee_run_no_delete BEFORE DELETE ON fee_run FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER fee_run_audit AFTER INSERT OR UPDATE ON fee_run FOR EACH ROW EXECUTE FUNCTION audit_row();

-- What an approved run charged each vehicle. Offsets applied here are what carry-forward is measured against.
CREATE TABLE fee_run_vehicle (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fee_run_id                uuid NOT NULL REFERENCES fee_run(id),
  vehicle_id                uuid NOT NULL REFERENCES vehicle(id),
  gross_fee_cents           bigint NOT NULL CHECK (gross_fee_cents >= 0),
  offset_applied_cents      bigint NOT NULL CHECK (offset_applied_cents >= 0 AND offset_applied_cents <= gross_fee_cents),
  net_fee_cents             bigint NOT NULL,
  gst_cents                 bigint NOT NULL CHECK (gst_cents >= 0),
  ritc_cents                bigint NOT NULL CHECK (ritc_cents >= 0),
  non_recoverable_gst_cents bigint NOT NULL CHECK (non_recoverable_gst_cents >= 0),
  owed_cents                bigint NOT NULL,
  journal_id                uuid REFERENCES journal(id),
  UNIQUE (fee_run_id, vehicle_id),
  CONSTRAINT fee_run_vehicle_net CHECK (net_fee_cents = gross_fee_cents - offset_applied_cents),
  CONSTRAINT fee_run_vehicle_gst CHECK (gst_cents = ritc_cents + non_recoverable_gst_cents),
  CONSTRAINT fee_run_vehicle_owed CHECK (owed_cents = net_fee_cents + gst_cents)
);

CREATE TRIGGER fee_run_vehicle_append_only BEFORE UPDATE OR DELETE ON fee_run_vehicle FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER fee_run_vehicle_audit AFTER INSERT ON fee_run_vehicle FOR EACH ROW EXECUTE FUNCTION audit_row();
