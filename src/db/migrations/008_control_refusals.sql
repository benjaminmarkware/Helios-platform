-- Refused actions. A control that refuses something rolls back the whole transaction, which would leave no
-- trace. This table records every refusal separately (after the rollback): who tried, what, when, and the
-- reason shown to them. Append-only: it is itself an audit record.

CREATE TABLE control_refusal (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid NOT NULL REFERENCES app_user(id),
  action       text,
  error_type   text NOT NULL,
  error_code   text,
  reason       text NOT NULL CHECK (trim(reason) <> '')
);

CREATE INDEX control_refusal_occurred ON control_refusal (occurred_at);

CREATE TRIGGER control_refusal_append_only BEFORE UPDATE OR DELETE ON control_refusal
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
