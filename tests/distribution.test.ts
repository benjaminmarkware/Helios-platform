import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withActor } from '../src/db/actor.js';
import { DistributionEngineError, proposeDistribution } from '../src/engines/distribution.js';
import { postCapitalCall } from '../src/engines/post-call.js';
import {
  approveDistributionPayment, postDistribution, rejectDistributionPayment, requestDistributionPayment,
  paidTo, paymentPayees,
} from '../src/engines/post-distribution.js';
import { approve, createDraft, submitForApproval, type ComponentInput, type EventType } from '../src/events/fund-events.js';
import { buildDistributionNotices, issueDistributionNotices } from '../src/documents/distribution-notice.js';
import { fileStore, sha256 } from '../src/documents/store.js';
import { commitmentBalances, trialBalance } from '../src/ledger/balances.js';
import { createTestFund, makePool, viaRegistry, type TestFund } from './helpers.js';

describe('distribution engine (pure)', () => {
  const comp = (amounts: Array<[string, bigint, bigint?]>) => ({
    componentId: 'c', vehicleId: 'V', vehicleCode: 'V',
    amounts: amounts.map(([purpose, amountCents, recallableCents = 0n]) => ({ purpose, amountCents, recallableCents })),
  });
  const pos = (id: string, netContributedCents: bigint, vehicleId = 'V') =>
    ({ positionId: id, vehicleId, commitmentId: id, label: `Investor ${id}`, netContributedCents });

  it('splits by each investor\'s capital in the vehicle, not by commitment', () => {
    const p = proposeDistribution([comp([['return_of_capital', 1_000n, 400n], ['income', 200n]])],
      [pos('X', 1_000n), pos('Y', 3_000n), pos('Z', 0n), pos('W', 5_000n, 'OTHER')]);
    expect(p.lines.map((l) => [l.positionId, l.amountCents])).toEqual([['X', 300n], ['Y', 900n]]);
    const roc = (id: string) => p.lines.find((l) => l.positionId === id)!.purposes.find((x) => x.purpose === 'return_of_capital')!;
    expect([roc('X').amountCents, roc('X').recallableCents]).toEqual([250n, 100n]);
    expect([roc('Y').amountCents, roc('Y').recallableCents]).toEqual([750n, 300n]);
  });

  it('refuses carried interest (needs the waterfall), over-returning capital, and vehicles with no capital', () => {
    expect(() => proposeDistribution([comp([['carried_interest', 1n]])], [pos('X', 1n)])).toThrow('waterfall');
    expect(() => proposeDistribution([comp([['return_of_capital', 401n]])], [pos('X', 100n), pos('Y', 300n)]))
      .toThrow('exceeds the capital in the vehicle');
    expect(() => proposeDistribution([comp([['income', 1n]])], [pos('X', 0n)])).toThrow(DistributionEngineError);
  });
});

