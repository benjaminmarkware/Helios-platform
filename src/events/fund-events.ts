import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';

/**
 * Fund Events: a capital call or distribution at fund level, split by the GP across vehicles.
 * Lifecycle: draft -> pending_approval -> approved -> posted (or sent back to draft, or cancelled).
 * Only the preparer's draft can be edited; approval must be by a different person.
 */

export class FundEventError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'maker_checker' | 'invalid_state' | 'changed_since_review',
    message: string,
  ) {
    super(message);
    this.name = 'FundEventError';
  }
}

export type EventType = 'capital_call' | 'distribution';
export const CALL_PURPOSES = ['investment', 'management_fee', 'expenses', 'other'] as const;
export const DISTRIBUTION_PURPOSES = ['return_of_capital', 'income', 'realised_gain', 'carried_interest'] as const;
export type Purpose = (typeof CALL_PURPOSES)[number] | (typeof DISTRIBUTION_PURPOSES)[number];

export interface ComponentInput {
  vehicleId: string;
  amounts: Array<{ purpose: Purpose; amountCents: Cents; recallableCents?: Cents }>;
}

export interface DraftInput {
  actor: string;
  fundId: string;
  eventType: EventType;
  eventDate: string;
  dueDate?: string;
  description?: string;
  components: ComponentInput[];
}

function validateDraft(d: DraftInput): void {
  const bad = (msg: string) => { throw new FundEventError('invalid', msg); };
  if (d.components.length === 0) bad('A fund event needs at least one vehicle component.');
  if (new Set(d.components.map((c) => c.vehicleId)).size !== d.components.length) bad('Each vehicle can appear only once.');
  const allowed: readonly string[] = d.eventType === 'capital_call' ? CALL_PURPOSES : DISTRIBUTION_PURPOSES;
  for (const c of d.components) {
    if (c.amounts.length === 0) bad('Each vehicle component needs at least one amount.');
    for (const a of c.amounts) {
      if (!allowed.includes(a.purpose)) bad(`"${a.purpose}" is not a valid purpose for a ${d.eventType.replace('_', ' ')}.`);
      if (a.amountCents <= 0n) bad(`Amounts must be positive (${a.purpose}: ${formatAud(a.amountCents)}).`);
      if (a.recallableCents && d.eventType !== 'distribution') bad('Only distributions can be recallable.');
      if (a.recallableCents && a.purpose !== 'return_of_capital') bad('Only a return of capital can be recallable.');
    }
  }
}

/** Creates a draft fund event with its vehicle components. The actor is the preparer. */
export async function createDraft(pool: pg.Pool, d: DraftInput): Promise<string> {
  return logRefusals(pool, d.actor, 'createDraft', async () => {
    validateDraft(d);
    return withActor(pool, d.actor, async (c) => {
      const eventId = (await c.query<{ id: string }>(
        `INSERT INTO fund_event (fund_id, event_type, event_date, due_date, description, prepared_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [d.fundId, d.eventType, d.eventDate, d.dueDate ?? null, d.description ?? null, d.actor],
      )).rows[0]!.id;
      for (const comp of d.components) {
        const compId = (await c.query<{ id: string }>(
          'INSERT INTO event_component (fund_event_id, vehicle_id) VALUES ($1, $2) RETURNING id', [eventId, comp.vehicleId],
        )).rows[0]!.id;
        for (const a of comp.amounts) {
          await c.query(
            `INSERT INTO event_component_amount (component_id, purpose, amount_cents, recallable_cents)
             VALUES ($1, $2, $3, $4)`,
            [compId, a.purpose, a.amountCents.toString(), (a.recallableCents ?? 0n).toString()]);
        }
      }
      return eventId;
    });
  });
}

async function lockEvent(c: pg.PoolClient, eventId: string) {
  const { rows } = await c.query<{ id: string; status: string; prepared_by: string }>(
    'SELECT id, status, prepared_by FROM fund_event WHERE id = $1 FOR UPDATE', [eventId]);
  if (!rows[0]) throw new FundEventError('not_found', 'Fund event not found.');
  return rows[0];
}

const requireStatus = (actual: string, expected: string, action: string) => {
  if (actual !== expected) throw new FundEventError('invalid_state', `Only a ${expected.replace('_', ' ')} fund event can be ${action} (it is ${actual.replace('_', ' ')}).`);
};

export async function submitForApproval(pool: pg.Pool, args: { actor: string; eventId: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'submitForApproval', async () => {
    await withActor(pool, args.actor, async (c) => {
      const e = await lockEvent(c, args.eventId);
      requireStatus(e.status, 'draft', 'submitted');
      await c.query("UPDATE fund_event SET status = 'pending_approval' WHERE id = $1", [e.id]);
    });
  });
}

export async function approve(pool: pg.Pool, args: { actor: string; eventId: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'approve', async () => {
    await withActor(pool, args.actor, async (c) => {
      const e = await lockEvent(c, args.eventId);
      requireStatus(e.status, 'pending_approval', 'approved');
      if (e.prepared_by === args.actor) {
        throw new FundEventError('maker_checker', 'You prepared this fund event, so someone else must approve it.');
      }
      await c.query(
        "UPDATE fund_event SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1", [e.id, args.actor]);
    });
  });
}

export async function sendBack(pool: pg.Pool, args: { actor: string; eventId: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'sendBack', async () => {
    await withActor(pool, args.actor, async (c) => {
      const e = await lockEvent(c, args.eventId);
      requireStatus(e.status, 'pending_approval', 'sent back');
      await c.query("UPDATE fund_event SET status = 'draft' WHERE id = $1", [e.id]);
    });
  });
}

export async function cancel(pool: pg.Pool, args: { actor: string; eventId: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'cancel', async () => {
    await withActor(pool, args.actor, async (c) => {
      const e = await lockEvent(c, args.eventId);
      if (!['draft', 'pending_approval'].includes(e.status)) {
        throw new FundEventError('invalid_state', `A ${e.status} fund event cannot be cancelled.`);
      }
      await c.query("UPDATE fund_event SET status = 'cancelled' WHERE id = $1", [e.id]);
    });
  });
}
