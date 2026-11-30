-- Approve what you see.
-- Each payment records, permanently, which bank account each payee was paid to: the account the approver was shown
-- and approved. Written in the same transaction as the payment journals.

CREATE TABLE payment_payee (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_batch_id   uuid NOT NULL REFERENCES payment_batch(id),
  investor_entity_id uuid NOT NULL REFERENCES investor_entity(id),
  vehicle_id         uuid NOT NULL REFERENCES vehicle(id),
  amount_cents       bigint NOT NULL CHECK (amount_cents > 0),
  bank_account_name  text NOT NULL,
  bsb                text NOT NULL,
  bank_account_number text NOT NULL,
  UNIQUE (payment_batch_id, investor_entity_id, vehicle_id)
);

CREATE TRIGGER payment_payee_append_only BEFORE UPDATE OR DELETE ON payment_payee FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER payment_payee_audit AFTER INSERT ON payment_payee FOR EACH ROW EXECUTE FUNCTION audit_row();
