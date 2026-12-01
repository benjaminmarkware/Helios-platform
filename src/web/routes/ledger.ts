import { Hono, type Context } from 'hono';
import { html } from 'hono/html';
import { approveClose, CloseError, prepareClose, rejectClose, type CheckResult } from '../../close/quarter-end.js';
import { positionCapital, trialBalance } from '../../ledger/balances.js';
import { startClosing } from '../../ledger/periods.js';
import type { LineProposal } from '../../ledger/post.js';
import { approveLedgerRequest, rejectLedgerRequest, requestJournal, requestReopen, requestReversal } from '../../ledger/requests.js';
import { au, auTime, aud, badge, dollarsField, layout, postButton, rejectForm, table, UserError, type Env } from '../ui.js';

export const ledgerRoutes = new Hono<Env>();
const str = (v: unknown) => String(v ?? '').trim();
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
const dr = (c: bigint) => (c > 0n ? aud(c) : '');
const cr = (c: bigint) => (c < 0n ? aud(-c) : '');

async function vehicleHead(c: Context<Env>, vehicleId: string) {
  return (await c.get('deps').pool.query<{ id: string; code: string; name: string; fund_id: string; fund: string }>(
    'SELECT v.id, v.code, v.name, v.fund_id, f.name AS fund FROM vehicle v JOIN fund f ON f.id = v.fund_id WHERE v.id = $1', [vehicleId])).rows[0];
}