describe('distribution posting, payment and notices', () => {
  let pool: pg.Pool;
  let f: TestFund;
  let entity: Record<string, string>;
  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, [
      { investor: 'P', amountCents: 250_000_00n },
      { investor: 'Q', amountCents: 750_000_00n },
    ]);
    entity = Object.fromEntries(await Promise.all(Object.entries(f.commitments).map(async ([inv, cid]) =>
      [inv, (await pool.query('SELECT investor_entity_id FROM commitment WHERE id = $1', [cid])).rows[0].investor_entity_id]),
    ));
    // Call $400,000 into the LP so investors have capital to receive back.
    await postCapitalCall(pool, { actor: f.approver, eventId: await approvedEvent('capital_call', [
      { vehicleId: f.vehicles.LP.id, amounts: [{ purpose: 'investment', amountCents: 400_000_00n }] },
    ]) });
  });
  afterAll(async () => pool.end());

  async function approvedEvent(eventType: EventType, components: ComponentInput[]) {
    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType, eventDate: '2026-12-10', description: 'Test', components,
    });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await approve(pool, { actor: f.approver, eventId });
    return eventId;
  }

  let eventId: string;

  it('posts: lines by capital in the vehicle, one balanced journal, recallable added back to undrawn', async () => {
    const before = await commitmentBalances(pool, f.fundId);
    eventId = await approvedEvent('distribution', [{
      vehicleId: f.vehicles.LP.id,
      amounts: [
        { purpose: 'return_of_capital', amountCents: 100_000_00n, recallableCents: 40_000_00n },
        { purpose: 'income', amountCents: 8_000_00n },
      ],
    }]);
    const r = await postDistribution(pool, { actor: f.approver, eventId });
    expect(r).toMatchObject({ investorLines: 2, totalCents: 108_000_00n, roundingAdjustments: 0 });
    expect((await trialBalance(pool, f.vehicles.LP.id, '2026-12-31')).netCents).toBe(0n);

    const after = await commitmentBalances(pool, f.fundId);
    const undrawnChange = (cid: string) =>
      after.find((b) => b.commitmentId === cid)!.undrawnCents - before.find((b) => b.commitmentId === cid)!.undrawnCents;
    expect(undrawnChange(f.commitments.P!)).toBe(10_000_00n); // 25% of the $40,000 recallable
    expect(undrawnChange(f.commitments.Q!)).toBe(30_000_00n);
    await expect(postDistribution(pool, { actor: f.approver, eventId })).rejects.toThrow('Only an approved distribution');
  });

  it('payment needs a second person and verified bank details for every payee', async () => {
    const paymentId = await requestDistributionPayment(pool, { actor: f.preparer, eventId, paymentDate: '2026-12-12' });
    await expect(approveDistributionPayment(pool, { actor: f.preparer, paymentId, reviewedFingerprint: (await paymentPayees(pool, paymentId)).fingerprint })).rejects.toThrow('someone else must approve');
    await expect(approveDistributionPayment(pool, { actor: f.approver, paymentId, reviewedFingerprint: (await paymentPayees(pool, paymentId)).fingerprint }))
      .rejects.toThrow('bank details are not verified for Investor P Pty Ltd, Investor Q Pty Ltd');
    const cash = async () => (await trialBalance(pool, f.vehicles.LP.id, '2026-12-31')).rows.find((x) => x.role === 'cash')!.balanceCents;
    expect(await cash()).toBe(0n); // nothing was paid

    for (const [inv, ent] of Object.entries(entity)) {
      await viaRegistry(pool, f.preparer, f.approver, {
        kind: 'update_investor_entity', investorEntityId: ent,
        bank: { accountName: `Investor ${inv} Pty Ltd`, bsb: '032-000', accountNumber: inv === 'P' ? '10001234' : '20005678' },
      });
      await viaRegistry(pool, f.preparer, f.approver, { kind: 'verify_banking', investorEntityId: ent, method: 'phone_callback' });
    }
    const paid = await approveDistributionPayment(pool, { actor: f.approver, paymentId, reviewedFingerprint: (await paymentPayees(pool, paymentId)).fingerprint });
    expect(paid.totalCents).toBe(108_000_00n);
    expect(await cash()).toBe(-108_000_00n); // call receipts are recorded in a later step
    const payable = (await trialBalance(pool, f.vehicles.LP.id, '2026-12-31')).rows.find((x) => x.role === 'distributions_payable')!;
    expect(payable.balanceCents).toBe(0n);
    await expect(approveDistributionPayment(pool, { actor: f.approver, paymentId, reviewedFingerprint: (await paymentPayees(pool, paymentId)).fingerprint })).rejects.toThrow('already been paid');
    await expect(requestDistributionPayment(pool, { actor: f.preparer, eventId, paymentDate: '2026-12-13' }))
      .rejects.toThrow(/payment_batch_one_live_per_event/);
  });

  it('a payment is approved exactly as reviewed, and records the account each payee was paid to', async () => {
    const g = await createTestFund(pool, [{ investor: 'R', amountCents: 100_000_00n }]);
    const ent = (await pool.query('SELECT investor_entity_id FROM commitment WHERE id = $1', [g.commitments.R])).rows[0].investor_entity_id;
    const setBank = async (accountNumber: string) => {
      await viaRegistry(pool, g.preparer, g.approver, { kind: 'update_investor_entity', investorEntityId: ent, bank: { accountName: 'Investor R Pty Ltd', bsb: '062-000', accountNumber } });
      await viaRegistry(pool, g.preparer, g.approver, { kind: 'verify_banking', investorEntityId: ent, method: 'phone_callback' });
    };
    await setBank('11112222');
    const call = await createDraft(pool, { actor: g.preparer, fundId: g.fundId, eventType: 'capital_call', eventDate: '2026-11-01',
      components: [{ vehicleId: g.vehicles.LP.id, amounts: [{ purpose: 'investment', amountCents: 50_000_00n }] }] });
    await submitForApproval(pool, { actor: g.preparer, eventId: call });
    await approve(pool, { actor: g.approver, eventId: call });
    await postCapitalCall(pool, { actor: g.approver, eventId: call });
    const dist = await createDraft(pool, { actor: g.preparer, fundId: g.fundId, eventType: 'distribution', eventDate: '2026-12-10',
      components: [{ vehicleId: g.vehicles.LP.id, amounts: [{ purpose: 'income', amountCents: 1_000_00n }] }] });
    await submitForApproval(pool, { actor: g.preparer, eventId: dist });
    await approve(pool, { actor: g.approver, eventId: dist });
    await postDistribution(pool, { actor: g.approver, eventId: dist });
    const paymentId = await requestDistributionPayment(pool, { actor: g.preparer, eventId: dist, paymentDate: '2026-12-12' });

    // Alex reviews: $1,000.00 to account 11112222. Before approving, the account is changed (and properly re-verified).
    const reviewed = await paymentPayees(pool, paymentId);
    expect(reviewed.payees.map((p) => [p.accountNumber, p.amountCents])).toEqual([['11112222', 1_000_00n]]);
    await setBank('33334444');
    await expect(approveDistributionPayment(pool, { actor: g.approver, paymentId, reviewedFingerprint: reviewed.fingerprint }))
      .rejects.toThrow('changed since you reviewed this payment');
    // Reviewed again, it goes through, and the account actually paid is on record permanently.
    await approveDistributionPayment(pool, { actor: g.approver, paymentId, reviewedFingerprint: (await paymentPayees(pool, paymentId)).fingerprint });
    expect((await paidTo(pool, paymentId)).map((p) => [p.bank_account_number, p.amount_cents])).toEqual([['33334444', '100000']]);
    await expect(withActor(pool, g.approver, (c) => c.query('UPDATE payment_payee SET bank_account_number = $1', ['99999999']))).rejects.toThrow();
  });

  it('a rejected payment needs a reason', async () => {
    const id2 = await approvedEvent('distribution', [{
      vehicleId: f.vehicles.LP.id, amounts: [{ purpose: 'income', amountCents: 1_000_00n }],
    }]);
    await postDistribution(pool, { actor: f.approver, eventId: id2 });
    const paymentId = await requestDistributionPayment(pool, { actor: f.preparer, eventId: id2, paymentDate: '2026-12-12' });
    await expect(rejectDistributionPayment(pool, { actor: f.approver, paymentId, reason: '' })).rejects.toThrow('needs a reason');
    await rejectDistributionPayment(pool, { actor: f.approver, paymentId, reason: 'Wrong date' });
    await requestDistributionPayment(pool, { actor: f.preparer, eventId: id2, paymentDate: '2026-12-15' });
  });

  it('issues one distribution notice per investor, showing the recallable amount and masked account', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'helios-dist-'));
    const issued = await issueDistributionNotices(pool, { actor: f.approver, eventId, store: fileStore(dir) });
    expect(issued).toHaveLength(2);
    for (const d of issued) expect(sha256(await readFile(path.join(dir, d.storageKey)))).toBe(d.sha256);
    const p = (await buildDistributionNotices(pool, eventId)).find((n) => n.commitmentId === f.commitments.P)!;
    expect([p.totalCents, p.recallableCents, p.bankAccountLast4]).toEqual([27_000_00n, 10_000_00n, '1234']);
    expect(p.undrawnAfterCents - p.undrawnBeforeCents).toBe(10_000_00n);
    await expect(issueDistributionNotices(pool, { actor: f.approver, eventId, store: fileStore(dir) }))
      .rejects.toThrow('already been issued');
  });
});
