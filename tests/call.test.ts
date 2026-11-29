import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { CallEngineError, proposeCapitalCall } from '../src/engines/call.js';
import { postCapitalCall } from '../src/engines/post-call.js';
import { approve, createDraft, submitForApproval, FundEventError, type ComponentInput } from '../src/events/fund-events.js';
import { buildCallNotices, issueCallNotices } from '../src/documents/call-notice.js';
import { fileStore, sha256 } from '../src/documents/store.js';
import { commitmentBalances, trialBalance } from '../src/ledger/balances.js';
import { createTestFund, makePool, viaRegistry, type TestFund } from './helpers.js';

describe('call engine (pure)', () => {
  const comp = (amounts: Array<[string, bigint]>, code = 'LP') => ({
    componentId: code, vehicleId: code, vehicleCode: code,
    amounts: amounts.map(([purpose, amountCents]) => ({ purpose, amountCents })),
  });
  const cm = (id: string, commitmentCents: bigint, undrawnCents = commitmentCents) =>
    ({ commitmentId: id, label: `Investor ${id}`, commitmentCents, undrawnCents });

  it('allocates each purpose separately so rows and columns both reconcile, flagging the rounding cent', () => {
    const p = proposeCapitalCall([comp([['investment', 10_000n], ['management_fee', 100n]])],
      [cm('X', 10_000n), cm('Y', 10_000n), cm('Z', 10_000n)]);
    const inv = p.lines.map((l) => l.purposes.find((x) => x.purpose === 'investment')!.amountCents);
    const fee = p.lines.map((l) => l.purposes.find((x) => x.purpose === 'management_fee')!.amountCents);
    expect(inv).toEqual([3_334n, 3_333n, 3_333n]);
    expect(fee).toEqual([34n, 33n, 33n]);
    expect(p.lines.map((l) => l.isRoundingAdjustment)).toEqual([true, false, false]);
    expect(p.roundingAdjustments).toBe(2);
  });

  it('carries a running undrawn balance across vehicles in vehicle-code order', () => {
    const p = proposeCapitalCall([comp([['investment', 300n]], 'TB'), comp([['investment', 500n]], 'LP')],
      [cm('X', 1_000n)]);
    expect(p.lines.map((l) => [l.vehicleId, l.undrawnBeforeCents])).toEqual([['LP', 1_000n], ['TB', 500n]]);
    expect(p.undrawnAfter.get('X')).toBe(200n);
  });

  it('refuses a call that would take any investor past their commitment, naming them', () => {
    expect(() => proposeCapitalCall([comp([['investment', 1_000n]])], [cm('X', 1_000n, 400n), cm('Y', 1_000n)]))
      .toThrow(CallEngineError);
    expect(() => proposeCapitalCall([comp([['investment', 1_000n]])], [cm('X', 1_000n, 400n), cm('Y', 1_000n)]))
      .toThrow('Investor X would be called $1.00 beyond its commitment');
  });
});

