import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { fileStore } from '../src/documents/store.js';
import { createApp } from '../src/web/app.js';
import { createTestFund, createUser, makePool } from './helpers.js';

/**
 * Milestone 1 by hand: the whole acceptance scenario (call, distribution, quarter-end) driven only through the
 * admin screens by two people, Pat (preparer) and Alex (approver). The database is read only to find ids
 * a person would click on, and to check results. Figures must match the acceptance scenario exactly.
 */
type App = ReturnType<typeof createApp>;
const ORIGIN = 'http://localhost';

class Browser {
  private cookie = '';
  constructor(private app: App) {}
  async signIn(userId: string) {
    const r = await this.post('/login', { userId });
    this.cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(this.cookie).toMatch(/^helios_user=/);
  }
  async get(url: string) {
    const r = await this.app.request(`${ORIGIN}${url}`, { headers: { cookie: this.cookie } });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') };
  }
  async post(url: string, form: Record<string, string> = {}) {
    return this.app.request(`${ORIGIN}${url}`, {
      method: 'POST', body: new URLSearchParams(form),
      headers: { cookie: this.cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    });
  }
  /** Posts a form and expects it to succeed (a redirect to the next page). Fails with the page's error otherwise. */
  async submit(url: string, form: Record<string, string> = {}) {
    const r = await this.post(url, form);
    if (r.status !== 302) throw new Error(`${url} → ${r.status}: ${((await r.text()).match(/class="err"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '').replace(/\n/g, ' | ')}`);
    return r.headers.get('location')!;
  }
  /** Opens a payment's review page and approves exactly what it shows. */
  async approvePayment(paymentId: string) {
    const page = await this.get(`/payments/${paymentId}`);
    const reviewed = page.text.match(/name="reviewed" value="([0-9a-f]{64})"/)?.[1];
    expect(reviewed, 'the review page carries what was reviewed').toBeTruthy();
    return this.post(`/payments/${paymentId}/approve`, { reviewed: reviewed! });
  }
  /** Posts a form and returns the error message shown. */
  async refused(url: string, form: Record<string, string> = {}) {
    const r = await this.post(url, form);
    expect(r.status, `${url} should be refused`).toBe(400);
    return ((await r.text()).match(/class="err"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  }
}

describe('admin interface: Milestone 1 scenario by hand', () => {
  let pool: pg.Pool;
  let pat: Browser;
  let alex: Browser;
  let fundId: string;
  const v: Record<string, string> = {};
  const one = async <T = Record<string, string>>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0] as T;

  /** Pat proposes a registry change through a form; Alex approves it from the work queue. */
  async function viaRegistry(form: string, fields: Record<string, string>) {
    await pat.submit(`/registry/new/${form}`, fields);
    const { id } = await one<{ id: string }>(`SELECT id FROM change_request WHERE status = 'pending' ORDER BY prepared_at DESC LIMIT 1`);
    expect(await pat.refused(`/registry/${id}/approve`)).toMatch(/approve|prepar/i);
    await alex.submit(`/registry/${id}/approve`);
  }

  beforeAll(async () => {
    pool = makePool();
    const app = createApp({ pool, store: fileStore(await mkdtemp(path.join(tmpdir(), 'helios-admin-'))), cookieSecret: 'test-secret' },
      { signIn: 'local-test-users' });
    pat = new Browser(app);
    alex = new Browser(app);
    await pat.signIn(await createUser(pool, 'Pat'));
    await alex.signIn(await createUser(pool, 'Alex'));
  });
  afterAll(async () => pool.end());

  it('pages need a signed-in user, and cross-site form posts are refused', async () => {
    const anon = new Browser(createApp({ pool, store: fileStore(tmpdir()), cookieSecret: 'x' }, { signIn: 'local-test-users' }));
    expect((await anon.get('/funds')).location).toBe('/login');
    const r = await (pat as unknown as { app: App }).app.request(`${ORIGIN}/registry/new/client`, {
      method: 'POST', body: new URLSearchParams({ name: 'X' }), headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(r.status).toBe(403);
  });

  it('set-up: client, fund with three vehicles, five investors and commitments — all through the registry', async () => {
    await viaRegistry('client', { name: 'Admin Test GP' });
    const { id: clientId } = await one<{ id: string }>(`SELECT id FROM client WHERE name = 'Admin Test GP'`);
    await viaRegistry('fund', {
      clientId, name: 'Admin Test Fund I', vintage: '2026', isTest: 'on', periodStart: '2026-10-01', periodEnd: '2026-12-31',
      v0code: 'LP', v0name: 'Test Fund I LP', v0type: 'limited_partnership', v0basis: 'capital_account', v0bankName: 'Test Fund I LP', v0bsb: '062-000', v0accountNumber: '11111111',
      v1code: 'TA', v1name: 'Test Fund I Trust A', v1type: 'unit_trust', v1basis: 'capital_account', v1bankName: 'Test Fund I Trust A', v1bsb: '062-000', v1accountNumber: '22222222',
      v2code: 'TB', v2name: 'Test Fund I Trust B', v2type: 'unit_trust', v2basis: 'capital_account', v2bankName: 'Test Fund I Trust B', v2bsb: '062-000', v2accountNumber: '33333333',
    });
    ({ id: fundId } = await one<{ id: string }>(`SELECT id FROM fund WHERE name = 'Admin Test Fund I'`));
    for (const r of (await pool.query<{ id: string; code: string }>('SELECT id, code FROM vehicle WHERE fund_id = $1', [fundId])).rows) v[r.code] = r.id;

    const commitments: Record<string, string> = { A: '12,000,000.00', B: '25,000,000.00', C: '20,000,000.00', D: '15,000,000.00', E: '8,000,000.00' };
    for (const [inv, amount] of Object.entries(commitments)) {
      await viaRegistry('investor', { name: `Admin Investor ${inv}`, legalName: `Admin Investor ${inv} Pty Ltd`, kyc: 'approved' });
      const { id } = await one<{ id: string }>('SELECT id FROM investor_entity WHERE legal_name = $1', [`Admin Investor ${inv} Pty Ltd`]);
      await viaRegistry('commitment', { fundId, entityId: id, amount, closeDate: '2026-10-01' });
    }
    const page = await pat.get(`/funds/${fundId}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('$80,000,000.00');
  });

  it('management fee terms and fee offsets through the screens, with a review before approval', async () => {
    expect((await pat.get(`/funds/${fundId}`)).text).toContain('Fees cannot be calculated until they are set');
    await pat.submit('/registry/new/fee-terms', { fundId, effectiveFrom: '2026-10-01', rateIp: '2.00', ratePost: '', ipEnd: '2027-03-31',
      defaultVehicle: v.LP!, ritc: '75', offset_transaction: '100', offset_monitoring: '50', offset_director: '100', offset_break: '100', offset_other: '100' });
    const { id: change } = await one<{ id: string }>(`SELECT id FROM change_request WHERE kind = 'set_fee_terms' ORDER BY prepared_at DESC LIMIT 1`);
    const review = await alex.get(`/registry/${change}`);
    for (const t of ['Rate during the investment period', '2.00%', '31/03/2027', '75%', 'Offset: monitoring fees', '50%']) expect(review.text).toContain(t);
    await alex.submit(`/registry/${change}/approve`);

    const offset = await pat.submit(`/funds/${fundId}/offsets`, { receivedDate: '2026-12-15', company: 'Example Co Two', vehicleId: v.LP!,
      feeType: 'monitoring', amount: '20,000.00' });
    const page = await alex.get(offset);
    expect(page.text).toContain('$10,000.00'); // 50% of $20,000.00
    expect((await alex.get('/')).text).toContain(`href="${offset}"`);
    expect(await pat.refused(`${offset}/approve`)).toMatch(/someone else/);
    await alex.submit(`${offset}/approve`);
    const fund = await pat.get(`/funds/${fundId}`);
    expect(fund.text).toContain('Example Co Two');
    expect(fund.text).toContain('2.00%');

    // A fee run: Pat prepares, the review page shows the whole calculation, Pat cannot approve it.
    const runUrl = await pat.submit(`/funds/${fundId}/fee-runs`, { quarterStart: '2026-10-01' });
    const run = await alex.get(runUrl);
    for (const t of ['$80,000,000.00', '2.00% × ¼ (a full quarter)', 'nothing invested yet, so all to the default fee vehicle', '$400,000.00', '$30,000.00', '$440,000.00']) {
      expect(run.text).toContain(t);
    }
    expect((await alex.get('/')).text).toContain(`href="${runUrl}"`);
    expect(await pat.refused(`${runUrl}/approve`)).toMatch(/someone else/);
    // Rejected here so the by-hand Milestone 1 figures below stay as they were.
    await alex.submit(`${runUrl}/reject`, { reason: 'Screen test only' });
    expect((await alex.get(runUrl)).text).toContain('Rejected: Screen test only');
  });

  it('step 1: capital call prepared by Pat, approved by Alex, posted, notices issued — every line to the cent', async () => {
    const event = await pat.submit(`/funds/${fundId}/events`, {
      type: 'capital_call', eventDate: '2026-12-01', dueDate: '2026-12-15', description: 'Call 1',
      [`${v.LP}:investment`]: '4,800,000.00', [`${v.LP}:management_fee`]: '200,000.00',
      [`${v.TA}:investment`]: '3,333,333.33', [`${v.TB}:expenses`]: '1,000,000.00',
    });
    const eventId = event.split('/').pop()!;
    await pat.submit(`/events/${eventId}/submit`);
    expect(await pat.refused(`/events/${eventId}/approve`)).toMatch(/approve|prepar/i);
    const queue = await alex.get('/');
    expect(queue.text).toContain('Call 1');
    await alex.submit(`/events/${eventId}/approve`);
    await pat.submit(`/events/${eventId}/post`);
    await pat.submit(`/events/${eventId}/notices`);

    const page = await pat.get(`/events/${eventId}`);
    expect(page.text).toContain('$9,333,333.33');      // total of investor lines
    expect(page.text).toContain('$1,041,666.67');      // Investor B, Trust A
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM document WHERE fund_event_id = $1`, [eventId])).n).toBe(5);
    const docId = (await one<{ id: string }>('SELECT id FROM document WHERE fund_event_id = $1 LIMIT 1', [eventId])).id;
    const pdf = await pat.get(`/documents/${docId}`);
    expect(pdf.text.startsWith('%PDF')).toBe(true);
    expect((await pat.get(`/funds/${fundId}`)).text).toContain('$10,600,000.00'); // A undrawn

    // Receipts: Pat records everything in full (the form is pre-filled with what is outstanding), Alex approves.
    const lines = (await pool.query<{ id: string; amount: string }>(
      `SELECT il.id, il.amount_cents::text AS amount FROM investor_line il JOIN event_component ec ON ec.id = il.component_id WHERE ec.fund_event_id = $1`, [eventId])).rows;
    const form: Record<string, string> = { receivedDate: '2026-12-08' };
    for (const l of lines) form[`line:${l.id}`] = (Number(BigInt(l.amount)) / 100).toFixed(2);
    const receipt = await pat.submit(`/events/${eventId}/receipts`, form);
    await alex.submit(`${receipt}/approve`);
    expect((await pat.get(`/events/${eventId}`)).text).not.toContain('Record money received');
  });

  it('quarter operations: manual journals prepared by Pat and approved by Alex; an unbalanced journal is refused', async () => {
    const acct = async (code: string, role: string) => (await one<{ id: string }>('SELECT id FROM account WHERE vehicle_id = $1 AND role = $2', [v[code], role])).id;
    const journal = async (code: string, date: string, description: string, debit: string, credit: string, amount: string) => {
      await pat.submit(`/vehicles/${v[code]}/journals`, {
        date, description, account0: await acct(code, debit), debit0: amount, account1: await acct(code, credit), credit1: amount,
      });
      const { id } = await one<{ id: string }>(`SELECT id FROM ledger_request WHERE status = 'requested' ORDER BY prepared_at DESC LIMIT 1`);
      expect(await pat.refused(`/ledger-requests/${id}/approve`)).toMatch(/someone else/);
      await alex.submit(`/ledger-requests/${id}/approve`);
    };
    expect(await pat.refused(`/vehicles/${v.LP}/journals`, {
      date: '2026-12-09', description: 'Unbalanced', account0: await acct('LP', 'investments_cost'), debit0: '100.00', account1: await acct('LP', 'cash'), credit1: '99.99',
    })).toContain('does not balance');

    await journal('LP', '2026-12-09', 'Buy investment', 'investments_cost', 'cash', '4,800,000.00');
    await journal('LP', '2026-12-09', 'Pay management fee', 'management_fees', 'cash', '200,000.00');
    await journal('LP', '2026-12-31', 'Interest received', 'cash', 'interest_income', '120,000.00');
    await journal('TA', '2026-12-09', 'Buy investment', 'investments_cost', 'cash', '3,333,333.33');
    await journal('TA', '2026-12-10', 'Partial realisation at cost', 'cash', 'investments_cost', '1,000,000.00');
    await journal('TB', '2026-12-09', 'Pay fund expenses', 'fund_expenses', 'cash', '1,000,000.00');
  });

  it('step 2: distribution from Trust A, half recallable; payment needs verified bank details', async () => {
    const event = await pat.submit(`/funds/${fundId}/events`, {
      type: 'distribution', eventDate: '2026-12-10', description: 'Distribution 1',
      [`${v.TA}:return_of_capital`]: '1,000,000.00', [`${v.TA}:recallable`]: '500,000.00',
    });
    const eventId = event.split('/').pop()!;
    await pat.submit(`/events/${eventId}/submit`);
    await alex.submit(`/events/${eventId}/approve`);
    await pat.submit(`/events/${eventId}/post`);
    expect((await pat.get(`/funds/${fundId}`)).text).toContain('$10,675,000.00'); // A undrawn incl. recallable

    // Payment is refused at approval while any payee's bank details are unverified.
    await pat.submit(`/events/${eventId}/payment`, { paymentDate: '2026-12-12' });
    const { id: first } = await one<{ id: string }>(`SELECT id FROM payment_batch WHERE fund_event_id = $1`, [eventId]);
    const firstReview = await alex.get(`/payments/${first}`);
    expect(firstReview.text).toContain('Not verified: Admin Investor A Pty Ltd');
    const refusedPay = await alex.approvePayment(first);
    expect(refusedPay.status).toBe(400);
    expect(await refusedPay.text()).toMatch(/not verified/);
    await alex.submit(`/payments/${first}/reject`, { reason: 'Bank details not yet verified' });
    for (const inv of ['A', 'B', 'C', 'D', 'E']) {
      const { id } = await one<{ id: string }>('SELECT id FROM investor_entity WHERE legal_name = $1', [`Admin Investor ${inv} Pty Ltd`]);
      await viaRegistry('entity-update', { entityId: id, bankName: `Admin Investor ${inv} Pty Ltd`, bsb: '062-000', accountNumber: `9100000${inv.charCodeAt(0) - 64}` });
      await viaRegistry('verify-banking', { entityId: id, method: 'phone_callback' });
    }
    await pat.submit(`/events/${eventId}/payment`, { paymentDate: '2026-12-12' });
    const { id: paymentId } = await one<{ id: string }>(`SELECT id FROM payment_batch WHERE fund_event_id = $1 AND status = 'requested'`, [eventId]);
    expect(await pat.refused(`/payments/${paymentId}/approve`, { reviewed: 'x' })).toMatch(/approve|prepar|request/i);
    const review = await alex.get(`/payments/${paymentId}`);
    expect(review.text).toContain('91000001');     // Investor A's account number, in full
    expect(review.text).toContain('$150,000.00');  // and what A is being paid
    expect((await alex.approvePayment(paymentId)).status).toBe(302);
    expect((await alex.get(`/payments/${paymentId}`)).text).toContain('Paid to (as approved)');
  });

  it('step 3: quarter-end close per vehicle — a wrong bank balance fails and posts nothing; correct inputs lock the period', async () => {
    const period = async (code: string) => (await one<{ id: string }>('SELECT id FROM period WHERE vehicle_id = $1', [v[code]])).id;
    const inputs: Record<string, [string, string]> = { LP: ['120,000.00', '5,300,000.00'], TA: ['0.00', '2,333,333.33'], TB: ['0.00', '0.00'] };
    // Statements cannot be issued before every vehicle is locked: the button is not offered and the action is refused.
    expect(await pat.refused(`/funds/${fundId}/statements?period=2026-12-31`)).toMatch(/locked/);

    for (const [code, [bank, fv]] of Object.entries(inputs)) {
      const pid = await period(code);
      await pat.submit(`/periods/${pid}/start-closing`);
      if (code === 'LP') {
        const bad = (await pat.submit(`/periods/${pid}/close`, { bank: '119,999.99', fairValue: fv })).split('/').pop()!;
        const journalsBefore = (await one<{ n: number }>('SELECT count(*)::int AS n FROM journal WHERE vehicle_id = $1', [v.LP])).n;
        const r = await alex.post(`/closes/${bad}/approve`);
        const text = await r.text();
        expect(text).toContain('Bank ties to statement');
        expect(text).toContain('difference $0.01');
        expect((await one<{ n: number }>('SELECT count(*)::int AS n FROM journal WHERE vehicle_id = $1', [v.LP])).n).toBe(journalsBefore);
        await alex.submit(`/closes/${bad}/reject`, { reason: 'Bank balance mistyped' });
      }
      const closeId = (await pat.submit(`/periods/${pid}/close`, { bank, fairValue: fv, note: 'Test valuation' })).split('/').pop()!;
      expect(await pat.refused(`/closes/${closeId}/approve`)).toMatch(/approve|prepar/i);
      await alex.submit(`/closes/${closeId}/approve`);
      expect((await one<{ status: string }>('SELECT status FROM period WHERE id = $1', [pid])).status).toBe('locked');
      expect((await pat.get(`/closes/${closeId}`)).text).not.toContain('failed');
    }

    // Allocation figures on the LP screen: Investor A's net capital $813,000.00 (acceptance step 3).
    const lp = await pat.get(`/vehicles/${v.LP}?asAt=2026-12-31`);
    expect(lp.text).toContain('$813,000.00');
    expect(lp.text).toContain('Total (balances)');

    await alex.submit(`/funds/${fundId}/statements?period=2026-12-31`);
    const docs = (await pool.query<{ id: string }>(
      `SELECT d.id FROM document d JOIN commitment c ON c.id = d.commitment_id WHERE c.fund_id = $1 AND d.document_type = 'capital_statement'`, [fundId])).rows;
    expect(docs).toHaveLength(5);
    expect(await alex.refused(`/funds/${fundId}/statements?period=2026-12-31`)).toMatch(/already been issued/);
  });

  it('a posted journal can only be corrected by an approved reversal, and a locked period only reopened by a second person', async () => {
    const { id: journalId } = await one<{ id: string }>(`SELECT id FROM journal WHERE vehicle_id = $1 AND description = 'Interest received'`, [v.LP]);
    const page = await pat.get(`/journals/${journalId}`);
    expect(page.text).toContain('Request a reversal');
    // The period is locked, so the reversal request is accepted but approval is refused until the period reopens.
    await pat.submit(`/journals/${journalId}/reverse`, { reason: 'Wrong amount' });
    const { id: rev } = await one<{ id: string }>(`SELECT id FROM ledger_request WHERE kind = 'reverse_journal' AND status = 'requested'`);
    expect(await alex.refused(`/ledger-requests/${rev}/approve`)).toMatch(/locked/);
    await alex.submit(`/ledger-requests/${rev}/reject`, { reason: 'Test only' });

    const { id: pid } = await one<{ id: string }>('SELECT id FROM period WHERE vehicle_id = $1', [v.LP]);
    await pat.submit(`/periods/${pid}/reopen`, { reason: 'Test reopen' });
    const { id: reopen } = await one<{ id: string }>(`SELECT id FROM ledger_request WHERE kind = 'reopen_period' AND status = 'requested'`);
    expect(await pat.refused(`/ledger-requests/${reopen}/approve`)).toMatch(/someone else/);
    await alex.submit(`/ledger-requests/${reopen}/approve`);
    expect((await one<{ status: string }>('SELECT status FROM period WHERE id = $1', [pid])).status).toBe('open');
  });

  it('approvals happen only on review pages that show everything being approved', async () => {
    // The work queue offers Review, never a one-click approval.
    const { id: entityId } = await one<{ id: string }>("SELECT id FROM investor_entity WHERE legal_name = 'Admin Investor B Pty Ltd'");
    await pat.submit('/registry/new/entity-update', { entityId, bankName: 'Admin Investor B Pty Ltd', bsb: '062-000', accountNumber: '77778888' });
    const { id: change } = await one<{ id: string }>(`SELECT id FROM change_request WHERE status = 'pending' ORDER BY prepared_at DESC LIMIT 1`);
    const queue = await alex.get('/');
    expect(queue.text).toContain(`href="/registry/${change}"`);
    expect(queue.text).not.toContain('action="/registry/');
    // The review shows what is on file now against what is proposed, and warns that verification will be cleared.
    const review = await alex.get(`/registry/${change}`);
    expect(review.text).toContain('91000002');
    expect(review.text).toContain('77778888');
    expect(review.text).toContain('clears the current verification');
    await alex.submit(`/registry/${change}/reject`, { reason: 'Not requested by the investor' });

    // A manual journal's review shows every line.
    const acct = async (role: string) => (await one<{ id: string }>('SELECT id FROM account WHERE vehicle_id = $1 AND role = $2', [v.TB, role])).id;
    const req = await pat.submit(`/vehicles/${v.TB}/journals`, { date: '2027-01-05', description: 'Audit fee accrual',
      account0: await acct('fund_expenses'), debit0: '12,345.67', memo0: 'FY27 audit', account1: await acct('cash'), credit1: '12,345.67' });
    const jr = await alex.get(req);
    expect(jr.text).toContain('5100 Fund expenses');
    expect(jr.text).toContain('$12,345.67');
    expect(jr.text).toContain('FY27 audit');
    await alex.submit(`${req}/reject`, { reason: 'Test only' });
  });

  it('refused actions are listed for review', async () => {
    const page = await alex.get('/refusals');
    expect(page.text).toContain('does not balance');
    expect(page.text).toContain('requestJournal');
    expect((await pat.get(`/funds/${fundId}`)).text).toContain('Restatements (closed periods reopened): <strong>1</strong>');
  });

  it('every page renders', async () => {
    const { id: journalId } = await one<{ id: string }>('SELECT id FROM journal WHERE vehicle_id = $1 LIMIT 1', [v.LP]);
    const { id: accountId } = await one<{ id: string }>(`SELECT id FROM account WHERE vehicle_id = $1 AND role = 'cash'`, [v.LP]);
    for (const url of ['/', '/funds', `/funds/${fundId}`, `/funds/${fundId}/documents`, '/registry', '/investors', `/vehicles/${v.TB}`,
      `/vehicles/${v.LP}/journals/new`, `/journals/${journalId}`, `/accounts/${accountId}`, `/funds/${fundId}/events/new?type=distribution`,
      '/registry/new/fund', '/registry/new/commitment', '/registry/new/entity-update', `/registry/new/fee-terms?fund=${fundId}`, `/funds/${fundId}/offsets/new`]) {
      const r = await pat.get(url);
      expect(r.status, url).toBe(200);
    }
  });
});

describe('admin interface: paying the manager and reversing a fee run', () => {
  let pool: pg.Pool;
  let pat: Browser;
  let alex: Browser;
  let g: Awaited<ReturnType<typeof createTestFund>>;
  beforeAll(async () => {
    pool = makePool();
    const app = createApp({ pool, store: fileStore(await mkdtemp(path.join(tmpdir(), 'helios-admin-mgr-'))), cookieSecret: 'test-secret' }, { signIn: 'local-test-users' });
    g = await createTestFund(pool, [{ investor: 'M', amountCents: 2_000_000_00n }]);
    pat = new Browser(app);
    alex = new Browser(app);
    await pat.signIn(g.preparer);
    await alex.signIn(g.approver);
  });
  afterAll(async () => pool.end());
  const latest = async (kind: string) => (await pool.query<{ id: string }>(
    `SELECT id FROM change_request WHERE kind = $1 AND status = 'pending' ORDER BY prepared_at DESC LIMIT 1`, [kind])).rows[0]!.id;

  it('manager set-up, a fee run, then a payment reviewed with the bank account and cash in full', async () => {
    await pat.submit('/registry/new/fee-terms', { fundId: g.fundId, effectiveFrom: '2026-10-01', rateIp: '2', ratePost: '', ipEnd: '2030-09-30',
      defaultVehicle: g.vehicles.LP.id, ritc: '75', offset_transaction: '100', offset_monitoring: '100', offset_director: '100', offset_break: '100', offset_other: '100' });
    await alex.submit(`/registry/${await latest('set_fee_terms')}/approve`);
    await pat.submit('/registry/new/manager', { legalName: 'Screen Manager Pty Ltd', abn: '', bankName: 'Screen Manager Pty Ltd', bsb: '062-000', accountNumber: '12341234' });
    await alex.submit(`/registry/${await latest('create_manager')}/approve`);
    const { id: managerId } = (await pool.query("SELECT id FROM manager WHERE legal_name = 'Screen Manager Pty Ltd'")).rows[0];
    await pat.submit('/registry/new/fund-manager', { fundId: g.fundId, managerId });
    await alex.submit(`/registry/${await latest('set_fund_manager')}/approve`);
    await pat.submit('/registry/new/manager-verify', { managerId, method: 'phone_callback' });
    const verify = await latest('verify_manager_banking');
    expect((await alex.get(`/registry/${verify}`)).text).toContain('BSB 062-000 · account 12341234');
    await alex.submit(`/registry/${verify}/approve`);
    expect((await pat.get('/managers')).text).toContain('Screen Manager Pty Ltd');

    const run = await pat.submit(`/funds/${g.fundId}/fee-runs`, { quarterStart: '2026-10-01' });
    await alex.submit(`${run}/approve`);
    const fund = await pat.get(`/funds/${g.fundId}`);
    expect(fund.text).toContain('Fee runs with an amount due to the manager');
    expect(fund.text).toContain('$11,000.00');                    // $10,000 fee + $1,000 GST
    const runId = run.split('/').pop()!;
    const pay = await pat.submit(`/funds/${g.fundId}/manager-payments`, { [`run:${runId}`]: 'on', paymentDate: '2026-12-01' });
    const review = await alex.get(pay);
    for (const t of ['Screen Manager Pty Ltd', 'BSB 062-000', '12341234', '$11,000.00', 'more than the cash at bank']) expect(review.text).toContain(t);
    expect((await alex.get('/')).text).toContain(`href="${pay}"`);
    const reviewed = review.text.match(/name="reviewed" value="([0-9a-f]{64})"/)![1]!;
    expect((await alex.post(`${pay}/approve`, { reviewed })).status).toBe(302);
    expect((await alex.get(pay)).text).toContain('Paid to');

    // Reversal: requested on the fee run page, approved on its own review page, which warns the manager was paid.
    const rev = await pat.submit(`${run}/reverse`, { reason: 'Wrong rate' });
    const revPage = await alex.get(rev);
    expect(revPage.text).toContain('already been paid');
    await alex.submit(`${rev}/approve`);
    expect((await pat.get(`/funds/${g.fundId}`)).text).toContain('The manager owes the fund back');
  });
});
