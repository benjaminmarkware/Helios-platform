-- Milestone 2, part 1 (docs/SPEC-M2-FEES.md): management fee terms and fee offsets.

-- Fee terms are registry data: they change only through an approved change request.
ALTER TABLE change_request DROP CONSTRAINT change_request_kind_check;
ALTER TABLE change_request ADD CONSTRAINT change_request_kind_check CHECK (kind IN (
                     'create_client', 'create_fund', 'create_investor', 'update_investor_entity',
                     'verify_banking', 'create_commitment', 'set_fee_terms'));

-- Fee terms per fund, effective from the start of a quarter. A change adds a new row from a later quarter;
-- earlier rows are never edited, so every past fee can be re-explained from the terms then in force.
-- Rates are integers: ppm = parts per million (2% = 20000); bp = basis points of a percentage (75% = 7500).
CREATE TABLE fund_fee_terms (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id                    uuid NOT NULL REFERENCES fund(id),
  effective_from             date NOT NULL,
  rate_investment_period_ppm integer NOT NULL CHECK (rate_investment_period_ppm BETWEEN 0 AND 1000000),
  rate_post_period_ppm       integer NOT NULL CHECK (rate_post_period_ppm BETWEEN 0 AND 1000000),
  investment_period_end      date NOT NULL,
  default_fee_vehicle_id     uuid NOT NULL REFERENCES vehicle(id),
  ritc_bp                    integer NOT NULL CHECK (ritc_bp BETWEEN 0 AND 10000),
  offset_transaction_bp      integer NOT NULL CHECK (offset_transaction_bp BETWEEN 0 AND 10000),
  offset_monitoring_bp       integer NOT NULL CHECK (offset_monitoring_bp BETWEEN 0 AND 10000),
  offset_director_bp         integer NOT NULL CHECK (offset_director_bp BETWEEN 0 AND 10000),
  offset_break_bp            integer NOT NULL CHECK (offset_break_bp BETWEEN 0 AND 10000),
  offset_other_bp            integer NOT NULL CHECK (offset_other_bp BETWEEN 0 AND 10000),
  prepared_by                uuid NOT NULL REFERENCES app_user(id),
  approved_by                uuid NOT NULL REFERENCES app_user(id),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fee_terms_quarter_start CHECK (extract(day FROM effective_from) = 1 AND extract(month FROM effective_from) IN (1, 4, 7, 10)),
  CONSTRAINT fee_terms_maker_checker CHECK (approved_by <> prepared_by),
  UNIQUE (fund_id, effective_from)
);

CREATE FUNCTION check_fee_terms_vehicle() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vehicle WHERE id = NEW.default_fee_vehicle_id AND fund_id = NEW.fund_id) THEN
    RAISE EXCEPTION 'The default fee vehicle must be one of this fund''s vehicles' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Fee terms are never edited; add new terms from a later quarter' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER fund_fee_terms_maker_checker BEFORE INSERT OR UPDATE OR DELETE ON fund_fee_terms
  FOR EACH ROW EXECUTE FUNCTION require_approved_change();
CREATE TRIGGER fund_fee_terms_rules BEFORE INSERT OR UPDATE ON fund_fee_terms FOR EACH ROW EXECUTE FUNCTION check_fee_terms_vehicle();
CREATE TRIGGER fund_fee_terms_audit AFTER INSERT ON fund_fee_terms FOR EACH ROW EXECUTE FUNCTION audit_row();

-- Fees the manager (or its affiliates) received from portfolio companies, recorded against the vehicle that holds
-- the investment. The offset (amount x the fund's percentage for the fee type, in force on the date received) is
-- fixed when recorded. Prepared by one person, approved by another. Applied to fee runs in a later step.
CREATE TABLE offsettable_fee (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id          uuid NOT NULL REFERENCES fund(id),
  vehicle_id       uuid NOT NULL REFERENCES vehicle(id),
  received_date    date NOT NULL,
  company          text NOT NULL CHECK (trim(company) <> ''),
  fee_type         text NOT NULL CHECK (fee_type IN ('transaction', 'monitoring', 'director', 'break', 'other')),
  amount_cents     bigint NOT NULL CHECK (amount_cents > 0),
  offset_bp        integer NOT NULL CHECK (offset_bp BETWEEN 0 AND 10000),
  offset_cents     bigint NOT NULL CHECK (offset_cents >= 0 AND offset_cents <= amount_cents),
  note             text,
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected')),
  prepared_by      uuid NOT NULL REFERENCES app_user(id),
  prepared_at      timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES app_user(id),
  decided_at       timestamptz,
  rejection_reason text,
  CONSTRAINT offsettable_fee_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT offsettable_fee_decision_recorded CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT offsettable_fee_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> '')
);

CREATE FUNCTION check_offsettable_fee() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM vehicle WHERE id = NEW.vehicle_id AND fund_id = NEW.fund_id) THEN
      RAISE EXCEPTION 'The vehicle must belong to this fund' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'This offsettable fee has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.fund_id, NEW.vehicle_id, NEW.received_date, NEW.company, NEW.fee_type, NEW.amount_cents, NEW.offset_bp, NEW.offset_cents, NEW.prepared_by)
     IS DISTINCT FROM (OLD.fund_id, OLD.vehicle_id, OLD.received_date, OLD.company, OLD.fee_type, OLD.amount_cents, OLD.offset_bp, OLD.offset_cents, OLD.prepared_by) THEN
    RAISE EXCEPTION 'An offsettable fee cannot be edited; reject it and record a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER offsettable_fee_rules BEFORE INSERT OR UPDATE ON offsettable_fee FOR EACH ROW EXECUTE FUNCTION check_offsettable_fee();
CREATE TRIGGER offsettable_fee_no_delete BEFORE DELETE ON offsettable_fee FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER offsettable_fee_audit AFTER INSERT OR UPDATE ON offsettable_fee FOR EACH ROW EXECUTE FUNCTION audit_row();
