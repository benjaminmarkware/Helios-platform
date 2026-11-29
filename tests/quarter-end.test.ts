import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { approveClose, prepareClose, rejectClose, CloseError } from '../src/close/quarter-end.js';
import { proposeAllocation, CloseEngineError } from '../src/engines/close.js';
import { postCapitalCall } from '../src/engines/post-call.js';
import { approveReceipts, callLinesOutstanding, recordReceipts, rejectReceipts } from '../src/engines/receipts.js';
import { approve, createDraft, submitForApproval } from '../src/events/fund-events.js';
import { buildCapitalStatements, financialYearStart } from '../src/documents/capital-statement.js';
import { postJournals } from '../src/ledger/post.js';
import { reopenPeriod, startClosing } from '../src/ledger/periods.js';
import { deadlineStatus, statementsDeadline, statementsDueDate } from '../src/reporting/service-levels.js';
import { createTestFund, makePool, type TestFund } from './helpers.js';

describe('allocation engine (pure)', () => {
  const allocated = {
    allocated_income: 'AI', allocated_expenses: 'AE', allocated_realised: 'AR', allocated_unrealised: 'AU',
  };
  it('allocates each result by capital at period end and closes the P&L account to zero', () => {
    const p = proposeAllocation(
      [{ accountId: 'INT', role: 'interest_income', balanceCents: -1_000n }, { accountId: 'FEE', role: 'management_fees', balanceCents: 300n }],
      [{ positionId: 'X', label: 'X', weightCents: 1n }, { positionId: 'Y', label: 'Y', weightCents: 3n }, { positionId: 'Z', label: 'Z', weightCents: 0n }],
      allocated);
    expect(p.lines.reduce((s, l) => s + l.amountCents, 0n)).toBe(0n);
    expect(p.byPosition.get('X')).toEqual({ allocated_income: 250n, allocated_expenses: -75n });
    expect(p.byPosition.get('Y')).toEqual({ allocated_income: 750n, allocated_expenses: -225n });
    expect(p.byPosition.has('Z')).toBe(false);
  });

  it('refuses a result when no investor has capital to receive it', () => {
    expect(() => proposeAllocation([{ accountId: 'EXP', role: 'fund_expenses', balanceCents: 100n }],
      [{ positionId: 'X', label: 'X', weightCents: 0n }], allocated)).toThrow(CloseEngineError);
  });
});

describe('financial year (1 July to 30 June)', () => {
  it('starts on the 1 July on or before the period end', () => {
    expect(financialYearStart('2026-12-31')).toBe('2026-07-01');
    expect(financialYearStart('2026-09-30')).toBe('2026-07-01');
    expect(financialYearStart('2027-06-30')).toBe('2026-07-01');
    expect(financialYearStart('2027-03-31')).toBe('2026-07-01');
  });
});