describe('capital call workflow, posting and notices', () => {
  let pool: pg.Pool;
  let f: TestFund;
  let dir: string;
  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, [
      { investor: 'P', amountCents: 300_000_00n },
      { investor: 'Q', amountCents: 700_000_00n },
    ]);
    dir = await mkdtemp(path.join(tmpdir(), 'helios-docs-'));
  });
  afterAll(async () => pool.end());

  const components = (lp: bigint, ta = 0n): ComponentInput[] => [
    { vehicleId: f.vehicles.LP.id, amounts: [{ purpose: 'investment', amountCents: lp }] },
    ...(ta ? [{ vehicleId: f.vehicles.TA.id, amounts: [{ purpose: 'management_fee' as const, amountCents: ta }] }] : []),
  ];
  const approvedCall = async (lp: bigint, ta = 0n) => {
    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'capital_call', eventDate: '2026-11-20', dueDate: '2026-12-04',
      description: 'Test call', components: components(lp, ta),
    });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await approve(pool, { actor: f.approver, eventId });
    return eventId;
  };
  const counts = async () => ({
    lines: (await pool.query('SELECT count(*) AS n FROM investor_line')).rows[0].n,
    journals: (await pool.query('SELECT count(*) AS n FROM journal')).rows[0].n,
  });

  it('refuses approval by the preparer, and posting before approval', async () => {
    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'capital_call', eventDate: '2026-11-20', components: components(100n),
    });
    await expect(postCapitalCall(pool, { actor: f.approver, eventId })).rejects.toThrow('Only an approved capital call');
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await expect(approve(pool, { actor: f.preparer, eventId })).rejects.toThrow(FundEventError);
  });

  it('refuses purposes that do not belong to a call', async () => {
    await expect(createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'capital_call', eventDate: '2026-11-20',
      components: [{ vehicleId: f.vehicles.LP.id, amounts: [{ purpose: 'return_of_capital', amountCents: 1n }] }],
    })).rejects.toThrow('not a valid purpose for a capital call');
  });

  it('posts the call: lines, positions and one balanced journal per vehicle, in one go', async () => {
    const eventId = await approvedCall(500_000_00n, 50_000_00n);
    const r = await postCapitalCall(pool, { actor: f.approver, eventId });
    expect(r).toMatchObject({ investorLines: 4, positionsCreated: 4, roundingAdjustments: 0, totalCents: 550_000_00n });
    expect(r.journalIds).toHaveLength(2);
    for (const v of ['LP', 'TA'] as const) {
      expect((await trialBalance(pool, f.vehicles[v].id, '2026-12-31')).netCents).toBe(0n);
    }
    const bal = await commitmentBalances(pool, f.fundId);
    // P is 30% of commitments: 30% of $500,000 (LP) + 30% of $50,000 (Trust A) = $165,000 called of $300,000.
    expect(bal.find((b) => b.commitmentId === f.commitments.P)!.undrawnCents).toBe(135_000_00n);
    await expect(postCapitalCall(pool, { actor: f.approver, eventId })).rejects.toThrow('Only an approved capital call');
  });

  it('refuses an over-call and writes nothing; the event stays approved', async () => {
    const eventId = await approvedCall(5_000_000_00n);
    const before = await counts();
    await expect(postCapitalCall(pool, { actor: f.approver, eventId })).rejects.toThrow(/beyond its commitment/);
    expect(await counts()).toEqual(before);
    const st = (await pool.query('SELECT status FROM fund_event WHERE id = $1', [eventId])).rows[0].status;
    expect(st).toBe('approved');
  });

  it('issues one notice per investor, stored with its hash, once only', async () => {
    const eventId = await approvedCall(10_000_00n);
    await postCapitalCall(pool, { actor: f.approver, eventId });
    const store = fileStore(dir);
    const issued = await issueCallNotices(pool, { actor: f.approver, eventId, store });
    expect(issued).toHaveLength(2);
    for (const d of issued) {
      const bytes = await readFile(path.join(dir, d.storageKey));
      expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
      expect(sha256(bytes)).toBe(d.sha256);
    }
    const data = await buildCallNotices(pool, eventId);
    const p = data.find((n) => n.commitmentId === f.commitments.P)!;
    expect(p.totalCents).toBe(3_000_00n);
    expect(p.undrawnAfterCents).toBe(p.undrawnBeforeCents - 3_000_00n);
    expect(p.vehicles[0]!.payment).toMatchObject({ bsb: '062-000', accountNumber: '11111111' });
    await expect(issueCallNotices(pool, { actor: f.approver, eventId, store })).rejects.toThrow('already been issued');
  });

  it('will not issue notices without payment instructions for every vehicle', async () => {
    const { clientId } = await viaRegistry<{ clientId: string }>(pool, f.preparer, f.approver, { kind: 'create_client', name: 'No-bank GP' });
    const { fundId, vehicles } = await viaRegistry<{ fundId: string; vehicles: Record<string, { vehicleId: string }> }>(
      pool, f.preparer, f.approver, {
        kind: 'create_fund', clientId, name: 'No-bank Fund', isTest: true,
        firstPeriod: { startDate: '2026-10-01', endDate: '2026-12-31' },
        vehicles: [{ code: 'LP', name: 'No-bank LP', vehicleType: 'limited_partnership', accountingBasis: 'capital_account' }],
      });
    const { entityIds } = await viaRegistry<{ entityIds: string[] }>(pool, f.preparer, f.approver, {
      kind: 'create_investor', name: 'R', entities: [{ legalName: 'R Pty Ltd', kycStatus: 'approved' }],
    });
    await viaRegistry(pool, f.preparer, f.approver, {
      kind: 'create_commitment', fundId, investorEntityId: entityIds[0]!, amount: '1000', closeDate: '2026-10-01',
    });
    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId, eventType: 'capital_call', eventDate: '2026-11-20',
      components: [{ vehicleId: vehicles.LP!.vehicleId, amounts: [{ purpose: 'investment', amountCents: 100_00n }] }],
    });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await approve(pool, { actor: f.approver, eventId });
    await postCapitalCall(pool, { actor: f.approver, eventId });
    await expect(issueCallNotices(pool, { actor: f.approver, eventId, store: fileStore(dir) }))
      .rejects.toThrow('no bank details on file for vehicle LP');
  });
});