// --- Vehicle: periods, trial balance, investor capital, requests, journals -----------------------------
ledgerRoutes.get('/vehicles/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const v = await vehicleHead(c, c.req.param('id'));
  if (!v) return c.notFound();
  const periods = (await pool.query<{ id: string; start_date: string; end_date: string; status: string; close_id: string | null; close_status: string | null }>(
    `SELECT p.id, to_char(p.start_date, 'YYYY-MM-DD') AS start_date, to_char(p.end_date, 'YYYY-MM-DD') AS end_date, p.status,
            pc.id AS close_id, pc.status AS close_status
     FROM period p LEFT JOIN LATERAL (SELECT id, status FROM period_close WHERE period_id = p.id ORDER BY prepared_at DESC LIMIT 1) pc ON true
     WHERE p.vehicle_id = $1 ORDER BY p.start_date DESC`, [v.id])).rows;
  const asAt = str(c.req.query('asAt')) || periods.find((p) => p.status !== 'locked')?.end_date || today();
  const tb = await trialBalance(pool, v.id, asAt);
  const capital = await positionCapital(pool, v.id);
  const names = new Map((await pool.query<{ id: string; legal_name: string }>(
    'SELECT cm.id, ie.legal_name FROM commitment cm JOIN investor_entity ie ON ie.id = cm.investor_entity_id JOIN vehicle v ON v.fund_id = cm.fund_id WHERE v.id = $1', [v.id])).rows.map((r) => [r.id, r.legal_name]));
  const requests = (await pool.query<{ id: string; summary: string; status: string; prepared_by: string; preparer: string; prepared_at: Date; decider: string | null; rejection_reason: string | null; result_journal_id: string | null }>(
    `SELECT lr.id, lr.summary, lr.status, lr.prepared_by, p.name AS preparer, lr.prepared_at, d.name AS decider, lr.rejection_reason, lr.result_journal_id
     FROM ledger_request lr JOIN app_user p ON p.id = lr.prepared_by LEFT JOIN app_user d ON d.id = lr.decided_by
     WHERE lr.vehicle_id = $1 ORDER BY (lr.status = 'requested') DESC, lr.prepared_at DESC LIMIT 30`, [v.id])).rows;
  const journals = (await pool.query<{ id: string; journal_date: string; description: string; source_type: string; debits: string; preparer: string; approver: string }>(
    `SELECT j.id, to_char(j.journal_date, 'YYYY-MM-DD') AS journal_date, j.description, j.source_type,
            (SELECT sum(amount_cents) FILTER (WHERE amount_cents > 0) FROM journal_line WHERE journal_id = j.id)::text AS debits,
            p.name AS preparer, a.name AS approver
     FROM journal j JOIN app_user p ON p.id = j.prepared_by JOIN app_user a ON a.id = j.approved_by
     WHERE j.vehicle_id = $1 ORDER BY j.journal_date DESC, j.posted_at DESC LIMIT 100`, [v.id])).rows;

  const periodAction = (p: (typeof periods)[number]) => {
    if (p.status === 'open') return postButton(`/periods/${p.id}/start-closing`, 'Start closing', { confirm: 'Start closing? Only quarter-end journals can then post into this period.' });
    if (p.status === 'closing') {
      if (p.close_status === 'prepared') return html`<a href="/closes/${p.close_id}">Close prepared — review</a>`;
      return html`<a href="/periods/${p.id}/close">Prepare the close</a>`;
    }
    return html`${p.close_id ? html`<a href="/closes/${p.close_id}">Close record</a> · ` : ''}<form method="post" action="/periods/${p.id}/reopen" class="inline">
      <input name="reason" placeholder="Reason to reopen" required><button>Request reopen</button></form>`;
  };
  const totalCapital = capital.reduce((s, x) => s + x.netCapitalCents, 0n);
  return c.html(layout(me, `${v.code} — ${v.name}`, html`
    <p><a href="/funds/${v.fund_id}">${v.fund}</a> · <a href="/vehicles/${v.id}/journals/new">New manual journal</a></p>
    <h2>Periods</h2>
    ${table(['Period', 'Status', ''], periods.map((p) => html`<tr><td>${au(p.start_date)} – ${au(p.end_date)}</td><td>${badge(p.status)}</td><td>${periodAction(p)}</td></tr>`))}
    <h2>Trial balance as at ${au(asAt)}</h2>
    <form method="get" class="inline"><input type="date" name="asAt" value="${asAt}"><button>Show</button></form>
    ${table(['Code', 'Account', 'Type', 'Debit', 'Credit'], [
      ...tb.rows.filter((r) => r.balanceCents !== 0n).map((r) => html`<tr><td>${r.code}</td><td><a href="/accounts/${r.accountId}?asAt=${asAt}">${r.name}</a></td><td>${r.type}</td>
        <td class="num">${dr(r.balanceCents)}</td><td class="num">${cr(r.balanceCents)}</td></tr>`),
      html`<tr class="total"><td></td><td>Total ${tb.netCents === 0n ? '(balances)' : html`<span class="badge red">does not balance by ${aud(tb.netCents)}</span>`}</td><td></td>
        <td class="num">${aud(tb.rows.reduce((s, r) => s + (r.balanceCents > 0n ? r.balanceCents : 0n), 0n))}</td>
        <td class="num">${aud(-tb.rows.reduce((s, r) => s + (r.balanceCents < 0n ? r.balanceCents : 0n), 0n))}</td></tr>`], 'No postings yet.')}
    <h2>Investor capital (all posted journals)</h2>
    ${table(['Investor', 'Contributed', 'Returned capital', 'Income distributed', 'Allocated result', 'Net capital'], [
      ...capital.map((x) => html`<tr><td>${names.get(x.commitmentId) ?? x.commitmentId}</td><td class="num">${aud(x.contributedCents)}</td>
        <td class="num">${aud(x.returnOfCapitalCents)}</td><td class="num">${aud(x.incomeDistributedCents)}</td><td class="num">${aud(x.allocatedResultCents)}</td><td class="num">${aud(x.netCapitalCents)}</td></tr>`),
      html`<tr class="total"><td>Total</td><td></td><td></td><td></td><td></td><td class="num">${aud(totalCapital)}</td></tr>`], 'No investor positions yet.')}
    <h2 id="requests">Ledger requests</h2>
    ${table(['Request', 'Status', 'Prepared by', 'When', ''], requests.map((r) => html`<tr><td>${r.summary}${r.rejection_reason ? html`<br><span class="muted">Rejected: ${r.rejection_reason}</span>` : ''}</td>
      <td>${badge(r.status)}</td><td>${r.preparer}</td><td>${auTime(r.prepared_at)}</td>
      <td><a href="/ledger-requests/${r.id}">${r.status === 'requested' && r.prepared_by !== me.id ? 'Review and approve' : 'View'}</a>
        ${r.result_journal_id ? html` · <a href="/journals/${r.result_journal_id}">Journal</a>` : ''}</td></tr>`), 'No requests.')}
    <h2>Journals</h2>
    ${table(['Date', 'Description', 'Source', 'Amount', 'Prepared', 'Approved'], journals.map((j) => html`<tr><td>${au(j.journal_date)}</td>
      <td><a href="/journals/${j.id}">${j.description}</a></td><td>${j.source_type.replace(/_/g, ' ')}</td><td class="num">${aud(j.debits)}</td><td>${j.preparer}</td><td>${j.approver}</td></tr>`))}`));
});

