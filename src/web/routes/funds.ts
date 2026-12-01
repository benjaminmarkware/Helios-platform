import { Hono } from 'hono';
import { html } from 'hono/html';
import { issueCallNotices } from '../../documents/call-notice.js';
import { issueCapitalStatements } from '../../documents/capital-statement.js';
import { issueDistributionNotices } from '../../documents/distribution-notice.js';
import { sha256 } from '../../documents/store.js';
import { postCapitalCall } from '../../engines/post-call.js';
import {
  approveDistributionPayment, paidTo, paymentPayees, postDistribution, rejectDistributionPayment, requestDistributionPayment,
} from '../../engines/post-distribution.js';
import { approveReceipts, recordReceipts, rejectReceipts } from '../../engines/receipts.js';
import {
  approve, cancel, CALL_PURPOSES, createDraft, DISTRIBUTION_PURPOSES, sendBack, submitForApproval,
  type ComponentInput, type EventType, type Purpose,
} from '../../events/fund-events.js';
import { FEE_TYPES, bpText, feeTermsHistory, ppmText, approveOffsettableFee, recordOffsettableFee, rejectOffsettableFee, type FeeType } from '../../fees/terms.js';
import { approveFeeRun, approveFeeRunReversal, offsetsCarriedForward, prepareFeeRun, rejectFeeRun, rejectFeeRunReversal, requestFeeRunReversal } from '../../fees/run.js';
import { approveManagerPayment, feeRunsDue, managerOwesBack, managerPaymentReview, rejectManagerPayment, requestManagerPayment } from '../../fees/manager-payments.js';
import type { FeeProposal } from '../../engines/fees.js';
import { commitmentBalances } from '../../ledger/balances.js';
import { formatDuration, serviceLevels } from '../../reporting/service-levels.js';
import { au, auTime, aud, badge, dollarsField, layout, postButton, rejectForm, table, UserError, type Env } from '../ui.js';

export const fundRoutes = new Hono<Env>();
const str = (v: unknown) => String(v ?? '').trim();
const label = (s: string) => s.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase());

// --- Funds --------------------------------------------------------------------------------------------
fundRoutes.get('/funds', async (c) => {
  const { rows } = await c.get('deps').pool.query<{ id: string; name: string; client: string; vintage: number | null; is_test: boolean; vehicles: string; committed: string }>(
    `SELECT f.id, f.name, cl.name AS client, f.vintage, f.is_test,
            (SELECT string_agg(code, ', ' ORDER BY code) FROM vehicle WHERE fund_id = f.id) AS vehicles,
            (SELECT coalesce(sum(amount_cents), 0)::text FROM commitment WHERE fund_id = f.id AND status = 'active') AS committed
     FROM fund f JOIN client cl ON cl.id = f.client_id ORDER BY f.name`);
  return c.html(layout(c.get('user'), 'Funds', html`<p><a href="/registry/new/fund">New fund</a> (through the registry)</p>
    ${table(['Fund', 'Client', 'Vintage', 'Vehicles', 'Committed'], rows.map((f) => html`<tr><td><a href="/funds/${f.id}">${f.name}</a> ${f.is_test ? badge('test') : ''}</td>
      <td>${f.client}</td><td>${f.vintage ?? ''}</td><td>${f.vehicles ?? ''}</td><td class="num">${aud(f.committed)}</td></tr>`))}`));
});

