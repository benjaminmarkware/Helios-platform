import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import { assertNoneAwaiting } from '../equalisation/closing.js';
import { insertJournals, type JournalProposal } from '../ledger/post.js';
import type { Cents } from '../money.js';
import { FundEventError } from '../events/fund-events.js';
import { proposeCapitalCall, type CallComponent, type CallCommitment } from './call.js';

export interface PostedCall {
  eventId: string;
  investorLines: number;
  positionsCreated: number;
  journalIds: string[];
  roundingAdjustments: number;
  totalCents: Cents;
}

/**
 * Posts an APPROVED capital call in one transaction:
 *   1. reads the event, its vehicle components and every active commitment's undrawn balance
 *   2. asks the call engine for a proposal (which validates itself)
 *   3. creates any missing investor positions, writes investor lines, posts one journal per vehicle:
 *        Dr Capital call receivable   (vehicle total)
 *        Cr Contributed capital       (each investor's position)
 *   4. marks the event posted — the database re-checks every vehicle and purpose reconciles.
 * If anything fails, nothing is written.
 */
export async function postCapitalCall(pool: pg.Pool, args: { actor: string; eventId: string }): Promise<PostedCall> {
  return logRefusals(pool, args.actor, 'postCapitalCall', async () => {
    return withActor(pool, args.actor, async (c) => {
      const ev = (await c.query<{
        id: string; fund_id: string; event_type: string; status: string; event_date: string;
        prepared_by: string; approved_by: string | null; description: string | null;
      }>(
        `SELECT id, fund_id, event_type, status, to_char(event_date, 'YYYY-MM-DD') AS event_date,
                prepared_by, approved_by, description
         FROM fund_event WHERE id = $1 FOR UPDATE`, [args.eventId])).rows[0];
      if (!ev) throw new FundEventError('not_found', 'Fund event not found.');
      if (ev.event_type !== 'capital_call') throw new FundEventError('invalid_state', 'This fund event is not a capital call.');
      if (ev.status !== 'approved') {
        throw new FundEventError('invalid_state', `Only an approved capital call can be posted (it is ${ev.status.replace('_', ' ')}).`);
      }
      // A late closer must be equalised first, or the call would charge them alongside a catch-up of the same calls.
      await assertNoneAwaiting(c, ev.fund_id);

      const compRows = (await c.query<{
        component_id: string; vehicle_id: string; code: string; purpose: string; amount_cents: string;
      }>(
        `SELECT ec.id AS component_id, v.id AS vehicle_id, v.code, a.purpose, a.amount_cents::text
         FROM event_component ec
         JOIN vehicle v ON v.id = ec.vehicle_id
         JOIN event_component_amount a ON a.component_id = ec.id
         WHERE ec.fund_event_id = $1 ORDER BY v.code, a.purpose`, [ev.id])).rows;
      const components = new Map<string, CallComponent>();
      for (const r of compRows) {
        const comp = components.get(r.component_id) ??
          { componentId: r.component_id, vehicleId: r.vehicle_id, vehicleCode: r.code, amounts: [] };
        comp.amounts.push({ purpose: r.purpose, amountCents: BigInt(r.amount_cents) });
        components.set(r.component_id, comp);
      }

      const commitments: CallCommitment[] = (await c.query<{
        commitment_id: string; legal_name: string; commitment_cents: string; undrawn_cents: string;
      }>(
        `SELECT cb.commitment_id, ie.legal_name, cb.commitment_cents::text, cb.undrawn_cents::text
         FROM v_commitment_balance cb
         JOIN commitment cm ON cm.id = cb.commitment_id
         JOIN investor_entity ie ON ie.id = cm.investor_entity_id
         WHERE cb.fund_id = $1 AND cm.status = 'active'
         ORDER BY cm.close_date, cm.created_at, cm.id`, [ev.fund_id])).rows.map((r) => ({
        commitmentId: r.commitment_id,
        label: r.legal_name,
        commitmentCents: BigInt(r.commitment_cents),
        undrawnCents: BigInt(r.undrawn_cents),
      }));

      const proposal = proposeCapitalCall([...components.values()], commitments);

      // Positions: find or create one per commitment x vehicle used.
      const positionIds = new Map<string, string>();
      let positionsCreated = 0;
      for (const l of proposal.lines) {
        const key = `${l.commitmentId}|${l.vehicleId}`;
        if (positionIds.has(key)) continue;
        const existing = await c.query<{ id: string }>(
          'SELECT id FROM position WHERE commitment_id = $1 AND vehicle_id = $2', [l.commitmentId, l.vehicleId]);
        if (existing.rows[0]) {
          positionIds.set(key, existing.rows[0].id);
        } else {
          const created = await c.query<{ id: string }>(
            'INSERT INTO position (commitment_id, vehicle_id) VALUES ($1, $2) RETURNING id', [l.commitmentId, l.vehicleId]);
          positionIds.set(key, created.rows[0]!.id);
          positionsCreated++;
        }
      }

      // Investor lines, split by purpose.
      for (const l of proposal.lines) {
        const lineId = (await c.query<{ id: string }>(
          `INSERT INTO investor_line (component_id, position_id, amount_cents, is_rounding_adjustment, undrawn_before_cents)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [l.componentId, positionIds.get(`${l.commitmentId}|${l.vehicleId}`), l.amountCents.toString(),
            l.isRoundingAdjustment, l.undrawnBeforeCents.toString()],
        )).rows[0]!.id;
        for (const p of l.purposes) {
          await c.query(
            `INSERT INTO investor_line_amount (investor_line_id, purpose, amount_cents, is_rounding_adjustment)
             VALUES ($1, $2, $3, $4)`, [lineId, p.purpose, p.amountCents.toString(), p.isRoundingAdjustment]);
        }
      }

      // One journal per vehicle.
      const journals: JournalProposal[] = [];
      let totalCents = 0n;
      for (const comp of [...components.values()].sort((a, b) => a.vehicleCode.localeCompare(b.vehicleCode))) {
        const roles = new Map((await c.query<{ role: string; id: string }>(
          "SELECT role, id FROM account WHERE vehicle_id = $1 AND role IN ('call_receivable', 'contributed_capital')",
          [comp.vehicleId])).rows.map((r) => [r.role, r.id]));
        const compLines = proposal.lines.filter((l) => l.componentId === comp.componentId);
        const total = compLines.reduce((s, l) => s + l.amountCents, 0n);
        totalCents += total;
        journals.push({
          vehicleId: comp.vehicleId,
          date: ev.event_date,
          description: `Capital call ${ev.event_date}${ev.description ? ` - ${ev.description}` : ''} (${comp.vehicleCode})`,
          sourceType: 'capital_call',
          sourceId: ev.id,
          lines: [
            { accountId: roles.get('call_receivable')!, amountCents: total },
            ...compLines.map((l) => ({
              accountId: roles.get('contributed_capital')!,
              amountCents: -l.amountCents,
              positionId: positionIds.get(`${l.commitmentId}|${l.vehicleId}`)!,
            })),
          ],
        });
      }
      const journalIds = await insertJournals(c, {
        actor: args.actor, preparedBy: ev.prepared_by, approvedBy: ev.approved_by!, journals,
      });

      await c.query("UPDATE fund_event SET status = 'posted' WHERE id = $1", [ev.id]);

      return {
        eventId: ev.id,
        investorLines: proposal.lines.length,
        positionsCreated,
        journalIds,
        roundingAdjustments: proposal.roundingAdjustments,
        totalCents,
      };
    });
  });
}