// --- Account drill-down -------------------------------------------------------------------------------
ledgerRoutes.get('/accounts/:id', async (c) => {
  const { pool } = c.get('deps');
  const a = (await pool.query<{ vehicle_id: string; code: string; name: string }>('SELECT vehicle_id, code, name FROM account WHERE id = $1', [c.req.param('id')])).rows[0];
  if (!a) return c.notFound();
  const asAt = str(c.req.query('asAt')) || today();
  const lines = (await pool.query<{ journal_id: string; journal_date: string; description: string; amount: string; investor: string | null; memo: string | null }>(
    `SELECT j.id AS journal_id, to_char(j.journal_date, 'YYYY-MM-DD') AS journal_date, j.description, l.amount_cents::text AS amount, ie.legal_name AS investor, l.memo
     FROM journal_line l JOIN journal j ON j.id = l.journal_id
     LEFT JOIN position po ON po.id = l.position_id LEFT JOIN commitment cm ON cm.id = po.commitment_id LEFT JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     WHERE l.account_id = $1 AND j.journal_date <= $2 ORDER BY j.journal_date, j.posted_at, ie.legal_name`, [c.req.param('id'), asAt])).rows;
  let running = 0n;
  return c.html(layout(c.get('user'), `${a.code} ${a.name}`, html`<p><a href="/vehicles/${a.vehicle_id}?asAt=${asAt}">Back to the vehicle</a> · to ${au(asAt)}</p>
    ${table(['Date', 'Journal', 'Investor', 'Debit', 'Credit', 'Balance'], lines.map((l) => {
      const amt = BigInt(l.amount); running += amt;
      return html`<tr><td>${au(l.journal_date)}</td><td><a href="/journals/${l.journal_id}">${l.description}</a>${l.memo ? html`<br><span class="muted">${l.memo}</span>` : ''}</td>
        <td>${l.investor ?? ''}</td><td class="num">${dr(amt)}</td><td class="num">${cr(amt)}</td><td class="num">${running < 0n ? `${aud(-running)} Cr` : `${aud(running)} Dr`}</td></tr>`;
    }))}`));
});