fundRoutes.get('/funds/:id', async (c) => {
  const { pool } = c.get('deps');
  const fundId = c.req.param('id');
  const fund = (await pool.query<{ name: string; client: string }>('SELECT f.name, cl.name AS client FROM fund f JOIN client cl ON cl.id = f.client_id WHERE f.id = $1', [fundId])).rows[0];
  if (!fund) return c.notFound();
  const vehicles = (await pool.query<{ id: string; code: string; name: string; bank: string | null; period: string | null; status: string | null }>(
    `SELECT v.id, v.code, v.name, v.bank_account_number AS bank,
            (SELECT to_char(start_date, 'DD/MM/YYYY') || ' – ' || to_char(end_date, 'DD/MM/YYYY') FROM period p WHERE p.vehicle_id = v.id AND p.status <> 'locked' ORDER BY start_date LIMIT 1) AS period,
            (SELECT status FROM period p WHERE p.vehicle_id = v.id AND p.status <> 'locked' ORDER BY start_date LIMIT 1) AS status
     FROM vehicle v WHERE v.fund_id = $1 ORDER BY v.code`, [fundId])).rows;
  const commitments = (await pool.query<{ id: string; legal_name: string; close_date: string; status: string }>(
    `SELECT c.id, ie.legal_name, to_char(c.close_date, 'YYYY-MM-DD') AS close_date, c.status
     FROM commitment c JOIN investor_entity ie ON ie.id = c.investor_entity_id WHERE c.fund_id = $1 ORDER BY ie.legal_name`, [fundId])).rows;
  const bal = new Map((await commitmentBalances(pool, fundId)).map((b) => [b.commitmentId, b]));
  const events = (await pool.query<{ id: string; event_type: string; event_date: string; description: string | null; status: string; total: string }>(
    `SELECT fe.id, fe.event_type, to_char(fe.event_date, 'YYYY-MM-DD') AS event_date, fe.description, fe.status,
            (SELECT coalesce(sum(a.amount_cents), 0)::text FROM event_component ec JOIN event_component_amount a ON a.component_id = ec.id WHERE ec.fund_event_id = fe.id) AS total
     FROM fund_event fe WHERE fe.fund_id = $1 ORDER BY fe.event_date DESC, fe.created_at DESC`, [fundId])).rows;
  const periodEnds = (await pool.query<{ end_date: string; locked: number; vehicles: number; issued: number }>(
    `SELECT to_char(p.end_date, 'YYYY-MM-DD') AS end_date, count(*) FILTER (WHERE p.status = 'locked')::int AS locked,
            (SELECT count(*)::int FROM vehicle WHERE fund_id = $1) AS vehicles,
            (SELECT count(*)::int FROM document d JOIN commitment cm ON cm.id = d.commitment_id
              WHERE cm.fund_id = $1 AND d.document_type = 'capital_statement' AND d.period_end = p.end_date) AS issued
     FROM period p JOIN vehicle v ON v.id = p.vehicle_id WHERE v.fund_id = $1 GROUP BY p.end_date ORDER BY p.end_date DESC`, [fundId])).rows;

  const sl = await serviceLevels(pool, fundId);
  const terms = await feeTermsHistory(pool, fundId);
  const carried = (await offsetsCarriedForward(pool, fundId)).filter((x) => x.cents > 0n);
  const mgr = (await pool.query<{ legal_name: string; banking_verified: boolean; bsb: string | null; bank_account_number: string | null }>(
    'SELECT m.legal_name, m.banking_verified, m.bsb, m.bank_account_number FROM fund f JOIN manager m ON m.id = f.manager_id WHERE f.id = $1', [fundId])).rows[0];
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
  const due = await feeRunsDue(pool, fundId, today);
  const owesBack = await managerOwesBack(pool, fundId);
  const mpays = (await pool.query<{ id: string; payment_date: string; status: string; total: string; preparer: string }>(
    `SELECT mp.id, to_char(mp.payment_date, 'YYYY-MM-DD') AS payment_date, mp.status, u.name AS preparer,
            (SELECT coalesce(sum(amount_cents), 0) FROM manager_payment_item WHERE manager_payment_id = mp.id)::text AS total
     FROM manager_payment mp JOIN app_user u ON u.id = mp.prepared_by WHERE mp.fund_id = $1 ORDER BY mp.prepared_at DESC`, [fundId])).rows;
  const runs = (await pool.query<{ id: string; quarter_start: string; status: string; gross: string | null; offsets: string | null; owed: string | null; preparer: string }>(
    `SELECT r.id, to_char(r.quarter_start, 'YYYY-MM-DD') AS quarter_start, r.status, u.name AS preparer,
            r.proposal->'totals'->>'grossFeeCents' AS gross, r.proposal->'totals'->>'offsetAppliedCents' AS offsets, r.proposal->'totals'->>'owedCents' AS owed
     FROM fee_run r JOIN app_user u ON u.id = r.prepared_by WHERE r.fund_id = $1 ORDER BY r.quarter_start DESC, r.prepared_at DESC`, [fundId])).rows;
  const codeOf = new Map(vehicles.map((v) => [v.id, v.code]));
  const offsets = (await pool.query<{ id: string; received_date: string; code: string; company: string; fee_type: string; amount: string; offset_bp: number; offset_cents: string; status: string }>(
    `SELECT o.id, to_char(o.received_date, 'YYYY-MM-DD') AS received_date, v.code, o.company, o.fee_type, o.amount_cents::text AS amount,
            o.offset_bp, o.offset_cents::text, o.status
     FROM offsettable_fee o JOIN vehicle v ON v.id = o.vehicle_id WHERE o.fund_id = $1 ORDER BY o.received_date DESC, o.prepared_at DESC`, [fundId])).rows;
  let totals = { commit: 0n, contributed: 0n, undrawn: 0n };
  const commitmentRows = commitments.map((cm) => {
    const b = bal.get(cm.id);
    if (b && cm.status === 'active') totals = { commit: totals.commit + b.commitmentCents, contributed: totals.contributed + b.contributedCents, undrawn: totals.undrawn + b.undrawnCents };
    return html`<tr><td>${cm.legal_name}</td><td>${au(cm.close_date)}</td><td>${badge(cm.status)}</td>
      <td class="num">${b ? aud(b.commitmentCents) : ''}</td><td class="num">${b ? aud(b.contributedCents) : ''}</td><td class="num">${b ? aud(b.undrawnCents) : ''}</td></tr>`;
  });
  if (commitments.length) commitmentRows.push(html`<tr class="total"><td>Total (active)</td><td></td><td></td><td class="num">${aud(totals.commit)}</td><td class="num">${aud(totals.contributed)}</td><td class="num">${aud(totals.undrawn)}</td></tr>`);

  return c.html(layout(c.get('user'), fund.name, html`
    <p class="muted">Client: ${fund.client}</p>
    <h2>Vehicles</h2>
    ${table(['Vehicle', 'Name', 'Current period', 'Status', 'Bank account'], vehicles.map((v) => html`<tr><td><a href="/vehicles/${v.id}">${v.code}</a></td><td>${v.name}</td>
      <td>${v.period ?? html`<span class="muted">none open</span>`}</td><td>${v.status ? badge(v.status) : ''}</td><td>${v.bank ? `ending ${v.bank.slice(-3)}` : html`<span class="muted">none</span>`}</td></tr>`))}
    <h2>Commitments</h2>
    <p><a href="/registry/new/commitment?fund=${fundId}">New commitment</a> (through the registry)</p>
    ${table(['Investor entity', 'Close date', 'Status', 'Commitment', 'Contributed', 'Undrawn'], commitmentRows)}
    <h2>Management fee terms</h2>
    <p><a href="/registry/new/fee-terms?fund=${fundId}">${terms.length ? 'Change fee terms from a later quarter' : 'Set fee terms'}</a> (through the registry)</p>
    ${table(['From', 'Rate during investment period', 'Rate after', 'Investment period ends', 'Default fee vehicle', 'RITC', 'Offsets'], terms.map((t, i) => html`<tr>
      <td>${au(t.effectiveFrom)}${i === 0 ? html` ${badge('active')}` : ''}</td><td>${ppmText(t.rateInvestmentPeriodPpm)}</td><td>${ppmText(t.ratePostPeriodPpm)}</td>
      <td>${au(t.investmentPeriodEnd)}</td><td>${codeOf.get(t.defaultFeeVehicleId) ?? ''}</td><td>${bpText(t.ritcBp)}</td>
      <td class="muted">${FEE_TYPES.map((x) => `${x} ${bpText(t.offsetBp[x])}`).join(', ')}</td></tr>`), 'No fee terms yet. Fees cannot be calculated until they are set.')}
    <h2>Management fee runs</h2>
    ${terms.length ? html`<form method="post" action="/funds/${fundId}/fee-runs" class="inline card">
      <label>Quarter starting <input type="date" name="quarterStart" required></label><button class="primary">Prepare fee run</button>
      <span class="muted">1 January, April, July or October. A second person reviews and approves it.</span></form>` : ''}
    ${table(['Quarter starting', 'Status', 'Gross fee', 'Offsets applied', 'Owed to manager (incl. GST)', 'Prepared by'], runs.map((r) => html`<tr>
      <td><a href="/fee-runs/${r.id}">${au(r.quarter_start)}</a></td><td>${badge(r.status)}</td><td class="num">${aud(r.gross)}</td>
      <td class="num">${aud(r.offsets)}</td><td class="num">${aud(r.owed)}</td><td>${r.preparer}</td></tr>`), 'No fee runs yet.')}
    <h2>Paying the manager</h2>
    <p>Manager: ${mgr ? html`<strong>${mgr.legal_name}</strong> · BSB ${mgr.bsb ?? '—'} account ${mgr.bank_account_number ?? '—'} · ${mgr.banking_verified ? badge('approved') : badge('pending')}`
      : html`<span class="muted">none yet</span>`} · <a href="/registry/new/fund-manager?fund=${fundId}">${mgr ? 'Change' : 'Assign a manager'}</a> (through the registry)</p>
    ${owesBack.length ? html`<div class="warn">The manager owes the fund back (paid under fee runs that were later reversed):
      ${owesBack.map((o, i) => html`${i ? '; ' : ' '}${o.code}, quarter starting ${au(o.quarterStart)}: <strong>${aud(o.cents)}</strong>`)}</div>` : ''}
    ${due.some((d) => d.dueCents > 0n) ? html`<form method="post" action="/funds/${fundId}/manager-payments" class="stack card">
      <strong>Fee runs with an amount due to the manager</strong>
      <table><thead><tr><th></th><th>Quarter starting</th><th>Vehicle</th><th class="num">Owed</th><th class="num">Already paid for this quarter</th><th class="num">Due</th></tr></thead><tbody>
      ${due.filter((d) => d.dueCents > 0n).map((d) => html`<tr><td><input type="checkbox" name="run:${d.feeRunId}" checked></td><td>${au(d.quarterStart)}</td><td>${d.code}</td>
        <td class="num">${aud(d.owedCents)}</td><td class="num">${aud(d.alreadyPaidCents)}</td><td class="num">${aud(d.dueCents)}</td></tr>`)}</tbody></table>
      <label>Payment date</label><input type="date" name="paymentDate" required value="${today}">
      <p><button class="primary">Request payment</button> <span class="muted">Each vehicle pays from its own cash. A second person reviews and approves.</span></p></form>`
      : html`<p class="muted">Nothing is due to the manager.</p>`}
    ${table(['Payment date', 'Status', 'Amount', 'Requested by'], mpays.map((m) => html`<tr><td><a href="/manager-payments/${m.id}">${au(m.payment_date)}</a></td>
      <td>${badge(m.status)}</td><td class="num">${aud(m.total)}</td><td>${m.preparer}</td></tr>`), 'No payments to the manager yet.')}
    <h2>Fees received by the manager (fee offsets)</h2>
    ${carried.length ? html`<p>Offsets carried forward to the next fee: ${carried.map((x, i) => html`${i ? ', ' : ''}<strong>${x.code} ${aud(x.cents)}</strong>`)}</p>` : ''}
    <p><a href="/funds/${fundId}/offsets/new">Record a fee received by the manager</a></p>
    ${table(['Received', 'Vehicle', 'Company', 'Type', 'Amount received', 'Offset %', 'Offset', 'Status'], offsets.map((o) => html`<tr><td>${au(o.received_date)}</td><td>${o.code}</td>
      <td><a href="/offsets/${o.id}">${o.company}</a></td><td>${o.fee_type}</td><td class="num">${aud(o.amount)}</td><td>${bpText(o.offset_bp)}</td>
      <td class="num">${aud(o.offset_cents)}</td><td>${badge(o.status)}</td></tr>`), 'None recorded.')}
    <h2>Capital calls and distributions</h2>
    <p><a href="/funds/${fundId}/events/new?type=capital_call">New capital call</a> · <a href="/funds/${fundId}/events/new?type=distribution">New distribution</a></p>
    ${table(['Date', 'Type', 'Description', 'Status', 'Total'], events.map((e) => html`<tr><td>${au(e.event_date)}</td><td>${label(e.event_type)}</td>
      <td><a href="/events/${e.id}">${e.description || '(no description)'}</a></td><td>${badge(e.status)}</td><td class="num">${aud(e.total)}</td></tr>`))}
    <h2>Capital statements</h2>
    ${table(['Period end', 'Vehicles locked', 'Statements', ''], periodEnds.map((p) => html`<tr><td>${au(p.end_date)}</td><td>${p.locked} of ${p.vehicles}</td>
      <td>${p.issued ? html`<a href="/funds/${fundId}/documents?type=capital_statement&period=${p.end_date}">${p.issued} issued</a>` : html`<span class="muted">not issued</span>`}</td>
      <td>${!p.issued && p.locked === p.vehicles ? postButton(`/funds/${fundId}/statements?period=${p.end_date}`, 'Issue capital statements', { tone: 'primary', confirm: 'Issue statements? Issued documents cannot be changed.' })
        : p.issued ? '' : html`<span class="muted">Close and lock every vehicle first</span>`}</td></tr>`))}
    <p><a href="/funds/${fundId}/documents">All issued documents</a></p>
    <h2>Service levels (measured by the system)</h2>
    ${table(['Call / distribution', 'Approved', 'Notices issued', 'Approval to notices'], sl.events.map((e) => html`<tr><td><a href="/events/${e.eventId}">${e.description || label(e.eventType)}</a></td>
      <td>${auTime(e.approvedAt)}</td><td>${auTime(e.noticesIssuedAt) || html`<span class="muted">not yet</span>`}</td><td>${formatDuration(e.approvalToNoticesSeconds)}</td></tr>`), 'No posted calls or distributions yet.')}
    ${table(['Period end', 'Statements due', 'Deadline', 'Every vehicle locked', 'Statements issued', 'Period end to locked', 'Period end to statements'], sl.periods.map((p) => html`<tr><td>${au(p.periodEnd)}</td>
      <td>${au(p.statementsDueDate)}</td><td>${badge(p.deadlineStatus)}</td>
      <td>${auTime(p.allLockedAt) || html`<span class="muted">not yet</span>`}</td><td>${auTime(p.statementsIssuedAt) || html`<span class="muted">not yet</span>`}</td>
      <td>${formatDuration(p.periodEndToLockedSeconds)}</td><td>${formatDuration(p.periodEndToStatementsSeconds)}</td></tr>`))}
    <p class="muted">Target: capital statements issued within 30 calendar days of the quarter-end date.</p>
    <p>Restatements (closed periods reopened): <strong>${sl.restatements}</strong> <span class="muted">· target 0</span></p>`));
});

