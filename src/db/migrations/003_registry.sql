-- Registry under maker-checker.
--
-- Every create or change to the registry (clients, funds, vehicles, accounts, investors, investor
-- entities, commitments) must be applied from an APPROVED change request, by its approver, who is not
-- the person who prepared it. The database refuses any registry write made outside an approved change,
-- so the rule cannot be skipped by a bug or a direct database edit through the application.

CREATE TABLE change_request (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL CHECK (kind IN (
                     'create_client', 'create_fund', 'create_investor', 'update_investor_entity',
                     'verify_banking', 'create_commitment')),
  payload          jsonb NOT NULL,
  summary          text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  prepared_by      uuid NOT NULL REFERENCES app_user(id),
  prepared_at      timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES app_user(id),
  decided_at       timestamptz,
  rejection_reason text,
  applied_at       timestamptz,
  result           jsonb,
  CONSTRAINT change_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT change_decision_recorded CHECK (status = 'pending' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT change_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> ''),
  CONSTRAINT change_applied_only_if_approved CHECK (applied_at IS NULL OR status = 'approved')
);

-- A change request's content can never change after it is prepared; a decision is final; it is applied once.
CREATE FUNCTION check_change_request_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.summary <> OLD.summary
     OR NEW.prepared_by <> OLD.prepared_by OR NEW.prepared_at <> OLD.prepared_at THEN
    RAISE EXCEPTION 'A change request''s content cannot be edited; reject it and prepare a new one'
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'pending' AND (NEW.status <> OLD.status OR NEW.decided_by IS DISTINCT FROM OLD.decided_by) THEN
    RAISE EXCEPTION 'This change request has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.applied_at IS NOT NULL THEN
    RAISE EXCEPTION 'This change request has already been applied' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER change_request_rules
  BEFORE UPDATE ON change_request
  FOR EACH ROW EXECUTE FUNCTION check_change_request_update();

CREATE TRIGGER change_request_no_delete
  BEFORE DELETE ON change_request
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

CREATE TRIGGER change_request_audit
  AFTER INSERT OR UPDATE ON change_request
  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- Registry writes must happen while applying an approved, not-yet-applied change, by its approver.
CREATE FUNCTION require_approved_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cr_text text := current_setting('helios.change_request', true);
  cr change_request%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% records cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF cr_text IS NULL OR cr_text = '' THEN
    RAISE EXCEPTION 'Changes to % need an approved change request (maker-checker)', TG_TABLE_NAME
      USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO cr FROM change_request WHERE id = cr_text::uuid;
  IF cr.id IS NULL OR cr.status <> 'approved' OR cr.applied_at IS NOT NULL THEN
    RAISE EXCEPTION 'Changes to % need an approved change request that has not been applied yet', TG_TABLE_NAME
      USING ERRCODE = 'P0001';
  END IF;
  IF cr.decided_by <> current_actor() THEN
    RAISE EXCEPTION 'Only the approver of a change request can apply it' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['client', 'fund', 'vehicle', 'account', 'investor', 'investor_entity', 'commitment'] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION require_approved_change()',
      t || '_maker_checker', t);
  END LOOP;
END;
$$;

-- Banking details (needed for payment instructions and distributions).
ALTER TABLE vehicle
  ADD COLUMN bank_account_name text,
  ADD COLUMN bsb text CHECK (bsb ~ '^\d{3}-?\d{3}$'),
  ADD COLUMN bank_account_number text CHECK (bank_account_number ~ '^\d{4,10}$');

ALTER TABLE investor_entity
  ADD COLUMN bank_account_name text,
  ADD COLUMN bsb text CHECK (bsb ~ '^\d{3}-?\d{3}$'),
  ADD COLUMN bank_account_number text CHECK (bank_account_number ~ '^\d{4,10}$'),
  ADD COLUMN banking_verified_by uuid REFERENCES app_user(id),
  ADD COLUMN banking_verified_at timestamptz,
  ADD COLUMN banking_verification_method text
    CHECK (banking_verification_method IN ('phone_callback', 'signed_form', 'portal', 'bank_letter')),
  ADD CONSTRAINT banking_verification_recorded CHECK (
    NOT banking_verified
    OR (banking_verified_by IS NOT NULL AND banking_verified_at IS NOT NULL AND banking_verification_method IS NOT NULL)
  );

-- Changing bank details always clears verification: new details must be verified again.
CREATE FUNCTION reset_banking_verification() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.bsb, NEW.bank_account_number, NEW.bank_account_name)
     IS DISTINCT FROM (OLD.bsb, OLD.bank_account_number, OLD.bank_account_name) THEN
    NEW.banking_verified := false;
    NEW.banking_verified_by := NULL;
    NEW.banking_verified_at := NULL;
    NEW.banking_verification_method := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER investor_entity_banking_reset
  BEFORE UPDATE ON investor_entity
  FOR EACH ROW EXECUTE FUNCTION reset_banking_verification();

-- A commitment can only be active if the investor entity's KYC is approved.
CREATE FUNCTION check_commitment_kyc() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'active'
     AND (SELECT kyc_status FROM investor_entity WHERE id = NEW.investor_entity_id) <> 'approved' THEN
    RAISE EXCEPTION 'Commitment refused: the investor entity''s KYC is not approved' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER commitment_kyc
  BEFORE INSERT OR UPDATE ON commitment
  FOR EACH ROW EXECUTE FUNCTION check_commitment_kyc();
