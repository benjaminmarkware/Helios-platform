-- Helios Platform — Milestone 1 foundation schema.
--
-- Design rules enforced HERE, in the database, so no application bug can break them:
--   * Money is integer cents (bigint). No floating point anywhere.
--   * Journals and journal lines are append-only: UPDATE and DELETE are refused.
--   * A journal must balance to the cent (debits = credits) and have at least two lines,
--     checked when the transaction commits, so a journal posts whole or not at all.
--   * No posting into a period that is not open (quarter-end journals may post while 'closing').
--   * Maker-checker: the approver of a journal or fund event can never be its preparer.
--   * Every change to a business table writes an append-only audit event naming who did it.
--     A write with no named actor is refused.
--   * Balances are never stored; they are sums of posted journal lines.
--
-- Sign convention for journal_line.amount_cents: debit = positive, credit = negative.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------------
-- Audit: who did what, when. Append-only.
-- ---------------------------------------------------------------------------

CREATE TABLE app_user (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       text NOT NULL UNIQUE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_event (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id    uuid NOT NULL REFERENCES app_user(id),
  table_name  text NOT NULL,
  row_id      text NOT NULL,
  action      text NOT NULL CHECK (action IN ('insert', 'update', 'delete')),
  before      jsonb,
  after       jsonb
);

-- The acting user for the current transaction: SELECT set_config('helios.actor', '<uuid>', true);
CREATE FUNCTION current_actor() RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v text := current_setting('helios.actor', true);
BEGIN
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'No actor set: every change must name who made it (set helios.actor)'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN v::uuid;
END;
$$;

CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rid text;
BEGIN
  rid := CASE WHEN TG_OP = 'DELETE' THEN (to_jsonb(OLD) ->> 'id') ELSE (to_jsonb(NEW) ->> 'id') END;
  INSERT INTO audit_event (actor_id, table_name, row_id, action, before, after)
  VALUES (
    current_actor(),
    TG_TABLE_NAME,
    rid,
    lower(TG_OP),
    CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END
  );
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE FUNCTION refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed. Correct it with a reversing entry.', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'P0001';
END;
$$;

CREATE TRIGGER audit_event_append_only
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ---------------------------------------------------------------------------
-- Registry
-- ---------------------------------------------------------------------------

CREATE TABLE client (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  abn         text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fund (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid NOT NULL REFERENCES client(id),
  name        text NOT NULL,
  currency    char(3) NOT NULL DEFAULT 'AUD',
  vintage     integer,
  is_test     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vehicle (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id          uuid NOT NULL REFERENCES fund(id),
  code             text NOT NULL,
  name             text NOT NULL,
  vehicle_type     text NOT NULL CHECK (vehicle_type IN
                     ('limited_partnership', 'vclp', 'esvclp', 'unit_trust', 'company', 'other')),
  accounting_basis text NOT NULL CHECK (accounting_basis IN ('capital_account', 'units')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (fund_id, code)
);

CREATE TABLE investor (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE investor_entity (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  investor_id       uuid NOT NULL REFERENCES investor(id),
  legal_name        text NOT NULL,
  kyc_status        text NOT NULL DEFAULT 'pending' CHECK (kyc_status IN ('pending', 'approved', 'expired')),
  banking_verified  boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- A commitment is a fixed amount to the FUND, not to a vehicle.
CREATE TABLE commitment (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id            uuid NOT NULL REFERENCES fund(id),
  investor_entity_id uuid NOT NULL REFERENCES investor_entity(id),
  amount_cents       bigint NOT NULL CHECK (amount_cents > 0),
  close_date         date NOT NULL,
  status             text NOT NULL DEFAULT 'pending_approval'
                       CHECK (status IN ('pending_approval', 'active', 'transferred', 'closed', 'cancelled')),
  prepared_by        uuid NOT NULL REFERENCES app_user(id),
  approved_by        uuid REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commitment_maker_checker CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CONSTRAINT commitment_active_needs_approval CHECK (status = 'pending_approval' OR approved_by IS NOT NULL)
);

-- Position = commitment x vehicle: where called capital actually sits. No balance columns.
CREATE TABLE position (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commitment_id  uuid NOT NULL REFERENCES commitment(id),
  vehicle_id     uuid NOT NULL REFERENCES vehicle(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (commitment_id, vehicle_id)
);

CREATE FUNCTION check_position_same_fund() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT fund_id FROM commitment WHERE id = NEW.commitment_id)
     IS DISTINCT FROM (SELECT fund_id FROM vehicle WHERE id = NEW.vehicle_id) THEN
    RAISE EXCEPTION 'Position refused: commitment and vehicle belong to different funds' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER position_same_fund
  BEFORE INSERT OR UPDATE ON position
  FOR EACH ROW EXECUTE FUNCTION check_position_same_fund();

-- ---------------------------------------------------------------------------
-- Ledger: accounts, periods, journals
-- ---------------------------------------------------------------------------

CREATE TABLE account (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id         uuid NOT NULL REFERENCES vehicle(id),
  code               text NOT NULL,
  name               text NOT NULL,
  account_type       text NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  -- What the account is used for, so engines and balance views never depend on names.
  role               text,
  -- Equity accounts that make up investor capital accounts must name a position on every line.
  requires_position  boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vehicle_id, code),
  UNIQUE (vehicle_id, role)
);

CREATE TABLE period (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id          uuid NOT NULL REFERENCES vehicle(id),
  start_date          date NOT NULL,
  end_date            date NOT NULL,
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closing', 'locked')),
  locked_by           uuid REFERENCES app_user(id),
  locked_at           timestamptz,
  reopen_requested_by uuid REFERENCES app_user(id),
  reopen_approved_by  uuid REFERENCES app_user(id),
  reopen_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date),
  CONSTRAINT period_locked_has_locker CHECK (status <> 'locked' OR (locked_by IS NOT NULL AND locked_at IS NOT NULL)),
  CONSTRAINT period_no_overlap EXCLUDE USING gist
    (vehicle_id WITH =, daterange(start_date, end_date, '[]') WITH &&)
);

CREATE FUNCTION check_period_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.vehicle_id <> OLD.vehicle_id OR NEW.start_date <> OLD.start_date OR NEW.end_date <> OLD.end_date THEN
    RAISE EXCEPTION 'A period''s vehicle and dates cannot change once created' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'locked' AND NEW.status <> 'locked' THEN
    IF NEW.reopen_requested_by IS NULL OR NEW.reopen_approved_by IS NULL
       OR NEW.reopen_requested_by = NEW.reopen_approved_by
       OR coalesce(trim(NEW.reopen_reason), '') = '' THEN
      RAISE EXCEPTION 'Reopening a locked period needs a requester, a different approver and a reason'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER period_change_rules
  BEFORE UPDATE ON period
  FOR EACH ROW EXECUTE FUNCTION check_period_change();

-- A posted journal. There are no draft journals: proposals live in the engines until validated.
CREATE TABLE journal (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id          uuid NOT NULL REFERENCES vehicle(id),
  period_id           uuid NOT NULL REFERENCES period(id),
  journal_date        date NOT NULL,
  description         text NOT NULL,
  source_type         text NOT NULL CHECK (source_type IN
                        ('capital_call', 'distribution', 'cash_receipt', 'payment', 'valuation',
                         'quarter_end', 'manual', 'reversal')),
  source_id           uuid,
  prepared_by         uuid NOT NULL REFERENCES app_user(id),
  approved_by         uuid NOT NULL REFERENCES app_user(id),
  reverses_journal_id uuid REFERENCES journal(id),
  reason              text,
  posted_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_maker_checker CHECK (approved_by <> prepared_by),
  CONSTRAINT journal_reversal_has_reason CHECK (
    (source_type = 'reversal') = (reverses_journal_id IS NOT NULL)
    AND (reverses_journal_id IS NULL OR coalesce(trim(reason), '') <> '')
  )
);

CREATE TABLE journal_line (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id    uuid NOT NULL REFERENCES journal(id),
  account_id    uuid NOT NULL REFERENCES account(id),
  position_id   uuid REFERENCES position(id),
  amount_cents  bigint NOT NULL CHECK (amount_cents <> 0),  -- debit positive, credit negative
  memo          text
);

CREATE INDEX journal_line_journal ON journal_line (journal_id);
CREATE INDEX journal_line_position ON journal_line (position_id) WHERE position_id IS NOT NULL;
CREATE INDEX journal_line_account ON journal_line (account_id);

-- Journal header rules: period belongs to the vehicle, date inside it, period open.
CREATE FUNCTION check_journal_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p period%ROWTYPE;
BEGIN
  SELECT * INTO p FROM period WHERE id = NEW.period_id;
  IF p.vehicle_id <> NEW.vehicle_id THEN
    RAISE EXCEPTION 'Journal refused: period belongs to a different vehicle' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.journal_date < p.start_date OR NEW.journal_date > p.end_date THEN
    RAISE EXCEPTION 'Journal refused: date % is outside its period (% to %)', NEW.journal_date, p.start_date, p.end_date
      USING ERRCODE = 'P0001';
  END IF;
  IF p.status = 'locked' THEN
    RAISE EXCEPTION 'Journal refused: period % to % is locked', p.start_date, p.end_date USING ERRCODE = 'P0001';
  END IF;
  IF p.status = 'closing' AND NEW.source_type <> 'quarter_end' THEN
    RAISE EXCEPTION 'Journal refused: period is closing; only quarter-end journals may post' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER journal_insert_rules
  BEFORE INSERT ON journal
  FOR EACH ROW EXECUTE FUNCTION check_journal_insert();

-- Line rules: account and position belong to the journal's vehicle; capital accounts name a position.
CREATE FUNCTION check_journal_line_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  j_vehicle uuid;
  a account%ROWTYPE;
  pos_vehicle uuid;
BEGIN
  SELECT vehicle_id INTO j_vehicle FROM journal WHERE id = NEW.journal_id;
  SELECT * INTO a FROM account WHERE id = NEW.account_id;
  IF a.vehicle_id <> j_vehicle THEN
    RAISE EXCEPTION 'Journal line refused: account % belongs to a different vehicle', a.code USING ERRCODE = 'P0001';
  END IF;
  IF a.requires_position AND NEW.position_id IS NULL THEN
    RAISE EXCEPTION 'Journal line refused: account % needs an investor position', a.code USING ERRCODE = 'P0001';
  END IF;
  IF NOT a.requires_position AND NEW.position_id IS NOT NULL THEN
    RAISE EXCEPTION 'Journal line refused: account % does not take an investor position', a.code USING ERRCODE = 'P0001';
  END IF;
  IF NEW.position_id IS NOT NULL THEN
    SELECT vehicle_id INTO pos_vehicle FROM position WHERE id = NEW.position_id;
    IF pos_vehicle <> j_vehicle THEN
      RAISE EXCEPTION 'Journal line refused: position belongs to a different vehicle' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER journal_line_insert_rules
  BEFORE INSERT ON journal_line
  FOR EACH ROW EXECUTE FUNCTION check_journal_line_insert();

-- Balance check at COMMIT: every journal touched in the transaction must have 2+ lines summing to zero.
CREATE FUNCTION assert_journal_balanced(jid uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  n integer;
  total bigint;
BEGIN
  SELECT count(*), coalesce(sum(amount_cents), 0) INTO n, total FROM journal_line WHERE journal_id = jid;
  IF n < 2 THEN
    RAISE EXCEPTION 'Journal % refused: it needs at least two lines (has %)', jid, n USING ERRCODE = 'P0001';
  END IF;
  IF total <> 0 THEN
    RAISE EXCEPTION 'Journal % refused: debits and credits differ by % cents', jid, total USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE FUNCTION check_journal_balanced_header() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_journal_balanced(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION check_journal_balanced_line() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_journal_balanced(NEW.journal_id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER journal_balanced_on_header
  AFTER INSERT ON journal
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_balanced_header();

CREATE CONSTRAINT TRIGGER journal_balanced_on_line
  AFTER INSERT ON journal_line
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_balanced_line();

-- Append-only ledger.
CREATE TRIGGER journal_append_only
  BEFORE UPDATE OR DELETE ON journal
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

CREATE TRIGGER journal_line_append_only
  BEFORE UPDATE OR DELETE ON journal_line
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- A journal can be reversed once only.
CREATE UNIQUE INDEX journal_reversed_once ON journal (reverses_journal_id) WHERE reverses_journal_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Fund Events: a call or distribution at fund level, split by the GP across vehicles.
-- Component totals are DERIVED from purpose amounts, so they can never disagree.
-- ---------------------------------------------------------------------------

CREATE TABLE fund_event (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_id      uuid NOT NULL REFERENCES fund(id),
  event_type   text NOT NULL CHECK (event_type IN ('capital_call', 'distribution')),
  event_date   date NOT NULL,
  due_date     date,
  description  text,
  status       text NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'pending_approval', 'approved', 'posted', 'cancelled')),
  prepared_by  uuid NOT NULL REFERENCES app_user(id),
  approved_by  uuid REFERENCES app_user(id),
  approved_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fund_event_maker_checker CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CONSTRAINT fund_event_approval_recorded CHECK (
    status NOT IN ('approved', 'posted') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
  )
);

CREATE TABLE event_component (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fund_event_id  uuid NOT NULL REFERENCES fund_event(id),
  vehicle_id     uuid NOT NULL REFERENCES vehicle(id),
  UNIQUE (fund_event_id, vehicle_id)
);

CREATE TABLE event_component_amount (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id  uuid NOT NULL REFERENCES event_component(id),
  purpose       text NOT NULL CHECK (purpose IN
                  ('investment', 'management_fee', 'expenses', 'other',
                   'return_of_capital', 'income', 'realised_gain', 'carried_interest')),
  amount_cents  bigint NOT NULL CHECK (amount_cents > 0),
  -- For distributions: the part of this amount that investors can be called for again.
  recallable_cents bigint NOT NULL DEFAULT 0,
  CONSTRAINT recallable_within_amount CHECK (recallable_cents >= 0 AND recallable_cents <= amount_cents),
  UNIQUE (component_id, purpose)
);

CREATE FUNCTION check_component_same_fund() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT fund_id FROM fund_event WHERE id = NEW.fund_event_id)
     IS DISTINCT FROM (SELECT fund_id FROM vehicle WHERE id = NEW.vehicle_id) THEN
    RAISE EXCEPTION 'Component refused: vehicle is not part of this fund event''s fund' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER event_component_same_fund
  BEFORE INSERT OR UPDATE ON event_component
  FOR EACH ROW EXECUTE FUNCTION check_component_same_fund();

-- Once a fund event is posted (or cancelled) it and its components cannot change.
CREATE FUNCTION check_fund_event_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('posted', 'cancelled') THEN
    RAISE EXCEPTION 'Fund event is % and can no longer change', OLD.status USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER fund_event_frozen
  BEFORE UPDATE OR DELETE ON fund_event
  FOR EACH ROW EXECUTE FUNCTION check_fund_event_change();

CREATE FUNCTION assert_fund_event_draft(event_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM fund_event WHERE id = event_id;
  IF st IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'Fund event components can only change while the event is a draft (it is %)', st
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE FUNCTION check_component_editable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN PERFORM assert_fund_event_draft(OLD.fund_event_id); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN PERFORM assert_fund_event_draft(NEW.fund_event_id); END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE FUNCTION check_component_amount_editable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM assert_fund_event_draft((SELECT fund_event_id FROM event_component WHERE id = OLD.component_id));
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM assert_fund_event_draft((SELECT fund_event_id FROM event_component WHERE id = NEW.component_id));
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE TRIGGER event_component_editable
  BEFORE INSERT OR UPDATE OR DELETE ON event_component
  FOR EACH ROW EXECUTE FUNCTION check_component_editable();

CREATE TRIGGER event_component_amount_editable
  BEFORE INSERT OR UPDATE OR DELETE ON event_component_amount
  FOR EACH ROW EXECUTE FUNCTION check_component_amount_editable();

-- One investor's share of one vehicle component. Written once, when the event posts.
CREATE TABLE investor_line (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id            uuid NOT NULL REFERENCES event_component(id),
  position_id             uuid NOT NULL REFERENCES position(id),
  amount_cents            bigint NOT NULL CHECK (amount_cents > 0),
  is_rounding_adjustment  boolean NOT NULL DEFAULT false,
  -- Frozen snapshot for the notice (what the investor was shown), not a live balance.
  undrawn_before_cents    bigint,
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (component_id, position_id)
);

CREATE TRIGGER investor_line_append_only
  BEFORE UPDATE OR DELETE ON investor_line
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ---------------------------------------------------------------------------
-- Documents: generated notices and statements, immutable once issued.
-- ---------------------------------------------------------------------------

CREATE TABLE document (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_type   text NOT NULL CHECK (document_type IN ('call_notice', 'distribution_notice', 'capital_statement')),
  commitment_id   uuid NOT NULL REFERENCES commitment(id),
  fund_event_id   uuid REFERENCES fund_event(id),
  period_end      date,
  storage_key     text NOT NULL,
  sha256          text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  issued_by       uuid NOT NULL REFERENCES app_user(id),
  issued_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER document_append_only
  BEFORE UPDATE OR DELETE ON document
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ---------------------------------------------------------------------------
-- Audit triggers on every business table.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'client', 'fund', 'vehicle', 'investor', 'investor_entity', 'commitment', 'position',
    'account', 'period', 'journal', 'journal_line',
    'fund_event', 'event_component', 'event_component_amount', 'investor_line', 'document'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()',
      t || '_audit', t);
  END LOOP;
END;
$$;