// --- Journal detail and reversal request --------------------------------------------------------------
ledgerRoutes.get('/journals/:id', async (c) => {
  const { pool } = c.get('deps');
  const id = c.req.param('id');
  const j = (await pool.query<{
    vehicle_id: string; code: string; journal_date: string; description: string; source_type: string; source_id: string | null;
    preparer: string; approver: string; posted_at: Date; reverses_journal_id: string | null; reason: string | null; reversed_by: string | null;
  }>(`SELECT j.vehicle_id, v.code, to_char(j.journal_date, 'YYYY-MM-DD') AS journal_date, j.description, j.source_type, j.source_id,
             p.name AS preparer, a.name AS approver, j.posted_at, j.reverses_journal_id, j.reason,
             (SELECT id FROM journal r WHERE r.reverses_journal_id = j.id) AS reversed_by
      FROM journal j JOIN vehicle v ON v.id = j.vehicle_id JOIN app_user p ON p.id = j.prepared_by JOIN app_user a ON a.id = j.approved_by
      WHERE j.id = $1`, [id])).rows[0];
  if (!j) return c.notFound();
  const lines = (await pool.query<{ code: string; name: string; amount: string; investor: string | null; memo: string | null }>(
    `SELECT ac.code, ac.name, l.amount_cents::text AS amount, ie.legal_name AS investor, l.memo
     FROM journal_line l JOIN account ac ON ac.id = l.account_id
     LEFT JOIN position po ON po.id = l.position_id LEFT JOIN commitment cm ON cm.id = po.commitment_id LEFT JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     WHERE l.journal_id = $1 ORDER BY (l.amount_cents < 0), ac.code, ie.legal_name`, [id])).rows;
  const isManagerPayment = j.source_type === 'payment' && j.source_id
    ? !!(await pool.query('SELECT 1 FROM manager_payment WHERE id = $1', [j.source_id])).rowCount : false;
  const source = isManagerPayment ? `/manager-payments/${j.source_id}` : j.source_id ? ({
    capital_call: `/events/${j.source_id}`, distribution: `/events/${j.source_id}`, payment: `/events/${j.source_id}`,
    cash_receipt: `/receipts/${j.source_id}`, management_fee: `/fee-runs/${j.source_id}`, quarter_end: `/closes/${j.source_id}`, valuation: `/closes/${j.source_id}`,
  } as Record<string, string>)[j.source_type] : undefined;
  const totalDr = lines.reduce((s, l) => s + (BigInt(l.amount) > 0n ? BigInt(l.amount) : 0n), 0n);
  return c.html(layout(c.get('user'), `Journal: ${j.description}`, html`
    <p><a href="/vehicles/${j.vehicle_id}">${j.code}</a> · ${au(j.journal_date)} · ${j.source_type.replace(/_/g, ' ')}${source ? html` · <a href="${source}">Source</a>` : ''}
      · Prepared by ${j.preparer} · Approved by ${j.approver} · Posted ${auTime(j.posted_at)}</p>
    ${j.reverses_journal_id ? html`<div class="warn">Reverses <a href="/journals/${j.reverses_journal_id}">this journal</a>. Reason: ${j.reason}</div>` : ''}
    ${j.reversed_by ? html`<div class="warn">Reversed by <a href="/journals/${j.reversed_by}">this journal</a>.</div>` : ''}
    ${table(['Account', 'Investor', 'Debit', 'Credit'], [
      ...lines.map((l) => { const a = BigInt(l.amount); return html`<tr><td>${l.code} ${l.name}${l.memo ? html`<br><span class="muted">${l.memo}</span>` : ''}</td><td>${l.investor ?? ''}</td>
        <td class="num">${dr(a)}</td><td class="num">${cr(a)}</td></tr>`; }),
      html`<tr class="total"><td>Total</td><td></td><td class="num">${aud(totalDr)}</td><td class="num">${aud(totalDr)}</td></tr>`])}
    ${!j.reversed_by && j.source_type !== 'reversal' ? html`<form method="post" action="/journals/${id}/reverse" class="stack card">
      <strong>Request a reversal</strong> <span class="muted">Posted journals are never edited. A reversal posts the mirror image, linked to this journal; a second person approves it.</span>
      <label>Reason</label><input name="reason" required size="60">
      <label>Date (leave blank for the original date; it must fall in an open period)</label><input type="date" name="date">
      <p><button>Submit reversal for approval</button></p></form>` : ''}`));
});

ledgerRoutes.post('/journals/:id/reverse', async (c) => {
  const b = await c.req.parseBody();
  const id = await requestReversal(c.get('deps').pool, { actor: c.get('user').id, journalId: c.req.param('id'), reason: str(b.reason), ...(str(b.date) ? { date: str(b.date) } : {}) });
  return c.redirect(`/ledger-requests/${id}`);
});

