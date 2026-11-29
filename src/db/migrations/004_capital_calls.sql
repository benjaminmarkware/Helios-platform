-- Capital calls: investor lines split by purpose, posting rules, and one notice per investor per event.

-- Each investor line is split by purpose (investment, management fee, expenses, ...).
-- Every purpose is allocated across investors separately, so BOTH the investor rows and the purpose
-- columns reconcile exactly to the amounts the GP set.
CREATE TABLE investor_line_amount (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  investor_line_id        uuid NOT NULL REFERENCES investor_line(id),
  purpose                 text NOT NULL,
  amount_cents            bigint NOT NULL CHECK (amount_cents > 0),
  is_rounding_adjustment  boolean NOT NULL DEFAULT false,
  UNIQUE (investor_line_id, purpose)
);

CREATE TRIGGER investor_line_amount_append_only
  BEFORE UPDATE OR DELETE ON investor_line_amount
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

CREATE TRIGGER investor_line_amount_audit
  AFTER INSERT ON investor_line_amount
  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- An investor line's amount must equal the sum of its purpose amounts (checked at commit).
CREATE FUNCTION check_investor_line_purposes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  s bigint;
BEGIN
  SELECT coalesce(sum(amount_cents), 0) INTO s FROM investor_line_amount WHERE investor_line_id = NEW.id;
  IF s <> NEW.amount_cents THEN
    RAISE EXCEPTION 'Investor line refused: amount % does not equal its purpose amounts %', NEW.amount_cents, s
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER investor_line_purposes_reconcile
  AFTER INSERT ON investor_line
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_investor_line_purposes();

-- Investor lines can only be written while their event is approved (i.e. being posted).
CREATE FUNCTION check_investor_line_event_approved() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT fe.status FROM event_component c JOIN fund_event fe ON fe.id = c.fund_event_id WHERE c.id = NEW.component_id)
     <> 'approved' THEN
    RAISE EXCEPTION 'Investor lines can only be created for an approved fund event' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER investor_line_event_approved
  BEFORE INSERT ON investor_line
  FOR EACH ROW EXECUTE FUNCTION check_investor_line_event_approved();

-- Fund event status can only move along the allowed path:
--   draft -> pending_approval -> approved -> posted
--   pending_approval -> draft (sent back);  draft | pending_approval -> cancelled
CREATE OR REPLACE FUNCTION check_fund_event_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Fund events cannot be deleted; cancel them instead' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status IN ('posted', 'cancelled') THEN
    RAISE EXCEPTION 'Fund event is % and can no longer change', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'draft' AND NEW.status IN ('pending_approval', 'cancelled'))
    OR (OLD.status = 'pending_approval' AND NEW.status IN ('approved', 'draft', 'cancelled'))
    OR (OLD.status = 'approved' AND NEW.status = 'posted')
  ) THEN
    RAISE EXCEPTION 'A fund event cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.fund_id, NEW.event_type, NEW.event_date, NEW.due_date, NEW.prepared_by)
       IS DISTINCT FROM (OLD.fund_id, OLD.event_type, OLD.event_date, OLD.due_date, OLD.prepared_by) THEN
    RAISE EXCEPTION 'A fund event''s details can only change while it is a draft' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- When an event is posted, every vehicle component and every purpose must reconcile to its investor lines.
CREATE FUNCTION check_fund_event_posted_reconciles() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad record;
BEGIN
  IF NEW.status <> 'posted' OR OLD.status = 'posted' THEN RETURN NULL; END IF;
  SELECT ca.component_id, ca.purpose, ca.amount_cents AS set_cents, coalesce(sum(la.amount_cents), 0) AS lines_cents
    INTO bad
  FROM event_component c
  JOIN event_component_amount ca ON ca.component_id = c.id
  LEFT JOIN investor_line il ON il.component_id = c.id
  LEFT JOIN investor_line_amount la ON la.investor_line_id = il.id AND la.purpose = ca.purpose
  WHERE c.fund_event_id = NEW.id
  GROUP BY ca.component_id, ca.purpose, ca.amount_cents
  HAVING coalesce(sum(la.amount_cents), 0) <> ca.amount_cents
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Fund event refused: % lines total % cents but % cents was set', bad.purpose, bad.lines_cents, bad.set_cents
      USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM event_component WHERE fund_event_id = NEW.id) THEN
    RAISE EXCEPTION 'Fund event refused: it has no vehicle components' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER fund_event_posted_reconciles
  AFTER UPDATE ON fund_event
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_fund_event_posted_reconciles();

-- One notice per investor per event.
CREATE UNIQUE INDEX document_one_notice_per_event
  ON document (document_type, fund_event_id, commitment_id)
  WHERE fund_event_id IS NOT NULL;
