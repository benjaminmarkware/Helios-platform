-- Milestone 2, part 1, step 3 (docs/SPEC-M2-FEES.md): the manager, paying the manager, and reversing a fee run.

-- The manager (management company) is registry data. One manager can manage several funds.
CREATE TABLE manager (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name                  text NOT NULL CHECK (trim(legal_name) <> ''),
  abn                         text,
  bank_account_name           text,
  bsb                         text CHECK (bsb ~ '^\d{3}-?\d{3}$'),
  bank_account_number         text CHECK (bank_account_number ~ '^\d{4,10}$'),
  banking_verified            boolean NOT NULL DEFAULT false,
  banking_verified_by         uuid REFERENCES app_user(id),
  banking_verified_at         timestamptz,
  banking_verification_method text CHECK (banking_verification_method IN ('phone_callback', 'signed_form', 'portal', 'bank_letter')),
  created_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT manager_banking_verification_recorded CHECK (
    NOT banking_verified OR (banking_verified_by IS NOT NULL AND banking_verified_at IS NOT NULL AND banking_verification_method IS NOT NULL))
);

ALTER TABLE fund ADD COLUMN manager_id uuid REFERENCES manager(id);

CREATE TRIGGER manager_maker_checker BEFORE INSERT OR UPDATE OR DELETE ON manager FOR EACH ROW EXECUTE FUNCTION require_approved_change();
CREATE TRIGGER manager_banking_reset BEFORE UPDATE ON manager FOR EACH ROW EXECUTE FUNCTION reset_banking_verification();
CREATE TRIGGER manager_audit AFTER INSERT OR UPDATE OR DELETE ON manager FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE change_request DROP CONSTRAINT change_request_kind_check;
ALTER TABLE change_request ADD CONSTRAINT change_request_kind_check CHECK (kind IN (
  'create_client', 'create_fund', 'create_investor', 'update_investor_entity', 'verify_banking', 'create_commitment',
  'set_fee_terms', 'add_standard_accounts', 'create_manager', 'update_manager', 'verify_manager_banking', 'set_fund_manager'));

-- A fee run can be reversed (see fee_run_reversal). A reversed run no longer counts: its quarter can be run again
-- and the offsets it applied are available again.
ALTER TABLE fee_run DROP CONSTRAINT fee_run_status_check;
ALTER TABLE fee_run ADD CONSTRAINT fee_run_status_check CHECK (status IN ('prepared', 'approved', 'rejected', 'reversed'));

CREATE OR REPLACE FUNCTION check_fee_run_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'approved' AND NEW.status = 'reversed' THEN
    IF NOT EXISTS (SELECT 1 FROM fee_run_reversal WHERE fee_run_id = OLD.id AND status = 'approved') THEN
      RAISE EXCEPTION 'A fee run can only be reversed by an approved reversal' USING ERRCODE = 'P0001';
    END IF;
  ELSIF OLD.status <> 'prepared' THEN
    RAISE EXCEPTION 'This fee run has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.fund_id, NEW.quarter_start, NEW.charge_date, NEW.fee_terms_id, NEW.proposal, NEW.fingerprint, NEW.prepared_by, NEW.decided_by, NEW.decided_at)
     IS DISTINCT FROM (OLD.fund_id, OLD.quarter_start, OLD.charge_date, OLD.fee_terms_id, OLD.proposal, OLD.fingerprint, OLD.prepared_by,
                       CASE WHEN OLD.status = 'approved' THEN OLD.decided_by ELSE NEW.decided_by END,
                       CASE WHEN OLD.status = 'approved' THEN OLD.decided_at ELSE NEW.decided_at END) THEN
    RAISE EXCEPTION 'A fee run cannot be edited; reject it and prepare a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- Reversing an approved fee run: prepared by one person with a reason, approved by another.
CREATE TABLE fee_run_reversal (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fee_run_id       uuid NOT NULL REFERENCES fee_run(id),
  reason           text NOT NULL CHECK (trim(reason) <> ''),
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected')),
  prepared_by      uuid NOT NULL REFERENCES app_user(id),
  prepared_at      timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES app_user(id),
  decided_at       timestamptz,
  rejection_reason text,
  CONSTRAINT fee_run_reversal_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT fee_run_reversal_decision_recorded CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT fee_run_reversal_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> '')
);
CREATE UNIQUE INDEX fee_run_reversal_one_live ON fee_run_reversal (fee_run_id) WHERE status IN ('requested', 'approved');

