import { createHash } from 'node:crypto';
import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import { insertJournals, type JournalProposal, type LineProposal } from '../ledger/post.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';
import { FundEventError } from '../events/fund-events.js';
import { proposeDistribution, type DistributionComponent, type DistributionPosition } from './distribution.js';

export interface PostedDistribution {
  eventId: string;
  investorLines: number;
  journalIds: string[];
  roundingAdjustments: number;
  totalCents: Cents;
}

/**
 * Posts an APPROVED distribution in one transaction:
 *   1. reads each vehicle component and every position's net contributed capital in that vehicle
 *   2. asks the distribution engine for a proposal (which validates itself)
 *   3. writes investor lines (split by type, with recallable amounts) and one journal per vehicle:
 *        Dr Distributions - return of capital              (non-recallable part, per position)
 *        Dr Distributions - return of capital (recallable) (recallable part, per position)
 *        Dr Distributions - income/gains                   (income and realised gains, per position)
 *        Cr Distributions payable                          (vehicle total)
 *   4. marks the event posted — the database re-checks every vehicle, type and recallable amount reconciles.
 */
export async function postDistribution(pool: pg.Pool, args: { actor: string; eventId: string }): Promise<PostedDistribution> {
  return logRefusals(pool, args.actor, 'postDistribution', async () => {
    return withActor(pool, args.actor, async (c) => {
      const ev = (await c.query<{
        id: string; fund_id: string; event_type: string; status: string; event_date: string;
        prepared_by: string; approved_by: string | null; description: string | null;
      }>(
        `SELECT id, fund_id, event_type, status, to_char(event_date, 'YYYY-MM-DD') AS event_date,
                prepared_by, approved_by, description
         FROM fund_event WHERE id = $1 FOR UPDATE`, [args.eventId])).rows[0];
      if (!ev) throw new FundEventError('not_found', 'Fund event not found.');
      if (ev.event_type !== 'distribution') throw new FundEventError('invalid_state', 'This fund event is not a distribution.');
      if (ev.status !== 'approved') {
        throw new FundEventError('invalid_state', `Only an approved distribution can be posted (it is ${ev.status.replace('_', ' ')}).`);
      }

      const compRows = (await c.query<{
        component_id: string; vehicle_id: string; code: string; purpose: string; amount_cents: string; recallable_cents: string;
      }>(
        `SELECT ec.id AS component_id, v.id AS vehicle_id, v.code, a.purpose, a.amount_cents::text, a.recallable_cents::text
         FROM event_component ec
         JOIN vehicle v ON v.id = ec.vehicle_id
         JOIN event_component_amount a ON a.component_id = ec.id
         WHERE ec.fund_event_id = $1 ORDER BY v.code, a.purpose`, [ev.id])).rows;
      const components = new Map<string, DistributionComponent>();
      for (const r of compRows) {
        const comp = components.get(r.component_id) ??
          { componentId: r.component_id, vehicleId: r.vehicle_id, vehicleCode: r.code, amounts: [] };
        comp.amounts.push({ purpose: r.purpose, amountCents: BigInt(r.amount_cents), recallableCents: BigInt(r.recallable_cents) });
        components.set(r.component_id, comp);
      }

      const positions: DistributionPosition[] = (await c.query<{
        position_id: string; vehicle_id: string; commitment_id: string; legal_name: string; net_contributed_cents: string;
      }>(
        `SELECT pc.position_id, pc.vehicle_id, pc.commitment_id, ie.legal_name, pc.net_contributed_cents::text
         FROM v_position_capital pc
         JOIN commitment cm ON cm.id = pc.commitment_id
         JOIN investor_entity ie ON ie.id = cm.investor_entity_id
         WHERE pc.vehicle_id = ANY($1)
         ORDER BY cm.close_date, cm.created_at, cm.id`,
        [[...new Set([...components.values()].map((x) => x.vehicleId))]])).rows.map((r) => ({
        positionId: r.position_id, vehicleId: r.vehicle_id, commitmentId: r.commitment_id, label: r.legal_name,
        netContributedCents: BigInt(r.net_contributed_cents),
      }));

      const proposal = proposeDistribution([...components.values()], positions);

      const undrawn = new Map((await c.query<{ commitment_id: string; undrawn_cents: string }>(
        'SELECT commitment_id, undrawn_cents::text FROM v_commitment_balance WHERE fund_id = $1', [ev.fund_id],
      )).rows.map((r) => [r.commitment_id, BigInt(r.undrawn_cents)]));

      for (const l of proposal.lines) {
        const lineId = (await c.query<{ id: string }>(
          `INSERT INTO investor_line (component_id, position_id, amount_cents, is_rounding_adjustment, undrawn_before_cents)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [l.componentId, l.positionId, l.amountCents.toString(), l.isRoundingAdjustment,
            (undrawn.get(l.commitmentId) ?? 0n).toString()],
        )).rows[0]!.id;
        for (const p of l.purposes) {
          await c.query(
            `INSERT INTO investor_line_amount (investor_line_id, purpose, amount_cents, recallable_cents, is_rounding_adjustment)
             VALUES ($1, $2, $3, $4, $5)`,
            [lineId, p.purpose, p.amountCents.toString(), p.recallableCents.toString(), p.isRoundingAdjustment]);
        }
      }

      const journals: JournalProposal[] = [];
      let totalCents = 0n;
      for (const comp of [...components.values()].sort((a, b) => a.vehicleCode.localeCompare(b.vehicleCode))) {
        const acct = new Map((await c.query<{ role: string; id: string }>(
          `SELECT role, id FROM account WHERE vehicle_id = $1 AND role IN
             ('distributions_roc', 'distributions_roc_recallable', 'distributions_income', 'distributions_payable')`,
          [comp.vehicleId])).rows.map((r) => [r.role, r.id]));
        const lines: LineProposal[] = [];
        let vehicleTotal = 0n;
        for (const l of proposal.lines.filter((x) => x.componentId === comp.componentId)) {
          const roc = l.purposes.find((p) => p.purpose === 'return_of_capital');
          const recallable = roc?.recallableCents ?? 0n;
          const rocFixed = (roc?.amountCents ?? 0n) - recallable;
          const income = l.purposes.filter((p) => p.purpose !== 'return_of_capital').reduce((s, p) => s + p.amountCents, 0n);
          if (rocFixed) lines.push({ accountId: acct.get('distributions_roc')!, amountCents: rocFixed, positionId: l.positionId });
          if (recallable) lines.push({ accountId: acct.get('distributions_roc_recallable')!, amountCents: recallable, positionId: l.positionId });
          if (income) lines.push({ accountId: acct.get('distributions_income')!, amountCents: income, positionId: l.positionId });
          vehicleTotal += l.amountCents;
        }
        lines.push({ accountId: acct.get('distributions_payable')!, amountCents: -vehicleTotal });
        totalCents += vehicleTotal;
        journals.push({
          vehicleId: comp.vehicleId,
          date: ev.event_date,
          description: `Distribution ${ev.event_date}${ev.description ? ` - ${ev.description}` : ''} (${comp.vehicleCode})`,
          sourceType: 'distribution',
          sourceId: ev.id,
          lines,
        });
      }
      const journalIds = await insertJournals(c, {
        actor: args.actor, preparedBy: ev.prepared_by, approvedBy: ev.approved_by!, journals,
      });
      await c.query("UPDATE fund_event SET status = 'posted' WHERE id = $1", [ev.id]);

      return { eventId: ev.id, investorLines: proposal.lines.length, journalIds, roundingAdjustments: proposal.roundingAdjustments, totalCents };
    });
  });
}

/** Requests payment of a posted distribution. The requester cannot approve it. */
export async function requestDistributionPayment(
  pool: pg.Pool,
  args: { actor: string; eventId: string; paymentDate: string },
): Promise<string> {
  return logRefusals(pool, args.actor, 'requestDistributionPayment', async () => {
    return withActor(pool, args.actor, async (c) => {
      const ev = (await c.query<{ event_type: string; status: string }>(
        'SELECT event_type, status FROM fund_event WHERE id = $1', [args.eventId])).rows[0];
      if (!ev || ev.event_type !== 'distribution' || ev.status !== 'posted') {
        throw new FundEventError('invalid_state', 'Only a posted distribution can be paid.');
      }
      return (await c.query<{ id: string }>(
        'INSERT INTO payment_batch (fund_event_id, payment_date, requested_by) VALUES ($1, $2, $3) RETURNING id',
        [args.eventId, args.paymentDate, args.actor])).rows[0]!.id;
    });
  });
}

export interface Payee {
  investorEntityId: string;
  legalName: string;
  vehicleId: string;
  vehicleCode: string;
  amountCents: Cents;
  accountName: string | null;
  bsb: string | null;
  accountNumber: string | null;
  verified: boolean;
}

async function loadPayees(db: pg.Pool | pg.PoolClient, eventId: string): Promise<Payee[]> {
  return (await db.query<{
    entity_id: string; legal_name: string; vehicle_id: string; code: string; amount_cents: string;
    bank_account_name: string | null; bsb: string | null; bank_account_number: string | null; banking_verified: boolean;
  }>(
    `SELECT ie.id AS entity_id, ie.legal_name, v.id AS vehicle_id, v.code, il.amount_cents::text,
            ie.bank_account_name, ie.bsb, ie.bank_account_number, ie.banking_verified
     FROM investor_line il
     JOIN event_component ec ON ec.id = il.component_id
     JOIN vehicle v ON v.id = ec.vehicle_id
     JOIN position p ON p.id = il.position_id
     JOIN commitment cm ON cm.id = p.commitment_id
     JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     WHERE ec.fund_event_id = $1
     ORDER BY ie.legal_name, v.code`, [eventId])).rows.map((r) => ({
    investorEntityId: r.entity_id, legalName: r.legal_name, vehicleId: r.vehicle_id, vehicleCode: r.code,
    amountCents: BigInt(r.amount_cents), accountName: r.bank_account_name, bsb: r.bsb, accountNumber: r.bank_account_number,
    verified: r.banking_verified,
  }));
}

/** A fingerprint of exactly what an approver is shown: every payee, amount, bank account and verification status. */
function fingerprintPayees(payees: Payee[]): string {
  const canonical = payees.map((p) => [p.investorEntityId, p.vehicleId, p.amountCents.toString(), p.accountName, p.bsb, p.accountNumber, p.verified]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Who a payment would pay, how much, and to which bank account, with a fingerprint of all of it. The approver is shown
 * this and approves against the fingerprint, so a payment can only be approved exactly as it was reviewed.
 */
export async function paymentPayees(db: pg.Pool | pg.PoolClient, paymentId: string): Promise<{ payees: Payee[]; fingerprint: string }> {
  const pb = (await db.query<{ fund_event_id: string }>('SELECT fund_event_id FROM payment_batch WHERE id = $1', [paymentId])).rows[0];
  if (!pb) throw new FundEventError('not_found', 'Payment request not found.');
  const payees = await loadPayees(db, pb.fund_event_id);
  return { payees, fingerprint: fingerprintPayees(payees) };
}

/** The bank account each payee was actually paid to, as recorded when the payment was approved. */
export async function paidTo(db: pg.Pool | pg.PoolClient, paymentId: string) {
  return (await db.query<{ legal_name: string; code: string; amount_cents: string; bank_account_name: string; bsb: string; bank_account_number: string }>(
    `SELECT ie.legal_name, v.code, pp.amount_cents::text, pp.bank_account_name, pp.bsb, pp.bank_account_number
     FROM payment_payee pp JOIN investor_entity ie ON ie.id = pp.investor_entity_id JOIN vehicle v ON v.id = pp.vehicle_id
     WHERE pp.payment_batch_id = $1 ORDER BY ie.legal_name, v.code`, [paymentId])).rows;
}

/**
 * Approves a payment request and posts the payment journals (Dr Distributions payable / Cr Cash at bank, per vehicle),
 * all in one transaction. Refused if any payee's bank details are missing or unverified, or if anything the approver
 * was shown (payees, amounts, bank accounts, verification) has changed since: `reviewedFingerprint` comes from
 * paymentPayees(). Records the bank account each payee was paid to.
 */
export async function approveDistributionPayment(
  pool: pg.Pool,
  args: { actor: string; paymentId: string; reviewedFingerprint: string },
): Promise<{ journalIds: string[]; totalCents: Cents }> {
  return logRefusals(pool, args.actor, 'approveDistributionPayment', async () => {
    return withActor(pool, args.actor, async (c) => {
      const pb = (await c.query<{ id: string; fund_event_id: string; payment_date: string; status: string; requested_by: string }>(
        `SELECT id, fund_event_id, to_char(payment_date, 'YYYY-MM-DD') AS payment_date, status, requested_by
         FROM payment_batch WHERE id = $1 FOR UPDATE`, [args.paymentId])).rows[0];
      if (!pb) throw new FundEventError('not_found', 'Payment request not found.');
      if (pb.status !== 'requested') throw new FundEventError('invalid_state', `This payment has already been ${pb.status}.`);
      if (pb.requested_by === args.actor) {
        throw new FundEventError('maker_checker', 'You requested this payment, so someone else must approve it.');
      }

      const payees = await loadPayees(c, pb.fund_event_id);
      const unverified = [...new Set(payees.filter((p) => !p.verified || !p.bsb || !p.accountNumber).map((p) => p.legalName))].sort();
      if (unverified.length) {
        throw new FundEventError('invalid_state',
          `Payment refused: bank details are not verified for ${unverified.join(', ')}. Verify them through the registry first.`);
      }
      if (fingerprintPayees(payees) !== args.reviewedFingerprint) {
        throw new FundEventError('changed_since_review',
          'Payment refused: the payees, amounts or bank details have changed since you reviewed this payment. Review it again before approving.');
      }

      const byVehicle = new Map<string, Cents>();
      for (const p of payees) byVehicle.set(p.vehicleId, (byVehicle.get(p.vehicleId) ?? 0n) + p.amountCents);
      const journals: JournalProposal[] = [];
      for (const [vehicleId, total] of byVehicle) {
        const acct = new Map((await c.query<{ role: string; id: string }>(
          "SELECT role, id FROM account WHERE vehicle_id = $1 AND role IN ('distributions_payable', 'cash')", [vehicleId],
        )).rows.map((r) => [r.role, r.id]));
        journals.push({
          vehicleId, date: pb.payment_date, description: `Distribution paid (${formatAud(total)})`,
          sourceType: 'payment', sourceId: pb.fund_event_id,
          lines: [
            { accountId: acct.get('distributions_payable')!, amountCents: total },
            { accountId: acct.get('cash')!, amountCents: -total },
          ],
        });
      }
      const journalIds = await insertJournals(c, {
        actor: args.actor, preparedBy: pb.requested_by, approvedBy: args.actor, journals,
      });
      for (const p of payees) {
        await c.query(
          `INSERT INTO payment_payee (payment_batch_id, investor_entity_id, vehicle_id, amount_cents, bank_account_name, bsb, bank_account_number)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [pb.id, p.investorEntityId, p.vehicleId, p.amountCents.toString(), p.accountName, p.bsb, p.accountNumber]);
      }
      await c.query("UPDATE payment_batch SET status = 'paid', decided_by = $2, decided_at = now() WHERE id = $1", [pb.id, args.actor]);
      return { journalIds, totalCents: [...byVehicle.values()].reduce((s, x) => s + x, 0n) };
    });
  });
}

export async function rejectDistributionPayment(
  pool: pg.Pool,
  args: { actor: string; paymentId: string; reason: string },
): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectDistributionPayment', async () => {
    if (!args.reason.trim()) throw new FundEventError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      const pb = (await c.query<{ requested_by: string; status: string }>(
        'SELECT requested_by, status FROM payment_batch WHERE id = $1 FOR UPDATE', [args.paymentId])).rows[0];
      if (!pb) throw new FundEventError('not_found', 'Payment request not found.');
      if (pb.requested_by === args.actor) throw new FundEventError('maker_checker', 'Someone other than the requester must decide.');
      await c.query(
        "UPDATE payment_batch SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.paymentId, args.actor, args.reason]);
    });
  });
}