fundRoutes.post('/funds/:id/statements', async (c) => {
  const { pool, store } = c.get('deps');
  await issueCapitalStatements(pool, { actor: c.get('user').id, fundId: c.req.param('id'), periodEnd: str(c.req.query('period')), store });
  return c.redirect(`/funds/${c.req.param('id')}`);
});

// --- Fee offsets: fees received by the manager from portfolio companies ----------------------------------
fundRoutes.get('/funds/:id/offsets/new', async (c) => {
  const { pool } = c.get('deps');
  const fundId = c.req.param('id');
  const vehicles = (await pool.query<{ id: string; code: string; name: string }>('SELECT id, code, name FROM vehicle WHERE fund_id = $1 ORDER BY code', [fundId])).rows;
  return c.html(layout(c.get('user'), 'Record a fee received by the manager', html`
    <form method="post" action="/funds/${fundId}/offsets" class="stack card">
      <label>Date the manager received it</label><input type="date" name="receivedDate" required>
      <label>Portfolio company</label><input name="company" required size="40">
      <label>Vehicle holding the investment (record one entry per vehicle if it is held in more than one)</label>
      <select name="vehicleId">${vehicles.map((v) => html`<option value="${v.id}">${v.code} — ${v.name}</option>`)}</select>
      <label>Fee type</label><select name="feeType">${FEE_TYPES.map((x) => html`<option>${x}</option>`)}</select>
      <label>Amount received (AUD, excluding GST)</label><input class="num" name="amount" required>
      <label>Note (optional)</label><input name="note" size="60">
      <p class="muted">The offset is worked out from the fund's percentage for this fee type, in force on the date received. It reduces that vehicle's next management fee, before GST. A second person approves it.</p>
      <p><button class="primary">Submit for approval</button> <a href="/funds/${fundId}">Cancel</a></p>
    </form>`));
});

fundRoutes.post('/funds/:id/offsets', async (c) => {
  const b = await c.req.parseBody();
  const id = await recordOffsettableFee(c.get('deps').pool, {
    actor: c.get('user').id, fundId: c.req.param('id'), vehicleId: str(b.vehicleId), receivedDate: str(b.receivedDate),
    company: str(b.company), feeType: str(b.feeType) as FeeType, amountCents: dollarsField(b.amount, 'Amount received'),
    ...(str(b.note) ? { note: str(b.note) } : {}),
  });
  return c.redirect(`/offsets/${id}`);
});

fundRoutes.get('/offsets/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const o = (await pool.query<{
    id: string; fund_id: string; fund: string; code: string; received_date: string; company: string; fee_type: string; amount: string;
    offset_bp: number; offset_cents: string; note: string | null; status: string; prepared_by: string; preparer: string; prepared_at: Date;
    decider: string | null; decided_at: Date | null; rejection_reason: string | null;
  }>(`SELECT o.id, o.fund_id, f.name AS fund, v.code, to_char(o.received_date, 'YYYY-MM-DD') AS received_date, o.company, o.fee_type,
             o.amount_cents::text AS amount, o.offset_bp, o.offset_cents::text, o.note, o.status, o.prepared_by, p.name AS preparer, o.prepared_at,
             d.name AS decider, o.decided_at, o.rejection_reason
      FROM offsettable_fee o JOIN fund f ON f.id = o.fund_id JOIN vehicle v ON v.id = o.vehicle_id JOIN app_user p ON p.id = o.prepared_by
      LEFT JOIN app_user d ON d.id = o.decided_by WHERE o.id = $1`, [c.req.param('id')])).rows[0];
  if (!o) return c.notFound();
  const row = (k: string, v: unknown) => html`<tr><th style="width:240px">${k}</th><td>${v as string}</td></tr>`;
  return c.html(layout(me, `Fee received by the manager: ${o.company}`, html`
    <p><a href="/funds/${o.fund_id}">${o.fund}</a> · ${badge(o.status)} · Recorded by ${o.preparer} ${auTime(o.prepared_at)}${o.decider ? ` · Decided by ${o.decider} ${auTime(o.decided_at)}` : ''}</p>
    ${o.rejection_reason ? html`<div class="warn">Rejected: ${o.rejection_reason}</div>` : ''}
    <div class="card"><table>
      ${row('Portfolio company', o.company)}${row('Vehicle holding the investment', o.code)}${row('Received by the manager on', au(o.received_date))}
      ${row('Fee type', o.fee_type)}${row('Amount received', aud(o.amount))}${row('Offset percentage (fund terms on that date)', bpText(o.offset_bp))}
      ${row('Offset against the next management fee', html`<strong>${aud(o.offset_cents)}</strong>`)}${o.note ? row('Note', o.note) : ''}
    </table></div>
    <p class="muted">Once approved, the offset reduces ${o.code}'s next management fee before GST. Any amount larger than that fee carries forward on ${o.code}.</p>
    ${o.status === 'requested' ? (o.prepared_by === me.id ? html`<p class="muted">You recorded this. Someone else must review and approve it.</p>`
      : html`<div class="actions">${postButton(`/offsets/${o.id}/approve`, 'Approve', { tone: 'primary' })}${rejectForm(`/offsets/${o.id}/reject`)}</div>`) : ''}`));
});

fundRoutes.post('/offsets/:id/approve', async (c) => {
  await approveOffsettableFee(c.get('deps').pool, { actor: c.get('user').id, feeId: c.req.param('id') });
  return c.redirect(`/offsets/${c.req.param('id')}`);
});
fundRoutes.post('/offsets/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectOffsettableFee(c.get('deps').pool, { actor: c.get('user').id, feeId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/offsets/${c.req.param('id')}`);
});

// --- Management fee runs ------------------------------------------------------------------------------
fundRoutes.post('/funds/:id/fee-runs', async (c) => {
  const b = await c.req.parseBody();
  const id = await prepareFeeRun(c.get('deps').pool, { actor: c.get('user').id, fundId: c.req.param('id'), quarterStart: str(b.quarterStart) });
  return c.redirect(`/fee-runs/${id}`);
});