// --- Manual journals ----------------------------------------------------------------------------------
const LINE_ROWS = 8;
ledgerRoutes.get('/vehicles/:id/journals/new', async (c) => {
  const { pool } = c.get('deps');
  const v = await vehicleHead(c, c.req.param('id'));
  if (!v) return c.notFound();
  const accounts = (await pool.query<{ id: string; code: string; name: string; requires_position: boolean }>(
    'SELECT id, code, name, requires_position FROM account WHERE vehicle_id = $1 ORDER BY code', [v.id])).rows;
  const positions = (await pool.query<{ id: string; legal_name: string }>(
    `SELECT po.id, ie.legal_name FROM position po JOIN commitment cm ON cm.id = po.commitment_id JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     WHERE po.vehicle_id = $1 ORDER BY ie.legal_name`, [v.id])).rows;
  return c.html(layout(c.get('user'), `New manual journal — ${v.code}`, html`
    <form method="post" action="/vehicles/${v.id}/journals" class="stack card">
      <label>Date</label><input type="date" name="date" required>
      <label>Description</label><input name="description" required size="60" placeholder="e.g. Purchase of investment in Example Co">
      <label>Lines (debits must equal credits; blank rows are ignored)</label>
      <table><thead><tr><th>Account</th><th>Investor (only for capital accounts)</th><th class="num">Debit</th><th class="num">Credit</th><th>Memo</th></tr></thead><tbody>
      ${Array.from({ length: LINE_ROWS }, (_, i) => html`<tr>
        <td><select name="account${i}"><option value=""></option>${accounts.map((a) => html`<option value="${a.id}">${a.code} ${a.name}${a.requires_position ? ' *' : ''}</option>`)}</select></td>
        <td><select name="position${i}"><option value=""></option>${positions.map((p) => html`<option value="${p.id}">${p.legal_name}</option>`)}</select></td>
        <td class="num"><input class="num" name="debit${i}"></td><td class="num"><input class="num" name="credit${i}"></td><td><input name="memo${i}" size="20"></td></tr>`)}
      </tbody></table>
      <p class="muted">* needs an investor. Submitting checks the journal balances; a second person approves it before it posts.</p>
      <p><button class="primary">Submit for approval</button> <a href="/vehicles/${v.id}">Cancel</a></p>
    </form>`));
});

ledgerRoutes.post('/vehicles/:id/journals', async (c) => {
  const b = await c.req.parseBody();
  const lines: LineProposal[] = [];
  for (let i = 0; i < LINE_ROWS; i++) {
    const accountId = str(b[`account${i}`]);
    const debit = dollarsField(b[`debit${i}`], `Line ${i + 1} debit`);
    const credit = dollarsField(b[`credit${i}`], `Line ${i + 1} credit`);
    if (!accountId && !debit && !credit) continue;
    if (!accountId) throw new UserError(`Line ${i + 1} has an amount but no account.`);
    if ((debit && credit) || (!debit && !credit)) throw new UserError(`Line ${i + 1} needs either a debit or a credit.`);
    if (debit < 0n || credit < 0n) throw new UserError(`Line ${i + 1}: enter positive amounts in the debit or credit column.`);
    const positionId = str(b[`position${i}`]);
    const memo = str(b[`memo${i}`]);
    lines.push({ accountId, amountCents: debit || -credit, ...(positionId ? { positionId } : {}), ...(memo ? { memo } : {}) });
  }
  const requestId = await requestJournal(c.get('deps').pool, { actor: c.get('user').id,
    journal: { vehicleId: c.req.param('id'), date: str(b.date), description: str(b.description), lines } });
  return c.redirect(`/ledger-requests/${requestId}`);
});