CREATE FUNCTION check_decision_only_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'This has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'decided_by', 'decided_at', 'rejection_reason', 'paid_bank_account_name', 'paid_bsb', 'paid_bank_account_number'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'decided_by', 'decided_at', 'rejection_reason', 'paid_bank_account_name', 'paid_bsb', 'paid_bank_account_number']) THEN
    RAISE EXCEPTION 'This cannot be edited; reject it and prepare a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER fee_run_reversal_rules BEFORE UPDATE ON fee_run_reversal FOR EACH ROW EXECUTE FUNCTION check_decision_only_update();
CREATE TRIGGER fee_run_reversal_no_delete BEFORE DELETE ON fee_run_reversal FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER fee_run_reversal_audit AFTER INSERT OR UPDATE ON fee_run_reversal FOR EACH ROW EXECUTE FUNCTION audit_row();

-- Paying the manager: one payment covers one or more approved fee runs; each vehicle pays what it owes from its cash.
CREATE TABLE manager_payment (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id                  uuid NOT NULL REFERENCES fund(id),
  manager_id               uuid NOT NULL REFERENCES manager(id),
  payment_date             date NOT NULL,
  status                   text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'paid', 'rejected')),
  prepared_by              uuid NOT NULL REFERENCES app_user(id),
  prepared_at              timestamptz NOT NULL DEFAULT now(),
  decided_by               uuid REFERENCES app_user(id),
  decided_at               timestamptz,
  rejection_reason         text,
  -- The account actually paid, as the approver saw and approved it.
  paid_bank_account_name   text,
  paid_bsb                 text,
  paid_bank_account_number text,
  CONSTRAINT manager_payment_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT manager_payment_decision_recorded CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT manager_payment_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> ''),
  CONSTRAINT manager_payment_paid_to_recorded CHECK (status <> 'paid' OR (paid_bsb IS NOT NULL AND paid_bank_account_number IS NOT NULL))
);

CREATE TRIGGER manager_payment_rules BEFORE UPDATE ON manager_payment FOR EACH ROW EXECUTE FUNCTION check_decision_only_update();
CREATE TRIGGER manager_payment_no_delete BEFORE DELETE ON manager_payment FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER manager_payment_audit AFTER INSERT OR UPDATE ON manager_payment FOR EACH ROW EXECUTE FUNCTION audit_row();

-- What a payment pays, per fee run and vehicle. `live` is true unless the payment was rejected, so a fee run's
-- amount for a vehicle can be in at most one live payment.
CREATE TABLE manager_payment_item (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  manager_payment_id uuid NOT NULL REFERENCES manager_payment(id),
  fee_run_id         uuid NOT NULL REFERENCES fee_run(id),
  vehicle_id         uuid NOT NULL REFERENCES vehicle(id),
  amount_cents       bigint NOT NULL CHECK (amount_cents > 0),
  live               boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX manager_payment_item_once ON manager_payment_item (fee_run_id, vehicle_id) WHERE live;

CREATE FUNCTION check_payment_item_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (OLD.live AND NOT NEW.live) OR (to_jsonb(NEW) - 'live') IS DISTINCT FROM (to_jsonb(OLD) - 'live') THEN
    RAISE EXCEPTION 'A payment item cannot be edited' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM manager_payment WHERE id = OLD.manager_payment_id AND status = 'rejected') THEN
    RAISE EXCEPTION 'A payment item is only released when its payment is rejected' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER manager_payment_item_rules BEFORE UPDATE ON manager_payment_item FOR EACH ROW EXECUTE FUNCTION check_payment_item_update();
CREATE TRIGGER manager_payment_item_no_delete BEFORE DELETE ON manager_payment_item FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER manager_payment_item_audit AFTER INSERT OR UPDATE ON manager_payment_item FOR EACH ROW EXECUTE FUNCTION audit_row();