fundRoutes.get('/fee-runs/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const r = (await pool.query<{
    id: string; fund_id: string; fund: string; quarter_start: string; status: string; proposal: FeeProposal; prepared_by: string; preparer: string;
    prepared_at: Date; decider: string | null; decided_at: Date | null; rejection_reason: string | null;
  }>(`SELECT r.id, r.fund_id, f.name AS fund, to_char(r.quarter_start, 'YYYY-MM-DD') AS quarter_start, r.status, r.proposal, r.prepared_by,
             p.name AS preparer, r.prepared_at, d.name AS decider, r.decided_at, r.rejection_reason
      FROM fee_run r JOIN fund f ON f.id = r.fund_id JOIN app_user p ON p.id = r.prepared_by LEFT JOIN app_user d ON d.id = r.decided_by WHERE r.id = $1`,
    [c.req.param('id')])).rows[0];
  if (!r) return c.notFound();
  const p = r.proposal;
  const inp = p.inputs;
  const journals = (await pool.query<{ id: string; code: string }>(
    "SELECT j.id, v.code FROM journal j JOIN vehicle v ON v.id = j.vehicle_id WHERE j.source_type = 'management_fee' AND j.source_id = $1 ORDER BY v.code", [r.id])).rows;
  const reversals = (await pool.query<{ id: string; status: string; reason: string }>(
    'SELECT id, status, reason FROM fee_run_reversal WHERE fee_run_id = $1 ORDER BY prepared_at', [r.id])).rows;
  const fee = (x: unknown) => aud(x as string);
  const rows: Array<[string, (v: FeeProposal['vehicles'][number]) => unknown, boolean?]> = [
    ['Investment capital (basis for the split)', (v) => fee(v.investmentCapitalCents)],
    ['Invested capital (cost of investments held)', (v) => fee(v.investedCapitalCents)],
    ['Fee on commitments', (v) => html`${fee(v.commitmentFeeCents)}${v.roundingAdjusted ? html` ${badge('rounding')}` : ''}`],
    ['Fee on invested capital', (v) => fee(v.investedCapitalFeeCents)],
    ['Gross fee', (v) => fee(v.grossFeeCents), true],
    ['Offsets available', (v) => fee(v.offsetsAvailableCents)],
    ['Offsets applied', (v) => fee(v.offsetAppliedCents)],
    ['Offsets carried forward', (v) => fee(v.carryForwardCents)],
    ['Net fee', (v) => fee(v.netFeeCents), true],
    ['GST (10%)', (v) => fee(v.gstCents)],
    [`Reduced input tax credit (${bpText(inp.ritcBp)} of GST)`, (v) => fee(v.ritcCents)],
    ['GST not recoverable', (v) => fee(v.nonRecoverableGstCents)],
    ['Owed to the manager (net fee + GST)', (v) => fee(v.owedCents), true],
  ];
  const t = p.totals as unknown as Record<string, string>;
  const totalFor: Record<string, string | undefined> = { 'Gross fee': t.grossFeeCents, 'Offsets applied': t.offsetAppliedCents, 'Net fee': t.netFeeCents,
    'GST (10%)': t.gstCents, 'GST not recoverable': t.nonRecoverableGstCents, 'Owed to the manager (net fee + GST)': t.owedCents };
  totalFor[`Reduced input tax credit (${bpText(inp.ritcBp)} of GST)`] = t.ritcCents;
  return c.html(layout(me, `Management fee run — quarter starting ${au(r.quarter_start)}`, html`
    <p><a href="/funds/${r.fund_id}">${r.fund}</a> · ${badge(r.status)} · Prepared by ${r.preparer} ${auTime(r.prepared_at)}${r.decider ? ` · Decided by ${r.decider} ${auTime(r.decided_at)}` : ''}</p>
    ${r.rejection_reason ? html`<div class="warn">Rejected: ${r.rejection_reason}</div>` : ''}
    <div class="card"><table>
      <tr><th style="width:280px">Quarter</th><td>${au(inp.quarterStart)} to ${au(inp.quarterEnd)}, charged in advance on ${au(inp.chargeDate)}</td></tr>
      <tr><th>Rates</th><td>${ppmText(inp.rateInvestmentPeriodPpm)} a year during the investment period (ends ${au(inp.investmentPeriodEnd)}), ${ppmText(inp.ratePostPeriodPpm)} after</td></tr>
      <tr><th>Commitments on the charge date</th><td>${fee(inp.totalCommitmentsCents)}</td></tr>
      ${p.segments.map((sg) => html`<tr><th>${sg.basis === 'commitment' ? 'On commitments' : 'On invested capital'}</th>
        <td>${au(sg.from)} to ${au(sg.to)} (${sg.days} days): ${ppmText(sg.ratePpm)} × ${sg.fraction === 'quarter' ? '¼ (a full quarter)' : `${sg.days}/365`}</td></tr>`)}
      ${p.segments.some((sg) => sg.basis === 'commitment') ? html`<tr><th>Fee on commitments (fund)</th><td>${fee(p.commitmentFeeTotalCents)}${p.usedDefaultVehicle
        ? ' — nothing invested yet, so all to the default fee vehicle' : ' — split across vehicles by investment capital'}</td></tr>` : ''}
    </table></div>
    <table><thead><tr><th></th>${p.vehicles.map((v) => html`<th class="num">${v.code}</th>`)}<th class="num">Total</th></tr></thead><tbody>
      ${rows.map(([label, get, bold]) => html`<tr class="${bold ? 'total' : ''}"><td>${label}</td>${p.vehicles.map((v) => html`<td class="num">${get(v)}</td>`)}
        <td class="num">${totalFor[label] !== undefined ? aud(totalFor[label]) : ''}</td></tr>`)}
    </tbody></table>
    <p class="muted">Each vehicle books Dr Management fees (gross), Cr Management fee offsets, Dr GST not recoverable, Dr GST receivable (the credit),
      Cr Management fee payable. Nothing is called from investors; the manager is paid from vehicle cash.</p>
    ${journals.length ? html`<p>Journals: ${journals.map((j, i) => html`${i ? ' · ' : ''}<a href="/journals/${j.id}">${j.code}</a>`)}</p>` : ''}
    ${reversals.map((x) => html`<p>Reversal ${badge(x.status)}: <a href="/fee-run-reversals/${x.id}">${x.reason}</a></p>`)}
    ${r.status === 'approved' && !reversals.some((x) => x.status === 'requested') ? html`<form method="post" action="/fee-runs/${r.id}/reverse" class="inline card">
      <input name="reason" placeholder="Reason for reversing this fee run" required size="50"><button>Request reversal</button>
      <span class="muted">Only the latest fee run can be reversed. A second person approves.</span></form>` : ''}
    ${r.status === 'prepared' ? (r.prepared_by === me.id ? html`<p class="muted">You prepared this. Someone else must review and approve it.</p>` : html`
      <p class="muted">On approval the fees are recalculated from the books; if anything has changed since this was prepared, approval is refused.</p>
      <div class="actions">${postButton(`/fee-runs/${r.id}/approve`, 'Approve and post', { tone: 'primary' })}${rejectForm(`/fee-runs/${r.id}/reject`)}</div>`) : ''}`));
});

fundRoutes.post('/fee-runs/:id/approve', async (c) => {
  await approveFeeRun(c.get('deps').pool, { actor: c.get('user').id, runId: c.req.param('id') });
  return c.redirect(`/fee-runs/${c.req.param('id')}`);
});
fundRoutes.post('/fee-runs/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectFeeRun(c.get('deps').pool, { actor: c.get('user').id, runId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/fee-runs/${c.req.param('id')}`);
});

// --- Manager payments and fee run reversals --------------------------------------------------------------
fundRoutes.post('/funds/:id/manager-payments', async (c) => {
  const b = await c.req.parseBody();
  const feeRunIds = Object.keys(b).filter((k) => k.startsWith('run:')).map((k) => k.slice(4));
  if (!feeRunIds.length) throw new UserError('Tick at least one fee run to pay.');
  const id = await requestManagerPayment(c.get('deps').pool, { actor: c.get('user').id, fundId: c.req.param('id'), feeRunIds: [...new Set(feeRunIds)], paymentDate: str(b.paymentDate) });
  return c.redirect(`/manager-payments/${id}`);
});