// --- Review a ledger request: the full journal, reversal or reopening being approved -----------------------
ledgerRoutes.get('/ledger-requests/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const r = (await pool.query<{
    id: string; kind: string; vehicle_id: string; code: string; summary: string; status: string; prepared_by: string; preparer: string; prepared_at: Date;
    decider: string | null; decided_at: Date | null; rejection_reason: string | null; result_journal_id: string | null;
    payload: { date?: string; description?: string; journalId?: string; periodId?: string; reason?: string;
      lines?: Array<{ accountId: string; amountCents: string; positionId?: string; memo?: string }> };
  }>(`SELECT lr.id, lr.kind, lr.vehicle_id, v.code, lr.summary, lr.status, lr.prepared_by, p.name AS preparer, lr.prepared_at,
             d.name AS decider, lr.decided_at, lr.rejection_reason, lr.result_journal_id, lr.payload
      FROM ledger_request lr JOIN vehicle v ON v.id = lr.vehicle_id JOIN app_user p ON p.id = lr.prepared_by LEFT JOIN app_user d ON d.id = lr.decided_by
      WHERE lr.id = $1`, [c.req.param('id')])).rows[0];
  if (!r) return c.notFound();
  const accounts = new Map((await pool.query<{ id: string; label: string }>(
    "SELECT id, code || ' ' || name AS label FROM account WHERE vehicle_id = $1", [r.vehicle_id])).rows.map((a) => [a.id, a.label]));
  const investors = new Map((await pool.query<{ id: string; legal_name: string }>(
    `SELECT po.id, ie.legal_name FROM position po JOIN commitment cm ON cm.id = po.commitment_id JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     WHERE po.vehicle_id = $1`, [r.vehicle_id])).rows.map((x) => [x.id, x.legal_name]));
  const linesTable = (lines: Array<{ account: string; investor?: string; amount: bigint; memo?: string | null }>) => {
    const dr = lines.reduce((t, l) => t + (l.amount > 0n ? l.amount : 0n), 0n);
    const cr = -lines.reduce((t, l) => t + (l.amount < 0n ? l.amount : 0n), 0n);
    return table(['Account', 'Investor', 'Debit', 'Credit', 'Memo'], [
      ...lines.map((l) => html`<tr><td>${l.account}</td><td>${l.investor ?? ''}</td><td class="num">${l.amount > 0n ? aud(l.amount) : ''}</td>
        <td class="num">${l.amount < 0n ? aud(-l.amount) : ''}</td><td>${l.memo ?? ''}</td></tr>`),
      html`<tr class="total"><td>Total</td><td></td><td class="num">${aud(dr)}</td><td class="num">${aud(cr)}</td><td></td></tr>`]);
  };
  const p = r.payload;
  let body: ReturnType<typeof html>;
  if (r.kind === 'post_journal') {
    body = html`<table><tr><th style="width:200px">Vehicle</th><td>${r.code}</td></tr><tr><th>Date</th><td>${au(p.date)}</td></tr>
      <tr><th>Description</th><td>${p.description}</td></tr></table>
      ${linesTable((p.lines ?? []).map((l) => ({ account: accounts.get(l.accountId) ?? l.accountId, ...(l.positionId ? { investor: investors.get(l.positionId) ?? l.positionId } : {}),
        amount: BigInt(l.amountCents), memo: l.memo ?? null })))}
      <p class="muted">Approving posts exactly these lines.</p>`;
  } else if (r.kind === 'reverse_journal') {
    const j = (await pool.query<{ journal_date: string; description: string }>(
      "SELECT to_char(journal_date, 'YYYY-MM-DD') AS journal_date, description FROM journal WHERE id = $1", [p.journalId])).rows[0];
    const orig = (await pool.query<{ label: string; legal_name: string | null; amount: string; memo: string | null }>(
      `SELECT a.code || ' ' || a.name AS label, ie.legal_name, l.amount_cents::text AS amount, l.memo FROM journal_line l JOIN account a ON a.id = l.account_id
       LEFT JOIN position po ON po.id = l.position_id LEFT JOIN commitment cm ON cm.id = po.commitment_id LEFT JOIN investor_entity ie ON ie.id = cm.investor_entity_id
       WHERE l.journal_id = $1 ORDER BY (l.amount_cents < 0), a.code`, [p.journalId])).rows;
    body = html`<table><tr><th style="width:200px">Vehicle</th><td>${r.code}</td></tr>
      <tr><th>Journal to reverse</th><td><a href="/journals/${p.journalId}">${j?.description}</a>, dated ${au(j?.journal_date)}</td></tr>
      <tr><th>Reversal date</th><td>${au(p.date ?? j?.journal_date)}</td></tr><tr><th>Reason</th><td>${p.reason}</td></tr></table>
      <h2>The reversal will post (the original with debits and credits swapped)</h2>
      ${linesTable(orig.map((l) => ({ account: l.label, ...(l.legal_name ? { investor: l.legal_name } : {}), amount: -BigInt(l.amount), memo: l.memo })))}`;
  } else {
    const per = (await pool.query<{ start_date: string; end_date: string; status: string }>(
      "SELECT to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date, status FROM period WHERE id = $1", [p.periodId])).rows[0];
    body = html`<table><tr><th style="width:200px">Vehicle</th><td>${r.code}</td></tr>
      <tr><th>Period</th><td>${au(per?.start_date)} to ${au(per?.end_date)} (${per?.status})</td></tr><tr><th>Reason</th><td>${p.reason}</td></tr></table>
      <div class="warn">Reopening a closed and locked period counts as a restatement. Any change will need a fresh quarter-end close, and statements already issued for this period may need reissuing.</div>`;
  }
  const kindLabel = { post_journal: 'Manual journal', reverse_journal: 'Reversal', reopen_period: 'Reopen a locked period' }[r.kind] ?? r.kind;
  return c.html(layout(me, `${kindLabel} — ${r.code}`, html`
    <p><a href="/vehicles/${r.vehicle_id}#requests">${r.code}</a> · ${badge(r.status)} · Prepared by ${r.preparer} ${auTime(r.prepared_at)}${r.decider ? ` · Decided by ${r.decider} ${auTime(r.decided_at)}` : ''}
      ${r.result_journal_id ? html` · <a href="/journals/${r.result_journal_id}">Posted journal</a>` : ''}</p>
    ${r.rejection_reason ? html`<div class="warn">Rejected: ${r.rejection_reason}</div>` : ''}
    <div class="card">${body}</div>
    ${r.status === 'requested' ? (r.prepared_by === me.id ? html`<p class="muted">You prepared this. Someone else must review and approve it.</p>`
      : html`<div class="actions">${postButton(`/ledger-requests/${r.id}/approve`, 'Approve', { tone: 'primary' })}${rejectForm(`/ledger-requests/${r.id}/reject`)}</div>`) : ''}`));
});