describe('receipts and the quarter-end close', () => {
  let pool: pg.Pool;
  let f: TestFund;
  let callId: string;
  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, [{ investor: 'P', amountCents: 250_000_00n }, { investor: 'Q', amountCents: 750_000_00n }]);
    callId = await event('capital_call', '2026-11-01', 100_000_00n);
    await postCapitalCall(pool, { actor: f.approver, eventId: callId });
  });
  afterAll(async () => pool.end());

  async function event(eventType: 'capital_call' | 'distribution', date: string, cents: bigint, approveIt = true) {
    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType, eventDate: date,
      components: [{ vehicleId: f.vehicles.LP.id, amounts: [{ purpose: eventType === 'capital_call' ? 'investment' : 'income', amountCents: cents }] }],
    });
    if (approveIt) {
      await submitForApproval(pool, { actor: f.preparer, eventId });
      await approve(pool, { actor: f.approver, eventId });
    }
    return eventId;
  }
  const journalCount = async () => Number((await pool.query('SELECT count(*) AS n FROM journal')).rows[0].n);
  const lp = () => f.vehicles.LP;

  it('receipts: second person approves; never more than was called; a rejection needs a reason', async () => {
    const [line] = await callLinesOutstanding(pool, callId);
    await expect(recordReceipts(pool, {
      actor: f.preparer, receipts: [{ investorLineId: line!.investorLineId, amountCents: line!.outstandingCents + 1n, receivedDate: '2026-11-05' }],
    })).rejects.toThrow(/would exceed/);

    const rejected = await recordReceipts(pool, {
      actor: f.preparer, receipts: [{ investorLineId: line!.investorLineId, amountCents: 1n, receivedDate: '2026-11-05' }],
    });
    await expect(rejectReceipts(pool, { actor: f.approver, batchId: rejected, reason: '' })).rejects.toThrow('needs a reason');
    await rejectReceipts(pool, { actor: f.approver, batchId: rejected, reason: 'Wrong investor' });

    const lines = await callLinesOutstanding(pool, callId);
    const batch = await recordReceipts(pool, {
      actor: f.preparer,
      receipts: lines.map((l) => ({ investorLineId: l.investorLineId, amountCents: l.outstandingCents, receivedDate: '2026-11-05' })),
    });
    await expect(approveReceipts(pool, { actor: f.preparer, batchId: batch })).rejects.toThrow('someone else must approve');
    const r = await approveReceipts(pool, { actor: f.approver, batchId: batch });
    expect(r.totalCents).toBe(100_000_00n);
    expect((await callLinesOutstanding(pool, callId)).every((l) => l.outstandingCents === 0n)).toBe(true);
  });

  it('a close with a failed check posts nothing, leaves the period closing, and says why', async () => {
    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [{
        vehicleId: lp().id, date: '2026-12-31', description: 'Interest', sourceType: 'manual',
        lines: [{ accountId: lp().accounts.cash, amountCents: 4_000_00n }, { accountId: lp().accounts.interest_income, amountCents: -4_000_00n }],
      }],
    });
    await startClosing(pool, { actor: f.preparer, periodId: lp().periodId });
    const before = await journalCount();
    const bad = await prepareClose(pool, {
      actor: f.preparer, periodId: lp().periodId, bankStatementBalanceCents: 103_999_99n, investmentsFairValueCents: 0n,
    });
    const err = await approveClose(pool, { actor: f.approver, closeId: bad }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloseError);
    expect((err as CloseError).message).toContain('Bank ties to statement: Ledger cash $104,000.00; bank statement $103,999.99; difference $0.01');
    expect(await journalCount()).toBe(before);
    expect((await pool.query('SELECT status FROM period WHERE id = $1', [lp().periodId])).rows[0].status).toBe('closing');
    await rejectClose(pool, { actor: f.approver, closeId: bad, reason: 'Bank balance mistyped' });
  });

  it('statements are refused until every vehicle is closed and locked', async () => {
    await expect(buildCapitalStatements(pool, { fundId: f.fundId, periodEnd: '2026-12-31' })).rejects.toThrow(/not yet: LP, TA, TB/);
  });

  it('a correct close allocates the result by capital, passes every check and locks the period', async () => {
    const closeId = await prepareClose(pool, {
      actor: f.preparer, periodId: lp().periodId, bankStatementBalanceCents: 104_000_00n, investmentsFairValueCents: 0n,
    });
    const r = await approveClose(pool, { actor: f.approver, closeId });
    expect(r.checks.map((x) => x.passed)).toEqual([true, true, true, true, true, true]);
    expect(r.allocationJournalId).not.toBeNull();
    for (const v of ['TA', 'TB'] as const) {
      await startClosing(pool, { actor: f.preparer, periodId: f.vehicles[v].periodId });
      await approveClose(pool, { actor: f.approver, closeId: await prepareClose(pool, {
        actor: f.preparer, periodId: f.vehicles[v].periodId, bankStatementBalanceCents: 0n, investmentsFairValueCents: 0n,
      }) });
    }
    const statements = await buildCapitalStatements(pool, { fundId: f.fundId, periodEnd: '2026-12-31' });
    const p = statements.find((s) => s.commitmentId === f.commitments.P)!;
    expect(p.total).toMatchObject({ contributionsCents: 25_000_00n, allocatedIncomeCents: 1_000_00n, closingCents: 26_000_00n });
    expect(p.undrawnCents).toBe(225_000_00n);
    expect(p.yearStart).toBe('2026-07-01');
    expect(p.yearToDate.total).toMatchObject({ openingCents: 0n, contributionsCents: 25_000_00n, closingCents: 26_000_00n });
  });

  it('after reopening, a new close allocates only what is new', async () => {
    await reopenPeriod(pool, { actor: f.approver, periodId: lp().periodId, requestedBy: f.preparer, approvedBy: f.approver, reason: 'Late interest' });
    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [{
        vehicleId: lp().id, date: '2026-12-31', description: 'Late interest', sourceType: 'manual',
        lines: [{ accountId: lp().accounts.cash, amountCents: 400_00n }, { accountId: lp().accounts.interest_income, amountCents: -400_00n }],
      }],
    });
    await startClosing(pool, { actor: f.preparer, periodId: lp().periodId });
    await approveClose(pool, { actor: f.approver, closeId: await prepareClose(pool, {
      actor: f.preparer, periodId: lp().periodId, bankStatementBalanceCents: 104_400_00n, investmentsFairValueCents: 0n,
    }) });
    const p = (await buildCapitalStatements(pool, { fundId: f.fundId, periodEnd: '2026-12-31' })).find((s) => s.commitmentId === f.commitments.P)!;
    expect(p.total.allocatedIncomeCents).toBe(1_100_00n); // $1,000 + 25% of the late $400
  });

  it('a close is refused while a call or distribution dated in the period is still unposted', async () => {
    const g = await createTestFund(pool, [{ investor: 'R', amountCents: 10_000_00n }]);
    await createDraft(pool, {
      actor: g.preparer, fundId: g.fundId, eventType: 'capital_call', eventDate: '2026-12-15',
      components: [{ vehicleId: g.vehicles.LP.id, amounts: [{ purpose: 'investment', amountCents: 100n }] }],
    });
    await startClosing(pool, { actor: g.preparer, periodId: g.vehicles.LP.periodId });
    const closeId = await prepareClose(pool, {
      actor: g.preparer, periodId: g.vehicles.LP.periodId, bankStatementBalanceCents: 0n, investmentsFairValueCents: 0n,
    });
    await expect(approveClose(pool, { actor: g.approver, closeId })).rejects.toThrow('No unposted calls or distributions in the period: 1 unposted');
  });
});