fundRoutes.get('/manager-payments/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const id = c.req.param('id');
  const mp = (await pool.query<{ fund_id: string; fund: string; status: string; prepared_by: string; preparer: string; prepared_at: Date; decider: string | null;
    decided_at: Date | null; rejection_reason: string | null; paid_bank_account_name: string | null; paid_bsb: string | null; paid_bank_account_number: string | null }>(
    `SELECT mp.fund_id, f.name AS fund, mp.status, mp.prepared_by, p.name AS preparer, mp.prepared_at, d.name AS decider, mp.decided_at, mp.rejection_reason,
            mp.paid_bank_account_name, mp.paid_bsb, mp.paid_bank_account_number
     FROM manager_payment mp JOIN fund f ON f.id = mp.fund_id JOIN app_user p ON p.id = mp.prepared_by LEFT JOIN app_user d ON d.id = mp.decided_by WHERE mp.id = $1`, [id])).rows[0];
  if (!mp) return c.notFound();
  const r = await managerPaymentReview(pool, id);
  const bankLine = mp.status === 'paid'
    ? html`<strong>Paid to</strong> ${mp.paid_bank_account_name} · BSB ${mp.paid_bsb} · account ${mp.paid_bank_account_number} (as approved)`
    : html`<strong>To</strong> ${r.manager.name}: ${r.manager.accountName ?? '—'} · BSB ${r.manager.bsb ?? '—'} · account ${r.manager.accountNumber ?? '—'} · ${r.manager.verified ? badge('approved') : badge('failed')}`;
  return c.html(layout(me, `Management fee payment — ${r.manager.name}`, html`
    <p><a href="/funds/${mp.fund_id}">${mp.fund}</a> · ${badge(mp.status)} · Pay on ${au(r.paymentDate)} · Requested by ${mp.preparer} ${auTime(mp.prepared_at)}${mp.decider ? ` · Decided by ${mp.decider} ${auTime(mp.decided_at)}` : ''}</p>
    ${mp.rejection_reason ? html`<div class="warn">Rejected: ${mp.rejection_reason}</div>` : ''}
    <div class="card">${bankLine}</div>
    ${table(['Quarter starting', 'Vehicle', 'Amount'], [...r.items.map((i) => html`<tr><td><a href="/fee-runs/${i.feeRunId}">${au(i.quarterStart)}</a></td><td>${i.code}</td><td class="num">${aud(i.amountCents)}</td></tr>`),
      html`<tr class="total"><td>Total</td><td></td><td class="num">${aud(r.totalCents)}</td></tr>`])}
    ${mp.status === 'requested' ? html`
      <h2>Cash in each vehicle on ${au(r.paymentDate)}</h2>
      ${table(['Vehicle', 'Cash at bank', 'This payment', ''], r.vehicles.map((v) => html`<tr><td>${v.code}</td><td class="num">${aud(v.cashAtBankCents)}</td><td class="num">${aud(v.amountCents)}</td>
        <td>${v.cashShort ? html`<span class="badge amber">more than the cash at bank</span>` : ''}</td></tr>`))}
      ${r.vehicles.some((v) => v.cashShort) ? html`<div class="warn">A vehicle does not have enough cash at bank for this payment. Approval is allowed (for example if a subscription facility is drawn), but check before approving.</div>` : ''}
      ${!r.manager.verified ? html`<div class="err">The manager's bank details are not verified. Approval will be refused.</div>` : ''}
      ${mp.prepared_by === me.id ? html`<p class="muted">You requested this payment. Someone else must review and approve it.</p>` : html`
        <p class="muted">Approving pays exactly these amounts to exactly this account: Dr Management fee payable, Cr Cash at bank, per vehicle. If anything above changes before you approve, approval is refused.</p>
        <div class="actions"><form method="post" action="/manager-payments/${id}/approve" class="inline" onsubmit="return confirm('Approve and record this payment?')">
          <input type="hidden" name="reviewed" value="${r.fingerprint}"><button class="primary">Approve payment</button></form>${rejectForm(`/manager-payments/${id}/reject`)}</div>`}` : ''}`));
});

fundRoutes.post('/manager-payments/:id/approve', async (c) => {
  const b = await c.req.parseBody();
  await approveManagerPayment(c.get('deps').pool, { actor: c.get('user').id, paymentId: c.req.param('id'), reviewedFingerprint: str(b.reviewed) });
  return c.redirect(`/manager-payments/${c.req.param('id')}`);
});
fundRoutes.post('/manager-payments/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectManagerPayment(c.get('deps').pool, { actor: c.get('user').id, paymentId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/manager-payments/${c.req.param('id')}`);
});