ledgerRoutes.post('/ledger-requests/:id/approve', async (c) => {
  await approveLedgerRequest(c.get('deps').pool, { actor: c.get('user').id, requestId: c.req.param('id') });
  return c.redirect(`/ledger-requests/${c.req.param('id')}`);
});
ledgerRoutes.post('/ledger-requests/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectLedgerRequest(c.get('deps').pool, { actor: c.get('user').id, requestId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/ledger-requests/${c.req.param('id')}`);
});

// --- Periods and the quarter-end close ----------------------------------------------------------------
const periodVehicle = async (c: Context<Env>, periodId: string) =>
  (await c.get('deps').pool.query<{ vehicle_id: string; code: string; start_date: string; end_date: string; status: string }>(
    `SELECT p.vehicle_id, v.code, to_char(p.start_date, 'YYYY-MM-DD') AS start_date, to_char(p.end_date, 'YYYY-MM-DD') AS end_date, p.status
     FROM period p JOIN vehicle v ON v.id = p.vehicle_id WHERE p.id = $1`, [periodId])).rows[0];

ledgerRoutes.post('/periods/:id/start-closing', async (c) => {
  await startClosing(c.get('deps').pool, { actor: c.get('user').id, periodId: c.req.param('id') });
  return c.redirect(`/vehicles/${(await periodVehicle(c, c.req.param('id')))?.vehicle_id}`);
});