describe('statements deadline: 30 calendar days from the quarter-end date (Sydney time)', () => {
  const sydney = (local: string, offsetHours: number) => new Date(new Date(`${local}Z`).getTime() - offsetHours * 3600_000);
  it('is due 30 days after the quarter-end date, by the end of that day in Sydney', () => {
    expect(statementsDueDate('2026-12-31')).toBe('2027-01-30');
    expect(statementsDueDate('2027-03-31')).toBe('2027-04-30');
    expect(statementsDueDate('2027-06-30')).toBe('2027-07-30');
    expect(statementsDueDate('2027-09-30')).toBe('2027-10-30');
    expect(statementsDeadline('2026-12-31').toISOString()).toBe('2027-01-30T13:00:00.000Z'); // daylight saving: UTC+11
    expect(statementsDeadline('2027-06-30').toISOString()).toBe('2027-07-30T14:00:00.000Z'); // standard time: UTC+10
  });
  it('is met up to the last second of the due date and missed from midnight', () => {
    expect(deadlineStatus('2026-12-31', sydney('2027-01-30T23:59:59', 11))).toBe('met');
    expect(deadlineStatus('2026-12-31', sydney('2027-01-31T00:00:00', 11))).toBe('missed');
    expect(deadlineStatus('2026-12-31', null, sydney('2027-01-15T09:00:00', 11))).toBe('due');
    expect(deadlineStatus('2026-12-31', null, sydney('2027-01-31T00:00:01', 11))).toBe('overdue');
  });
});