fundRoutes.post('/fee-runs/:id/reverse', async (c) => {
  const b = await c.req.parseBody();
  const id = await requestFeeRunReversal(c.get('deps').pool, { actor: c.get('user').id, runId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/fee-run-reversals/${id}`);
});

fundRoutes.get('/fee-run-reversals/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const rv = (await pool.query<{ id: string; fee_run_id: string; reason: string; status: string; prepared_by: string; preparer: string; prepared_at: Date;
    decider: string | null; decided_at: Date | null; rejection_reason: string | null; fund_id: string; fund: string; quarter_start: string; proposal: FeeProposal }>(
    `SELECT rv.id, rv.fee_run_id, rv.reason, rv.status, rv.prepared_by, p.name AS preparer, rv.prepared_at, d.name AS decider, rv.decided_at, rv.rejection_reason,
            r.fund_id, f.name AS fund, to_char(r.quarter_start, 'YYYY-MM-DD') AS quarter_start, r.proposal
     FROM fee_run_reversal rv JOIN fee_run r ON r.id = rv.fee_run_id JOIN fund f ON f.id = r.fund_id JOIN app_user p ON p.id = rv.prepared_by
     LEFT JOIN app_user d ON d.id = rv.decided_by WHERE rv.id = $1`, [c.req.param('id')])).rows[0];
  if (!rv) return c.notFound();
  const paid = (await pool.query<{ code: string; amount: string }>(
    `SELECT v.code, sum(i.amount_cents)::text AS amount FROM manager_payment_item i JOIN manager_payment mp ON mp.id = i.manager_payment_id JOIN vehicle v ON v.id = i.vehicle_id
     WHERE i.fee_run_id = $1 AND mp.status = 'paid' GROUP BY v.code ORDER BY v.code`, [rv.fee_run_id])).rows;
  return c.html(layout(me, `Reverse the fee run for the quarter starting ${au(rv.quarter_start)}`, html`
    <p><a href="/funds/${rv.fund_id}">${rv.fund}</a> · <a href="/fee-runs/${rv.fee_run_id}">The fee run</a> · ${badge(rv.status)} · Requested by ${rv.preparer} ${auTime(rv.prepared_at)}${rv.decider ? ` · Decided by ${rv.decider} ${auTime(rv.decided_at)}` : ''}</p>
    ${rv.rejection_reason ? html`<div class="warn">Rejected: ${rv.rejection_reason}</div>` : ''}
    <div class="card"><table><tr><th style="width:220px">Reason</th><td>${rv.reason}</td></tr></table></div>
    ${table(['Vehicle', 'Gross fee', 'Offsets applied', 'Owed to manager'], rv.proposal.vehicles.filter((v) => BigInt(v.grossFeeCents) > 0n).map((v) => html`<tr><td>${v.code}</td>
      <td class="num">${aud(v.grossFeeCents)}</td><td class="num">${aud(v.offsetAppliedCents)}</td><td class="num">${aud(v.owedCents)}</td></tr>`))}
    <p class="muted">Approving posts the exact mirror of this run's journals and marks it reversed: the quarter can then be run again, and the offsets it applied become available again.</p>
    ${paid.length ? html`<div class="warn">The manager has already been paid for this run (${paid.map((p, i) => html`${i ? ', ' : ''}${p.code} ${aud(p.amount)}`)}). After reversal the manager owes that back; it is netted against the re-run's fee.</div>` : ''}
    ${rv.status === 'requested' ? (rv.prepared_by === me.id ? html`<p class="muted">You requested this. Someone else must review and approve it.</p>`
      : html`<div class="actions">${postButton(`/fee-run-reversals/${rv.id}/approve`, 'Approve reversal', { tone: 'primary', confirm: 'Reverse this fee run?' })}${rejectForm(`/fee-run-reversals/${rv.id}/reject`)}</div>`) : ''}`));
});

fundRoutes.post('/fee-run-reversals/:id/approve', async (c) => {
  await approveFeeRunReversal(c.get('deps').pool, { actor: c.get('user').id, reversalId: c.req.param('id') });
  return c.redirect(`/fee-run-reversals/${c.req.param('id')}`);
});
fundRoutes.post('/fee-run-reversals/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectFeeRunReversal(c.get('deps').pool, { actor: c.get('user').id, reversalId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/fee-run-reversals/${c.req.param('id')}`);
});

// --- Fund events --------------------------------------------------------------------------------------
fundRoutes.get('/funds/:id/events/new', async (c) => {
  const { pool } = c.get('deps');
  const fundId = c.req.param('id');
  const type = (c.req.query('type') === 'distribution' ? 'distribution' : 'capital_call') as EventType;
  const vehicles = (await pool.query<{ id: string; code: string; name: string }>('SELECT id, code, name FROM vehicle WHERE fund_id = $1 ORDER BY code', [fundId])).rows;
  const purposes: readonly Purpose[] = type === 'capital_call' ? CALL_PURPOSES : DISTRIBUTION_PURPOSES.filter((p) => p !== 'carried_interest');
  const title = type === 'capital_call' ? 'New capital call' : 'New distribution';
  return c.html(layout(c.get('user'), title, html`
    <form method="post" action="/funds/${fundId}/events" class="stack card">
      <input type="hidden" name="type" value="${type}">
      <label>${type === 'capital_call' ? 'Call date' : 'Distribution date'}</label><input type="date" name="eventDate" required>
      ${type === 'capital_call' ? html`<label>Due date</label><input type="date" name="dueDate">` : ''}
      <label>Description</label><input name="description" size="50" placeholder="${type === 'capital_call' ? 'Call 1 — first investments and fees' : 'Distribution 1'}">
      <label>Amounts by vehicle (AUD). The GP decides the split; every active commitment shares in each vehicle pro rata.</label>
      <table><thead><tr><th>Vehicle</th>${purposes.map((p) => html`<th class="num">${label(p)}</th>`)}${type === 'distribution' ? html`<th class="num">of which recallable</th>` : ''}</tr></thead>
      <tbody>${vehicles.map((v) => html`<tr><td>${v.code} — ${v.name}</td>
        ${purposes.map((p) => html`<td class="num"><input class="num" name="${v.id}:${p}"></td>`)}
        ${type === 'distribution' ? html`<td class="num"><input class="num" name="${v.id}:recallable"></td>` : ''}</tr>`)}</tbody></table>
      ${type === 'distribution' ? html`<p class="muted">Recallable is part of the return of capital. Carried interest needs the waterfall (Milestone 2) and is not offered.</p>` : ''}
      <p><button class="primary">Save draft</button> <a href="/funds/${fundId}">Cancel</a></p>
    </form>`));
});

fundRoutes.post('/funds/:id/events', async (c) => {
  const { pool } = c.get('deps');
  const fundId = c.req.param('id');
  const b = await c.req.parseBody();
  const type = (str(b.type) === 'distribution' ? 'distribution' : 'capital_call') as EventType;
  const purposes: readonly Purpose[] = type === 'capital_call' ? CALL_PURPOSES : DISTRIBUTION_PURPOSES;
  const vehicles = (await pool.query<{ id: string; code: string }>('SELECT id, code FROM vehicle WHERE fund_id = $1 ORDER BY code', [fundId])).rows;
  const components: ComponentInput[] = [];
  for (const v of vehicles) {
    const recallable = dollarsField(b[`${v.id}:recallable`], `${v.code} recallable`);
    const amounts = purposes.map((p) => ({ purpose: p, amountCents: dollarsField(b[`${v.id}:${p}`], `${v.code} ${label(p)}`) }))
      .filter((a) => a.amountCents !== 0n)
      .map((a) => (a.purpose === 'return_of_capital' && recallable ? { ...a, recallableCents: recallable } : a));
    if (recallable && !amounts.some((a) => a.purpose === 'return_of_capital')) throw new UserError(`${v.code}: recallable needs a return of capital amount.`);
    if (amounts.length) components.push({ vehicleId: v.id, amounts });
  }
  const eventId = await createDraft(pool, {
    actor: c.get('user').id, fundId, eventType: type, eventDate: str(b.eventDate),
    ...(str(b.dueDate) ? { dueDate: str(b.dueDate) } : {}), ...(str(b.description) ? { description: str(b.description) } : {}), components,
  });
  return c.redirect(`/events/${eventId}`);
});

fundRoutes.get('/events/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const id = c.req.param('id');
  const e = (await pool.query<{
    fund_id: string; fund: string; event_type: EventType; event_date: string; due_date: string | null; description: string | null; status: string;
    prepared_by: string; preparer: string; approver: string | null; approved_at: Date | null;
  }>(`SELECT fe.fund_id, f.name AS fund, fe.event_type, to_char(fe.event_date, 'YYYY-MM-DD') AS event_date, to_char(fe.due_date, 'YYYY-MM-DD') AS due_date,
             fe.description, fe.status, fe.prepared_by, p.name AS preparer, a.name AS approver, fe.approved_at
      FROM fund_event fe JOIN fund f ON f.id = fe.fund_id JOIN app_user p ON p.id = fe.prepared_by LEFT JOIN app_user a ON a.id = fe.approved_by
      WHERE fe.id = $1`, [id])).rows[0];
  if (!e) return c.notFound();
  const isCall = e.event_type === 'capital_call';
  const amounts = (await pool.query<{ code: string; purpose: string; amount: string; recallable: string }>(
    `SELECT v.code, a.purpose, a.amount_cents::text AS amount, a.recallable_cents::text AS recallable
     FROM event_component ec JOIN vehicle v ON v.id = ec.vehicle_id JOIN event_component_amount a ON a.component_id = ec.id
     WHERE ec.fund_event_id = $1 ORDER BY v.code, a.purpose`, [id])).rows;
  const lines = (await pool.query<{
    line_id: string; legal_name: string; code: string; amount: string; rounding: boolean; purposes: Array<{ purpose: string; amount: string; rounding: boolean }> | null; received: string | null; outstanding: string | null;
  }>(`SELECT il.id AS line_id, ie.legal_name, v.code, il.amount_cents::text AS amount, il.is_rounding_adjustment AS rounding,
             (SELECT json_agg(json_build_object('purpose', purpose, 'amount', amount_cents::text, 'rounding', is_rounding_adjustment) ORDER BY purpose)
                FROM investor_line_amount WHERE investor_line_id = il.id) AS purposes,
             r.received_cents::text AS received, r.outstanding_cents::text AS outstanding
      FROM event_component ec JOIN investor_line il ON il.component_id = ec.id JOIN position po ON po.id = il.position_id
      JOIN commitment cm ON cm.id = po.commitment_id JOIN investor_entity ie ON ie.id = cm.investor_entity_id JOIN vehicle v ON v.id = ec.vehicle_id
      LEFT JOIN v_call_line_receipts r ON r.investor_line_id = il.id
      WHERE ec.fund_event_id = $1 ORDER BY v.code, ie.legal_name`, [id])).rows;
  const docs = (await pool.query<{ id: string; legal_name: string; issued_at: Date }>(
    `SELECT d.id, ie.legal_name, d.issued_at FROM document d JOIN commitment cm ON cm.id = d.commitment_id
     JOIN investor_entity ie ON ie.id = cm.investor_entity_id WHERE d.fund_event_id = $1 ORDER BY ie.legal_name`, [id])).rows;
  const payments = isCall ? [] : (await pool.query<{ id: string; payment_date: string; status: string; requested_by: string; requester: string; decider: string | null; rejection_reason: string | null }>(
    `SELECT pb.id, to_char(pb.payment_date, 'YYYY-MM-DD') AS payment_date, pb.status, pb.requested_by, r.name AS requester, d.name AS decider, pb.rejection_reason
     FROM payment_batch pb JOIN app_user r ON r.id = pb.requested_by LEFT JOIN app_user d ON d.id = pb.decided_by
     WHERE pb.fund_event_id = $1 ORDER BY pb.requested_at`, [id])).rows;
  const receiptBatches = isCall ? (await pool.query<{ id: string; status: string; total: string; preparer: string; prepared_at: Date }>(
    `SELECT b.id, b.status, sum(r.amount_cents)::text AS total, u.name AS preparer, b.prepared_at
     FROM receipt_batch b JOIN call_receipt r ON r.batch_id = b.id JOIN investor_line il ON il.id = r.investor_line_id
     JOIN event_component ec ON ec.id = il.component_id JOIN app_user u ON u.id = b.prepared_by
     WHERE ec.fund_event_id = $1 GROUP BY b.id, u.name ORDER BY b.prepared_at`, [id])).rows : [];

  const iPrepared = e.prepared_by === me.id;
  const actions = {
    draft: html`${postButton(`/events/${id}/submit`, 'Submit for approval', { tone: 'primary' })}
      ${postButton(`/events/${id}/cancel`, 'Cancel', { tone: 'danger', confirm: 'Cancel this event?' })}`,
    pending_approval: iPrepared ? html`<span class="muted">Waiting for another person to approve.</span>`
      : html`${postButton(`/events/${id}/approve`, 'Approve', { tone: 'primary' })}${postButton(`/events/${id}/send-back`, 'Send back to draft')}`,
    approved: html`${postButton(`/events/${id}/post`, isCall ? 'Post the call (generate investor lines and journals)' : 'Post the distribution (generate investor lines and journals)', { tone: 'primary' })}
      ${postButton(`/events/${id}/cancel`, 'Cancel', { tone: 'danger', confirm: 'Cancel this event?' })}`,
    posted: docs.length ? html`<span class="muted">Posted. Notices issued.</span>`
      : postButton(`/events/${id}/notices`, isCall ? 'Issue call notices' : 'Issue distribution notices', { tone: 'primary', confirm: 'Issue notices? Issued documents cannot be changed.' }),
    cancelled: html`<span class="muted">Cancelled.</span>`,
  }[e.status as 'draft'];

  const outstanding = lines.filter((l) => l.outstanding && BigInt(l.outstanding) > 0n);
  const totalLines = lines.reduce((s, l) => s + BigInt(l.amount), 0n);
  return c.html(layout(me, `${isCall ? 'Capital call' : 'Distribution'}: ${e.description || au(e.event_date)}`, html`
    <p><a href="/funds/${e.fund_id}">${e.fund}</a> · ${badge(e.status)} · Date ${au(e.event_date)}${e.due_date ? ` · Due ${au(e.due_date)}` : ''}
      · Prepared by ${e.preparer}${e.approver ? ` · Approved by ${e.approver} ${auTime(e.approved_at)}` : ''}</p>
    <div class="actions">${actions}</div>
    <h2>Amounts by vehicle</h2>
    ${table(['Vehicle', 'Purpose', 'Amount', ...(isCall ? [] : ['Of which recallable'])], amounts.map((a) => html`<tr><td>${a.code}</td><td>${label(a.purpose)}</td>
      <td class="num">${aud(a.amount)}</td>${isCall ? '' : html`<td class="num">${BigInt(a.recallable) ? aud(a.recallable) : ''}</td>`}</tr>`))}
    <h2>Investor lines</h2>
    ${lines.length ? table(['Vehicle', 'Investor', 'By purpose', 'Amount', ...(isCall ? ['Received', 'Outstanding'] : [])], [
      ...lines.map((l) => html`<tr><td>${l.code}</td><td>${l.legal_name}${l.rounding ? html` ${badge('rounding')}` : ''}</td>
        <td class="muted">${(l.purposes ?? []).map((p, i) => html`${i ? '; ' : ''}${label(p.purpose)} ${aud(p.amount)}${p.rounding ? ' (rounding)' : ''}`)}</td><td class="num">${aud(l.amount)}</td>
        ${isCall ? html`<td class="num">${aud(l.received)}</td><td class="num">${aud(l.outstanding)}</td>` : ''}</tr>`),
      html`<tr class="total"><td>Total</td><td></td><td></td><td class="num">${aud(totalLines)}</td>${isCall ? html`<td></td><td></td>` : ''}</tr>`])
      : html`<p class="muted">Investor lines are generated when the event is posted.</p>`}
    ${isCall && e.status === 'posted' ? html`
      <h2>Receipts</h2>
      ${table(['Batch', 'Status', 'Total', 'Prepared by', 'When'], receiptBatches.map((r) => html`<tr><td><a href="/receipts/${r.id}">View</a></td><td>${badge(r.status)}</td>
        <td class="num">${aud(r.total)}</td><td>${r.preparer}</td><td>${auTime(r.prepared_at)}</td></tr>`), 'No receipts recorded yet.')}
      ${outstanding.length ? html`<form method="post" action="/events/${id}/receipts" class="stack card">
        <strong>Record money received</strong> <span class="muted">(pre-filled with what is outstanding; clear a row to skip it)</span>
        <label>Date received</label><input type="date" name="receivedDate" required>
        <table><thead><tr><th>Vehicle</th><th>Investor</th><th class="num">Outstanding</th><th class="num">Received</th></tr></thead><tbody>
        ${outstanding.map((l) => html`<tr><td>${l.code}</td><td>${l.legal_name}</td><td class="num">${aud(l.outstanding)}</td>
          <td class="num"><input class="num" name="line:${l.line_id}" value="${aud(l.outstanding).replace('$', '')}"></td></tr>`)}</tbody></table>
        <p><button class="primary">Submit receipts for approval</button></p></form>` : ''}` : ''}
    ${!isCall && e.status === 'posted' ? html`
      <h2>Payment</h2>
      ${table(['Pay on', 'Status', 'Requested by', 'Decided by', ''], payments.map((p) => html`<tr><td>${au(p.payment_date)}</td><td>${badge(p.status)}${p.rejection_reason ? html`<br><span class="muted">${p.rejection_reason}</span>` : ''}</td>
        <td>${p.requester}</td><td>${p.decider ?? ''}</td>
        <td><a href="/payments/${p.id}">${p.status === 'requested' && p.requested_by !== me.id ? 'Review and approve' : 'View payees'}</a></td></tr>`), 'No payment requested yet.')}
      ${payments.some((p) => p.status !== 'rejected') ? '' : html`<form method="post" action="/events/${id}/payment" class="inline card">
        <label>Payment date <input type="date" name="paymentDate" required></label><button class="primary">Request payment</button>
        <span class="muted">Approval is refused unless every payee's bank details are verified.</span></form>`}` : ''}
    <h2>Notices</h2>
    ${table(['Investor', 'Issued', ''], docs.map((d) => html`<tr><td>${d.legal_name}</td><td>${auTime(d.issued_at)}</td><td><a href="/documents/${d.id}">PDF</a></td></tr>`), 'No notices issued.')}`));
});

