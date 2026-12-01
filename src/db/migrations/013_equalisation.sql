-- Milestone 2, part 2 (docs/SPEC-M2-EQUALISATION.md): equalisation closings for late closers.

ALTER TABLE journal DROP CONSTRAINT journal_source_type_check;
ALTER TABLE journal ADD CONSTRAINT journal_source_type_check CHECK (source_type IN
  ('capital_call', 'distribution', 'cash_receipt', 'payment', 'valuation', 'quarter_end', 'manual', 'reversal', 'management_fee', 'equalisation'));

-- A closing brings every commitment awaiting equalisation level with the earlier investors. Prepared by one person
-- (the calculation and its fingerprint are stored); approved by another, when it is recalculated and must match.
CREATE TABLE equalisation_closing (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id           uuid NOT NULL REFERENCES fund(id),
  catch_up_date     date NOT NULL,
  interest_rate_ppm integer NOT NULL CHECK (interest_rate_ppm BETWEEN 0 AND 1000000),
  gp_choice         jsonb NOT NULL,
  proposal          jsonb NOT NULL,
  fingerprint       text NOT NULL,
  status            text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'approved', 'rejected')),
  prepared_by       uuid NOT NULL REFERENCES app_user(id),
  prepared_at       timestamptz NOT NULL DEFAULT now(),
  decided_by        uuid REFERENCES app_user(id),
  decided_at        timestamptz,
  rejection_reason  text,
  CONSTRAINT equalisation_closing_maker_checker CHECK (decided_by IS NULL OR decided_by <> prepared_by),
  CONSTRAINT equalisation_closing_decision_recorded CHECK (status = 'prepared' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT equalisation_closing_rejection_reason CHECK (status <> 'rejected' OR coalesce(trim(rejection_reason), '') <> '')
);
CREATE UNIQUE INDEX equalisation_closing_one_prepared ON equalisation_closing (fund_id) WHERE status = 'prepared';

CREATE FUNCTION check_closing_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'prepared' THEN
    RAISE EXCEPTION 'This closing has already been %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'decided_by', 'decided_at', 'rejection_reason'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'decided_by', 'decided_at', 'rejection_reason']) THEN
    RAISE EXCEPTION 'A closing cannot be edited; reject it and prepare a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER equalisation_closing_rules BEFORE UPDATE ON equalisation_closing FOR EACH ROW EXECUTE FUNCTION check_closing_update();
CREATE TRIGGER equalisation_closing_no_delete BEFORE DELETE ON equalisation_closing FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER equalisation_closing_audit AFTER INSERT OR UPDATE ON equalisation_closing FOR EACH ROW EXECUTE FUNCTION audit_row();

-- The commitments a closing equalises. A commitment is equalised by at most one approved closing.
CREATE TABLE equalisation_closing_commitment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  closing_id    uuid NOT NULL REFERENCES equalisation_closing(id),
  commitment_id uuid NOT NULL REFERENCES commitment(id),
  UNIQUE (closing_id, commitment_id)
);
CREATE TRIGGER equalisation_closing_commitment_append_only BEFORE UPDATE OR DELETE ON equalisation_closing_commitment
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER equalisation_closing_commitment_audit AFTER INSERT ON equalisation_closing_commitment FOR EACH ROW EXECUTE FUNCTION audit_row();

-- Commitments that joined after the fund's first close and have not yet been equalised by an approved closing.
CREATE VIEW v_commitment_awaiting_equalisation AS
SELECT c.id AS commitment_id, c.fund_id, c.close_date, c.amount_cents
FROM commitment c
WHERE c.status = 'active'
  AND c.close_date > (SELECT min(c2.close_date) FROM commitment c2 WHERE c2.fund_id = c.fund_id AND c2.status = 'active')
  AND NOT EXISTS (
    SELECT 1 FROM equalisation_closing_commitment ecc JOIN equalisation_closing ec ON ec.id = ecc.closing_id
    WHERE ecc.commitment_id = c.id AND ec.status = 'approved');
