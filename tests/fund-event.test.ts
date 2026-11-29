import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withActor } from '../src/db/actor.js';
import { createTestFund, makePool, type TestFund } from './helpers.js';

let pool: pg.Pool;
let f: TestFund;

beforeAll(async () => {
  pool = makePool();
  f = await createTestFund(pool);
});
afterAll(async () => pool.end());

const submit = (eventId: string) =>
  withActor(pool, f.preparer, (c) => c.query("UPDATE fund_event SET status = 'pending_approval' WHERE id = $1", [eventId]));

async function draftCall(): Promise<{ eventId: string; componentId: string }> {
  return withActor(pool, f.preparer, async (c) => {
    const eventId = (await c.query<{ id: string }>(
      `INSERT INTO fund_event (fund_id, event_type, event_date, due_date, prepared_by)
       VALUES ($1, 'capital_call', '2026-12-01', '2026-12-15', $2) RETURNING id`, [f.fundId, f.preparer],
    )).rows[0]!.id;
    const componentId = (await c.query<{ id: string }>(
      'INSERT INTO event_component (fund_event_id, vehicle_id) VALUES ($1, $2) RETURNING id', [eventId, f.vehicles.LP.id],
    )).rows[0]!.id;
    await c.query(
      `INSERT INTO event_component_amount (component_id, purpose, amount_cents) VALUES
       ($1, 'investment', 480000000), ($1, 'management_fee', 20000000)`, [componentId]);
    return { eventId, componentId };
  });
}

describe('fund events', () => {
  it('derives each vehicle total from its purpose amounts, so the two can never disagree', async () => {
    const { componentId } = await draftCall();
    const { rows } = await pool.query(
      'SELECT sum(amount_cents)::bigint AS total FROM event_component_amount WHERE component_id = $1', [componentId]);
    expect(rows[0].total).toBe(500_000_000n);
  });

  it('refuses approval by the person who prepared the event', async () => {
    const { eventId } = await draftCall();
    await submit(eventId);
    await expect(
      withActor(pool, f.preparer, (c) =>
        c.query("UPDATE fund_event SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1",
          [eventId, f.preparer])),
    ).rejects.toThrow(/fund_event_maker_checker/);
  });

  it('refuses approval without a named approver', async () => {
    const { eventId } = await draftCall();
    await submit(eventId);
    await expect(
      withActor(pool, f.preparer, (c) => c.query("UPDATE fund_event SET status = 'approved' WHERE id = $1", [eventId])),
    ).rejects.toThrow(/fund_event_approval_recorded/);
  });

  it('freezes the vehicle split once the event leaves draft', async () => {
    const { eventId, componentId } = await draftCall();
    await submit(eventId);
    await withActor(pool, f.approver, (c) =>
      c.query("UPDATE fund_event SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1",
        [eventId, f.approver]));
    await expect(
      withActor(pool, f.preparer, (c) =>
        c.query("UPDATE event_component_amount SET amount_cents = 1 WHERE component_id = $1", [componentId])),
    ).rejects.toThrow(/only change while the event is a draft/);
    await expect(
      withActor(pool, f.preparer, (c) =>
        c.query('INSERT INTO event_component (fund_event_id, vehicle_id) VALUES ($1, $2)', [eventId, f.vehicles.TB.id])),
    ).rejects.toThrow(/only change while the event is a draft/);
  });

  it('only moves along the allowed path (no jumping from draft straight to approved or posted)', async () => {
    const { eventId } = await draftCall();
    for (const status of ['approved', 'posted']) {
      await expect(withActor(pool, f.approver, (c) =>
        c.query('UPDATE fund_event SET status = $2, approved_by = $3, approved_at = now() WHERE id = $1',
          [eventId, status, f.approver]))).rejects.toThrow(/cannot go from draft to/);
    }
  });

  it('cannot be deleted', async () => {
    const { eventId } = await draftCall();
    await expect(withActor(pool, f.preparer, (c) => c.query('DELETE FROM fund_event WHERE id = $1', [eventId])))
      .rejects.toThrow(/cannot be deleted/);
  });

  it('refuses a component for a vehicle from another fund', async () => {
    const { eventId } = await draftCall();
    const other = await createTestFund(pool);
    await expect(
      withActor(pool, f.preparer, (c) =>
        c.query('INSERT INTO event_component (fund_event_id, vehicle_id) VALUES ($1, $2)', [eventId, other.vehicles.LP.id])),
    ).rejects.toThrow(/not part of this fund event's fund/);
  });

  it('refuses recallable amounts larger than the distribution', async () => {
    await expect(
      withActor(pool, f.preparer, async (c) => {
        const eventId = (await c.query<{ id: string }>(
          `INSERT INTO fund_event (fund_id, event_type, event_date, prepared_by)
           VALUES ($1, 'distribution', '2026-12-10', $2) RETURNING id`, [f.fundId, f.preparer])).rows[0]!.id;
        const comp = (await c.query<{ id: string }>(
          'INSERT INTO event_component (fund_event_id, vehicle_id) VALUES ($1, $2) RETURNING id',
          [eventId, f.vehicles.TA.id])).rows[0]!.id;
        await c.query(
          `INSERT INTO event_component_amount (component_id, purpose, amount_cents, recallable_cents)
           VALUES ($1, 'return_of_capital', 100000000, 100000001)`, [comp]);
      }),
    ).rejects.toThrow(/recallable_within_amount/);
  });
});