const eventAction = (path: string, fn: (pool: Env['Variables']['deps']['pool'], actor: string, eventId: string) => Promise<unknown>) =>
  fundRoutes.post(`/events/:id/${path}`, async (c) => {
    await fn(c.get('deps').pool, c.get('user').id, c.req.param('id'));
    return c.redirect(`/events/${c.req.param('id')}`);
  });
eventAction('submit', (pool, actor, eventId) => submitForApproval(pool, { actor, eventId }));
eventAction('approve', (pool, actor, eventId) => approve(pool, { actor, eventId }));
eventAction('send-back', (pool, actor, eventId) => sendBack(pool, { actor, eventId }));
eventAction('cancel', (pool, actor, eventId) => cancel(pool, { actor, eventId }));
eventAction('post', async (pool, actor, eventId) => {
  const t = (await pool.query<{ event_type: string }>('SELECT event_type FROM fund_event WHERE id = $1', [eventId])).rows[0];
  return t?.event_type === 'distribution' ? postDistribution(pool, { actor, eventId }) : postCapitalCall(pool, { actor, eventId });
});

fundRoutes.post('/events/:id/notices', async (c) => {
  const { pool, store } = c.get('deps');
  const eventId = c.req.param('id');
  const t = (await pool.query<{ event_type: string }>('SELECT event_type FROM fund_event WHERE id = $1', [eventId])).rows[0];
  const args = { actor: c.get('user').id, eventId, store };
  await (t?.event_type === 'distribution' ? issueDistributionNotices(pool, args) : issueCallNotices(pool, args));
  return c.redirect(`/events/${eventId}`);
});

// --- Receipts -----------------------------------------------------------------------------------------
fundRoutes.post('/events/:id/receipts', async (c) => {
  const b = await c.req.parseBody();
  const receivedDate = str(b.receivedDate);
  const receipts = Object.entries(b).filter(([k]) => k.startsWith('line:'))
    .map(([k, v]) => ({ investorLineId: k.slice(5), amountCents: dollarsField(v, 'Received'), receivedDate }))
    .filter((r) => r.amountCents !== 0n);
  if (!receipts.length) throw new UserError('Enter at least one amount received.');
  const batchId = await recordReceipts(c.get('deps').pool, { actor: c.get('user').id, receipts });
  return c.redirect(`/receipts/${batchId}`);
});

fundRoutes.get('/receipts/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const id = c.req.param('id');
  const b = (await pool.query<{ status: string; prepared_by: string; preparer: string; decider: string | null; rejection_reason: string | null }>(
    `SELECT b.status, b.prepared_by, p.name AS preparer, d.name AS decider, b.rejection_reason
     FROM receipt_batch b JOIN app_user p ON p.id = b.prepared_by LEFT JOIN app_user d ON d.id = b.decided_by WHERE b.id = $1`, [id])).rows[0];
  if (!b) return c.notFound();
  const rows = (await pool.query<{ event_id: string; legal_name: string; code: string; amount: string; received_date: string }>(
    `SELECT ec.fund_event_id AS event_id, ie.legal_name, v.code, r.amount_cents::text AS amount, to_char(r.received_date, 'YYYY-MM-DD') AS received_date
     FROM call_receipt r JOIN investor_line il ON il.id = r.investor_line_id JOIN event_component ec ON ec.id = il.component_id
     JOIN vehicle v ON v.id = ec.vehicle_id JOIN position po ON po.id = il.position_id JOIN commitment cm ON cm.id = po.commitment_id
     JOIN investor_entity ie ON ie.id = cm.investor_entity_id WHERE r.batch_id = $1 ORDER BY v.code, ie.legal_name`, [id])).rows;
  const total = rows.reduce((s, r) => s + BigInt(r.amount), 0n);
  return c.html(layout(me, 'Call receipts', html`
    <p>${badge(b.status)} · Prepared by ${b.preparer}${b.decider ? ` · Decided by ${b.decider}` : ''}${rows[0] ? html` · <a href="/events/${rows[0].event_id}">Back to the call</a>` : ''}</p>
    ${b.rejection_reason ? html`<div class="warn">Rejected: ${b.rejection_reason}</div>` : ''}
    ${table(['Vehicle', 'Investor', 'Received on', 'Amount'], [...rows.map((r) => html`<tr><td>${r.code}</td><td>${r.legal_name}</td><td>${au(r.received_date)}</td><td class="num">${aud(r.amount)}</td></tr>`),
      html`<tr class="total"><td>Total</td><td></td><td></td><td class="num">${aud(total)}</td></tr>`])}
    <p class="muted">Approving posts Dr Cash at bank / Cr Capital call receivable for each vehicle.</p>
    ${b.status === 'requested' ? (b.prepared_by === me.id ? html`<p class="muted">Waiting for another person to approve.</p>`
      : html`<div class="actions">${postButton(`/receipts/${id}/approve`, 'Approve and post', { tone: 'primary' })}${rejectForm(`/receipts/${id}/reject`)}</div>`) : ''}`));
});

