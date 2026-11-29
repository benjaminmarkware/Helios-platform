-- Derived balances. Nothing here is stored: every figure is a sum of posted journal lines,
-- so a balance can never drift from the ledger.
--
-- Sign conventions in these views (for readability):
--   * account balance_cents keeps the ledger sign: debit balance positive, credit balance negative.
--   * investor capital figures are shown as positive numbers in the direction a reader expects
--     (contributed = money in, distributed = money out).

-- Balance of every account (all posted journals).
CREATE VIEW v_account_balance AS
SELECT a.id            AS account_id,
       a.vehicle_id,
       a.code,
       a.name,
       a.account_type,
       a.role,
       coalesce(sum(l.amount_cents), 0)::bigint AS balance_cents
FROM account a
LEFT JOIN journal_line l ON l.account_id = a.id
GROUP BY a.id;

-- Account balances as at a date (inclusive). Used for trial balances and statements.
CREATE FUNCTION account_balances_as_at(p_vehicle uuid, p_as_at date)
RETURNS TABLE (account_id uuid, code text, name text, account_type text, role text, balance_cents bigint)
LANGUAGE sql STABLE AS $$
  SELECT a.id, a.code, a.name, a.account_type, a.role,
         coalesce(sum(l.amount_cents) FILTER (WHERE j.journal_date <= p_as_at), 0)::bigint
  FROM account a
  LEFT JOIN journal_line l ON l.account_id = a.id
  LEFT JOIN journal j ON j.id = l.journal_id
  WHERE a.vehicle_id = p_vehicle
  GROUP BY a.id
  ORDER BY a.code;
$$;

-- Each investor position's capital account in its vehicle.
CREATE VIEW v_position_capital AS
SELECT p.id AS position_id,
       p.commitment_id,
       p.vehicle_id,
       (-coalesce(sum(l.amount_cents) FILTER (WHERE a.role = 'contributed_capital'), 0))::bigint AS contributed_cents,
       coalesce(sum(l.amount_cents) FILTER (WHERE a.role IN ('distributions_roc', 'distributions_roc_recallable')), 0)::bigint
         AS return_of_capital_cents,
       coalesce(sum(l.amount_cents) FILTER (WHERE a.role = 'distributions_roc_recallable'), 0)::bigint
         AS recallable_distributed_cents,
       coalesce(sum(l.amount_cents) FILTER (WHERE a.role = 'distributions_income'), 0)::bigint AS income_distributed_cents,
       (-coalesce(sum(l.amount_cents) FILTER (WHERE a.role IN
         ('allocated_income', 'allocated_expenses', 'allocated_realised', 'allocated_unrealised')), 0))::bigint
         AS allocated_result_cents,
       -- Net capital = the investor's closing capital account balance in this vehicle (credit shown positive).
       (-coalesce(sum(l.amount_cents) FILTER (WHERE a.account_type = 'equity'), 0))::bigint AS net_capital_cents,
       -- Net contributed = contributed less capital returned. Basis for allocating distributions by vehicle.
       ((-coalesce(sum(l.amount_cents) FILTER (WHERE a.role = 'contributed_capital'), 0))
         - coalesce(sum(l.amount_cents) FILTER (WHERE a.role IN ('distributions_roc', 'distributions_roc_recallable')), 0)
       )::bigint AS net_contributed_cents
FROM position p
LEFT JOIN journal_line l ON l.position_id = p.id
LEFT JOIN account a ON a.id = l.account_id
GROUP BY p.id;

-- Each commitment across all its vehicles. Undrawn lives ONLY here.
--   undrawn = commitment - contributed (all vehicles) + recallable distributions (all vehicles)
CREATE VIEW v_commitment_balance AS
SELECT c.id AS commitment_id,
       c.fund_id,
       c.amount_cents AS commitment_cents,
       coalesce(sum(pc.contributed_cents), 0)::bigint AS contributed_cents,
       coalesce(sum(pc.recallable_distributed_cents), 0)::bigint AS recallable_distributed_cents,
       (c.amount_cents - coalesce(sum(pc.contributed_cents), 0) + coalesce(sum(pc.recallable_distributed_cents), 0))::bigint
         AS undrawn_cents
FROM commitment c
LEFT JOIN v_position_capital pc ON pc.commitment_id = c.id
GROUP BY c.id;