ledgerRoutes.post('/periods/:id/reopen', async (c) => {
  const b = await c.req.parseBody();
  const requestId = await requestReopen(c.get('deps').pool, { actor: c.get('user').id, periodId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/ledger-requests/${requestId}`);
});

ledgerRoutes.get('/periods/:id/close', async (c) => {
  const p = await periodVehicle(c, c.req.param('id'));
  if (!p) return c.notFound();
  return c.html(layout(c.get('user'), `Prepare the close — ${p.code}, period ending ${au(p.end_date)}`, html`
    <p class="muted">Enter the two figures that come from outside the ledger. A second person approves the close; approval books the valuation,
      allocates every result to investors by net contributed capital at ${au(p.end_date)}, and runs every check. If any check fails, nothing posts.</p>
    <form method="post" action="/periods/${c.req.param('id')}/close" class="stack card">
      <label>Bank statement balance at ${au(p.end_date)} (AUD)</label><input class="num" name="bank" required>
      <label>Investments at fair value at ${au(p.end_date)} (AUD)</label><input class="num" name="fairValue" required value="0.00">
      <label>Note (e.g. source of the valuation)</label><input name="note" size="60">
      <p><button class="primary">Submit the close for approval</button> <a href="/vehicles/${p.vehicle_id}">Cancel</a></p>
    </form>`));
});

ledgerRoutes.post('/periods/:id/close', async (c) => {
  const b = await c.req.parseBody();
  const closeId = await prepareClose(c.get('deps').pool, {
    actor: c.get('user').id, periodId: c.req.param('id'),
    bankStatementBalanceCents: dollarsField(b.bank, 'Bank statement balance'),
    investmentsFairValueCents: dollarsField(b.fairValue, 'Investments fair value'),
    ...(str(b.note) ? { note: str(b.note) } : {}),
  });
  return c.redirect(`/closes/${closeId}`);
});

async function closePage(c: Context<Env>, closeId: string, failure?: CloseError) {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const pc = (await pool.query<{
    period_id: string; bank: string; fv: string; note: string | null; status: string; prepared_by: string; preparer: string; prepared_at: Date;
    decider: string | null; decided_at: Date | null; rejection_reason: string | null;
    checks: { checks: CheckResult[]; warnings: string[]; valuationJournalId: string | null; allocationJournalId: string | null } | null;
  }>(`SELECT pc.period_id, pc.bank_statement_balance_cents::text AS bank, pc.investments_fair_value_cents::text AS fv, pc.note, pc.status,
             pc.prepared_by, p.name AS preparer, pc.prepared_at, d.name AS decider, pc.decided_at, pc.rejection_reason, pc.checks
      FROM period_close pc JOIN app_user p ON p.id = pc.prepared_by LEFT JOIN app_user d ON d.id = pc.decided_by WHERE pc.id = $1`, [closeId])).rows[0];
  if (!pc) return c.notFound();
  const p = (await periodVehicle(c, pc.period_id))!;
  const checks = pc.checks?.checks ?? failure?.failedChecks ?? [];
  return c.html(layout(me, `Quarter-end close — ${p.code}, period ending ${au(p.end_date)}`, html`
    <p><a href="/vehicles/${p.vehicle_id}">${p.code}</a> · ${badge(pc.status)} · Prepared by ${pc.preparer} ${auTime(pc.prepared_at)}${pc.decider ? ` · Decided by ${pc.decider} ${auTime(pc.decided_at)}` : ''}</p>
    ${failure ? html`<div class="err" style="white-space:pre-line">${failure.message}</div>
      <p class="muted">Fix the cause (or reject this close if an input is wrong), then approve again or prepare a new close.</p>` : ''}
    ${pc.rejection_reason ? html`<div class="warn">Rejected: ${pc.rejection_reason}</div>` : ''}
    <div class="card"><table>
      <tr><td>Bank statement balance</td><td class="num">${aud(pc.bank)}</td></tr>
      <tr><td>Investments at fair value</td><td class="num">${aud(pc.fv)}</td></tr>
      ${pc.note ? html`<tr><td>Note</td><td>${pc.note}</td></tr>` : ''}</table></div>
    ${checks.length ? html`<h2>Checks</h2>${table(['Check', 'Result', 'Detail'], checks.map((x) => html`<tr><td>${x.check}</td><td>${badge(x.passed ? 'passed' : 'failed')}</td><td>${x.detail}</td></tr>`))}` : ''}
    ${pc.checks?.warnings?.length ? html`<h2>Warnings</h2><div class="warn">${pc.checks.warnings.map((w) => html`<div>${w}</div>`)}</div>` : ''}
    ${pc.checks ? html`<p>${pc.checks.valuationJournalId ? html`<a href="/journals/${pc.checks.valuationJournalId}">Valuation journal</a> · ` : ''}
      ${pc.checks.allocationJournalId ? html`<a href="/journals/${pc.checks.allocationJournalId}">Allocation journal</a>` : 'No results to allocate'}</p>` : ''}
    ${pc.status === 'prepared' ? (pc.prepared_by === me.id ? html`<p class="muted">Waiting for another person to approve.</p>`
      : html`<div class="actions">${postButton(`/closes/${closeId}/approve`, 'Approve: value, allocate, check and lock', { tone: 'primary', confirm: 'Approve the close? If every check passes the period will lock.' })}
        ${rejectForm(`/closes/${closeId}/reject`)}</div>`) : ''}`));
}

ledgerRoutes.get('/closes/:id', (c) => closePage(c, c.req.param('id')));
ledgerRoutes.post('/closes/:id/approve', async (c) => {
  try {
    await approveClose(c.get('deps').pool, { actor: c.get('user').id, closeId: c.req.param('id') });
  } catch (err) {
    if (err instanceof CloseError && err.code === 'checks_failed') return closePage(c, c.req.param('id'), err);
    throw err;
  }
  return c.redirect(`/closes/${c.req.param('id')}`);
});
ledgerRoutes.post('/closes/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectClose(c.get('deps').pool, { actor: c.get('user').id, closeId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/closes/${c.req.param('id')}`);
});