fundRoutes.post('/receipts/:id/approve', async (c) => {
  await approveReceipts(c.get('deps').pool, { actor: c.get('user').id, batchId: c.req.param('id') });
  return c.redirect(`/receipts/${c.req.param('id')}`);
});
fundRoutes.post('/receipts/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectReceipts(c.get('deps').pool, { actor: c.get('user').id, batchId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/receipts/${c.req.param('id')}`);
});

// --- Distribution payments ----------------------------------------------------------------------------
fundRoutes.post('/events/:id/payment', async (c) => {
  const b = await c.req.parseBody();
  const paymentId = await requestDistributionPayment(c.get('deps').pool, { actor: c.get('user').id, eventId: c.req.param('id'), paymentDate: str(b.paymentDate) });
  return c.redirect(`/payments/${paymentId}`);
});

// Review a payment: every payee, amount and the exact bank account it would go to. Approval is tied to what is shown.
fundRoutes.get('/payments/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const id = c.req.param('id');
  const pb = (await pool.query<{ fund_event_id: string; description: string | null; payment_date: string; status: string; requested_by: string; requester: string; requested_at: Date; decider: string | null; decided_at: Date | null; rejection_reason: string | null }>(
    `SELECT pb.fund_event_id, fe.description, to_char(pb.payment_date, 'YYYY-MM-DD') AS payment_date, pb.status, pb.requested_by, r.name AS requester, pb.requested_at,
            d.name AS decider, pb.decided_at, pb.rejection_reason
     FROM payment_batch pb JOIN fund_event fe ON fe.id = pb.fund_event_id JOIN app_user r ON r.id = pb.requested_by LEFT JOIN app_user d ON d.id = pb.decided_by
     WHERE pb.id = $1`, [id])).rows[0];
  if (!pb) return c.notFound();
  const head = html`<p><a href="/events/${pb.fund_event_id}">${pb.description || 'Distribution'}</a> · ${badge(pb.status)} · Pay on ${au(pb.payment_date)}
    · Requested by ${pb.requester} ${auTime(pb.requested_at)}${pb.decider ? ` · Decided by ${pb.decider} ${auTime(pb.decided_at)}` : ''}</p>
    ${pb.rejection_reason ? html`<div class="warn">Rejected: ${pb.rejection_reason}</div>` : ''}`;
  if (pb.status === 'paid') {
    const rows = await paidTo(pool, id);
    const total = rows.reduce((t, r) => t + BigInt(r.amount_cents), 0n);
    return c.html(layout(me, 'Distribution payment', html`${head}
      <h2>Paid to (as approved)</h2>
      ${table(['Investor', 'Vehicle', 'Amount', 'Bank account name', 'BSB', 'Account number'], [...rows.map((r) => html`<tr><td>${r.legal_name}</td><td>${r.code}</td>
        <td class="num">${aud(r.amount_cents)}</td><td>${r.bank_account_name}</td><td>${r.bsb}</td><td>${r.bank_account_number}</td></tr>`),
        html`<tr class="total"><td>Total</td><td></td><td class="num">${aud(total)}</td><td></td><td></td><td></td></tr>`])}`));
  }
  const { payees, fingerprint } = await paymentPayees(pool, id);
  const total = payees.reduce((t, p) => t + p.amountCents, 0n);
  const unverified = payees.filter((p) => !p.verified);
  return c.html(layout(me, 'Review distribution payment', html`${head}
    <h2>Payees</h2>
    ${table(['Investor', 'Vehicle', 'Amount', 'Bank account name', 'BSB', 'Account number', 'Verified'], [...payees.map((p) => html`<tr><td>${p.legalName}</td><td>${p.vehicleCode}</td>
      <td class="num">${aud(p.amountCents)}</td><td>${p.accountName ?? ''}</td><td>${p.bsb ?? ''}</td><td>${p.accountNumber ?? ''}</td><td>${p.verified ? badge('approved') : badge('failed')}</td></tr>`),
      html`<tr class="total"><td>Total</td><td></td><td class="num">${aud(total)}</td><td></td><td></td><td></td><td></td></tr>`])}
    ${unverified.length ? html`<div class="err">Not verified: ${[...new Set(unverified.map((p) => p.legalName))].join(', ')}. Approval will be refused.</div>` : ''}
    ${pb.status === 'requested' ? (pb.requested_by === me.id ? html`<p class="muted">You requested this payment. Someone else must review and approve it.</p>` : html`
      <p class="muted">Approving pays exactly these amounts to exactly these accounts. If anything above changes before you approve, approval is refused and you must review again.</p>
      <div class="actions"><form method="post" action="/payments/${id}/approve" class="inline" onsubmit="return confirm('Approve and record this payment?')">
        <input type="hidden" name="reviewed" value="${fingerprint}"><button class="primary">Approve payment</button></form>${rejectForm(`/payments/${id}/reject`)}</div>`) : ''}`));
});

fundRoutes.post('/payments/:id/approve', async (c) => {
  const b = await c.req.parseBody();
  await approveDistributionPayment(c.get('deps').pool, { actor: c.get('user').id, paymentId: c.req.param('id'), reviewedFingerprint: str(b.reviewed) });
  return c.redirect(`/payments/${c.req.param('id')}`);
});
fundRoutes.post('/payments/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectDistributionPayment(c.get('deps').pool, { actor: c.get('user').id, paymentId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/payments/${c.req.param('id')}`);
});

// --- Documents ----------------------------------------------------------------------------------------
fundRoutes.get('/funds/:id/documents', async (c) => {
  const fundId = c.req.param('id');
  const type = c.req.query('type');
  const period = c.req.query('period');
  const { rows } = await c.get('deps').pool.query<{ id: string; document_type: string; legal_name: string; period_end: string | null; event: string | null; issued_at: Date; issuer: string }>(
    `SELECT d.id, d.document_type, ie.legal_name, to_char(d.period_end, 'YYYY-MM-DD') AS period_end, fe.description AS event, d.issued_at, u.name AS issuer
     FROM document d JOIN commitment cm ON cm.id = d.commitment_id JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     JOIN app_user u ON u.id = d.issued_by LEFT JOIN fund_event fe ON fe.id = d.fund_event_id
     WHERE cm.fund_id = $1 AND ($2::text IS NULL OR d.document_type = $2) AND ($3::date IS NULL OR d.period_end = $3)
     ORDER BY d.issued_at DESC, ie.legal_name`, [fundId, type ?? null, period ?? null]);
  return c.html(layout(c.get('user'), 'Issued documents', html`<p><a href="/funds/${fundId}">Back to fund</a></p>
    ${table(['Type', 'Investor', 'For', 'Issued', 'By', ''], rows.map((d) => html`<tr><td>${label(d.document_type)}</td><td>${d.legal_name}</td>
      <td>${d.period_end ? au(d.period_end) : d.event ?? ''}</td><td>${auTime(d.issued_at)}</td><td>${d.issuer}</td><td><a href="/documents/${d.id}">PDF</a></td></tr>`))}`));
});

fundRoutes.get('/documents/:id', async (c) => {
  const { pool, store } = c.get('deps');
  const d = (await pool.query<{ storage_key: string; sha256: string }>('SELECT storage_key, sha256 FROM document WHERE id = $1', [c.req.param('id')])).rows[0];
  if (!d) return c.notFound();
  const bytes = await store.get(d.storage_key);
  // Issued documents are immutable: refuse to serve a file that no longer matches the hash recorded at issue.
  if (sha256(bytes) !== d.sha256) throw new UserError('This document file does not match the fingerprint recorded when it was issued. It has not been served; please investigate.');
  return c.body(new Uint8Array(bytes), 200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${d.storage_key.split('/').pop()}"` });
});
