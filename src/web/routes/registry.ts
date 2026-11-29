import { Hono, type Context } from 'hono';
import { html } from 'hono/html';
import { approveChange, proposeChange, rejectChange, type BankDetails, type Change, type VehicleType } from '../../registry/changes.js';
import { au, auTime, badge, layout, postButton, rejectForm, table, UserError, type Env } from '../ui.js';

export const registryRoutes = new Hono<Env>();

const str = (v: unknown) => String(v ?? '').trim();

function bankFrom(b: Record<string, unknown>, prefix = ''): BankDetails | undefined {
  const accountName = str(b[`${prefix}bankName`]);
  const bsb = str(b[`${prefix}bsb`]);
  const accountNumber = str(b[`${prefix}accountNumber`]);
  if (!accountName && !bsb && !accountNumber) return undefined;
  if (!accountName || !bsb || !accountNumber) throw new UserError('Bank details need an account name, BSB and account number (or leave all three blank).');
  return { accountName, bsb, accountNumber };
}

const bankFields = (prefix = '') => html`
  <label>Bank account name</label><input name="${prefix}bankName">
  <label>BSB</label><input name="${prefix}bsb" placeholder="062-000" size="8">
  <label>Account number</label><input name="${prefix}accountNumber" size="12">`;

registryRoutes.get('/registry', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const { rows } = await pool.query<{
    id: string; summary: string; status: string; prepared_by: string; preparer: string; prepared_at: Date;
    decider: string | null; decided_at: Date | null; rejection_reason: string | null;
  }>(`SELECT cr.id, cr.summary, cr.status, cr.prepared_by, p.name AS preparer, cr.prepared_at, d.name AS decider, cr.decided_at, cr.rejection_reason
      FROM change_request cr JOIN app_user p ON p.id = cr.prepared_by LEFT JOIN app_user d ON d.id = cr.decided_by
      ORDER BY (cr.status = 'pending') DESC, cr.prepared_at DESC LIMIT 100`);
  const pending = rows.filter((r) => r.status === 'pending');
  const decided = rows.filter((r) => r.status !== 'pending');
  return c.html(layout(me, 'Registry', html`
    <p class="muted">Clients, funds, investors, bank details and commitments change only through a request that a second person approves.</p>
    <div class="actions">
      <a href="/registry/new/client">New client</a> · <a href="/registry/new/fund">New fund</a> · <a href="/registry/new/investor">New investor</a> ·
      <a href="/registry/new/entity-update">Update investor entity (KYC / bank)</a> · <a href="/registry/new/verify-banking">Verify bank details</a> ·
      <a href="/registry/new/commitment">New commitment</a>
    </div>
    <h2>Pending (${pending.length})</h2>
    ${table(['Change', 'Prepared by', 'When', ''], pending.map((r) => html`<tr id="${r.id}"><td>${r.summary}</td><td>${r.preparer}</td><td>${auTime(r.prepared_at)}</td>
      <td>${r.prepared_by === me.id ? html`<span class="muted">Needs another person</span>`
        : html`<div class="actions">${postButton(`/registry/${r.id}/approve`, 'Approve', { tone: 'primary' })}${rejectForm(`/registry/${r.id}/reject`)}</div>`}</td></tr>`))}
    <h2>Recently decided</h2>
    ${table(['Change', 'Status', 'Prepared by', 'Decided by', 'When'], decided.map((r) => html`<tr><td>${r.summary}${r.rejection_reason ? html`<br><span class="muted">Reason: ${r.rejection_reason}</span>` : ''}</td>
      <td>${badge(r.status)}</td><td>${r.preparer}</td><td>${r.decider ?? ''}</td><td>${auTime(r.decided_at)}</td></tr>`))}`));
});

registryRoutes.post('/registry/:id/approve', async (c) => {
  await approveChange(c.get('deps').pool, { actor: c.get('user').id, changeId: c.req.param('id') });
  return c.redirect('/registry');
});

registryRoutes.post('/registry/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectChange(c.get('deps').pool, { actor: c.get('user').id, changeId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect('/registry');
});

async function propose(c: Context<Env>, change: Change) {
  await proposeChange(c.get('deps').pool, { actor: c.get('user').id, change });
  return c.redirect('/registry');
}

const form = (title: string, action: string, fields: ReturnType<typeof html>, user: Env['Variables']['user']) =>
  layout(user, title, html`<form method="post" action="${action}" class="stack card">${fields}
    <p><button class="primary">Submit for approval</button> <a href="/registry">Cancel</a></p></form>`);

// --- Client -------------------------------------------------------------------------------------------
registryRoutes.get('/registry/new/client', (c) => c.html(form('New client', '/registry/new/client', html`
  <label>Name</label><input name="name" required size="40"><label>ABN</label><input name="abn" size="20">`, c.get('user'))));
registryRoutes.post('/registry/new/client', async (c) => {
  const b = await c.req.parseBody();
  return propose(c, { kind: 'create_client', name: str(b.name), ...(str(b.abn) ? { abn: str(b.abn) } : {}) });
});

// --- Fund ---------------------------------------------------------------------------------------------
const VEHICLE_TYPES: VehicleType[] = ['limited_partnership', 'vclp', 'esvclp', 'unit_trust', 'company', 'other'];
registryRoutes.get('/registry/new/fund', async (c) => {
  const clients = (await c.get('deps').pool.query<{ id: string; name: string }>('SELECT id, name FROM client ORDER BY name')).rows;
  const vehicleRow = (i: number, code: string, name: string, type: VehicleType) => html`<tr>
    <td><input name="v${i}code" value="${code}" size="4"></td><td><input name="v${i}name" value="${name}" size="22"></td>
    <td><select name="v${i}type">${VEHICLE_TYPES.map((t) => html`<option ${t === type ? 'selected' : ''}>${t}</option>`)}</select></td>
    <td><select name="v${i}basis"><option>capital_account</option><option>units</option></select></td>
    <td><input name="v${i}bankName" size="16"></td><td><input name="v${i}bsb" size="7"></td><td><input name="v${i}accountNumber" size="10"></td></tr>`;
  return c.html(form('New fund', '/registry/new/fund', html`
    <label>Client</label><select name="clientId">${clients.map((x) => html`<option value="${x.id}">${x.name}</option>`)}</select>
    <label>Fund name</label><input name="name" required size="40">
    <label>Vintage</label><input name="vintage" size="6" value="${new Date().getFullYear()}">
    <label><input type="checkbox" name="isTest" checked> Test fund (test data only)</label>
    <label>First accounting period (opened for every vehicle)</label>
    <input type="date" name="periodStart" required> to <input type="date" name="periodEnd" required>
    <label>Vehicles (leave a row's code blank to skip it)</label>
    <table><thead><tr><th>Code</th><th>Name</th><th>Type</th><th>Basis</th><th>Bank account name</th><th>BSB</th><th>Account no.</th></tr></thead>
    <tbody>${vehicleRow(0, 'LP', '', 'limited_partnership')}${vehicleRow(1, 'TA', '', 'unit_trust')}${vehicleRow(2, 'TB', '', 'unit_trust')}${vehicleRow(3, '', '', 'unit_trust')}</tbody></table>`, c.get('user')));
});
registryRoutes.post('/registry/new/fund', async (c) => {
  const b = await c.req.parseBody();
  const vehicles = [0, 1, 2, 3].filter((i) => str(b[`v${i}code`])).map((i) => {
    const bank = bankFrom(b, `v${i}`);
    return {
      code: str(b[`v${i}code`]), name: str(b[`v${i}name`]) || str(b[`v${i}code`]),
      vehicleType: str(b[`v${i}type`]) as VehicleType, accountingBasis: str(b[`v${i}basis`]) as 'capital_account' | 'units',
      ...(bank ? { bank } : {}),
    };
  });
  const vintage = Number(str(b.vintage));
  return propose(c, {
    kind: 'create_fund', clientId: str(b.clientId), name: str(b.name), isTest: b.isTest === 'on',
    ...(Number.isInteger(vintage) && vintage > 0 ? { vintage } : {}),
    firstPeriod: { startDate: str(b.periodStart), endDate: str(b.periodEnd) }, vehicles,
  });
});

// --- Investor -----------------------------------------------------------------------------------------
registryRoutes.get('/registry/new/investor', (c) => c.html(form('New investor', '/registry/new/investor', html`
  <label>Investor (group) name</label><input name="name" required size="40">
  <label>Legal entity name</label><input name="legalName" required size="40">
  <label>KYC status</label><select name="kyc"><option>pending</option><option>approved</option></select>
  ${bankFields()}<p class="muted">Bank details start unverified; verify them separately (e.g. by phone call-back) before any payment.</p>`, c.get('user'))));
registryRoutes.post('/registry/new/investor', async (c) => {
  const b = await c.req.parseBody();
  const bank = bankFrom(b);
  return propose(c, { kind: 'create_investor', name: str(b.name),
    entities: [{ legalName: str(b.legalName), kycStatus: str(b.kyc) as 'pending' | 'approved', ...(bank ? { bank } : {}) }] });
});

async function entityOptions(c: { get: (k: 'deps') => Env['Variables']['deps'] }) {
  return (await c.get('deps').pool.query<{ id: string; legal_name: string; investor: string }>(
    'SELECT ie.id, ie.legal_name, i.name AS investor FROM investor_entity ie JOIN investor i ON i.id = ie.investor_id ORDER BY ie.legal_name')).rows;
}

registryRoutes.get('/registry/new/entity-update', async (c) => {
  const entities = await entityOptions(c);
  return c.html(form('Update investor entity', '/registry/new/entity-update', html`
    <label>Investor entity</label><select name="entityId">${entities.map((e) => html`<option value="${e.id}">${e.legal_name} (${e.investor})</option>`)}</select>
    <label>KYC status</label><select name="kyc"><option value="">(no change)</option><option>pending</option><option>approved</option><option>expired</option></select>
    ${bankFields()}<p class="muted">Changing bank details clears verification.</p>`, c.get('user')));
});
registryRoutes.post('/registry/new/entity-update', async (c) => {
  const b = await c.req.parseBody();
  const bank = bankFrom(b);
  return propose(c, { kind: 'update_investor_entity', investorEntityId: str(b.entityId),
    ...(str(b.kyc) ? { kycStatus: str(b.kyc) as 'pending' | 'approved' | 'expired' } : {}), ...(bank ? { bank } : {}) });
});

registryRoutes.get('/registry/new/verify-banking', async (c) => {
  const entities = await entityOptions(c);
  return c.html(form('Verify bank details', '/registry/new/verify-banking', html`
    <label>Investor entity</label><select name="entityId">${entities.map((e) => html`<option value="${e.id}">${e.legal_name} (${e.investor})</option>`)}</select>
    <label>How were they verified?</label><select name="method"><option value="phone_callback">Phone call-back</option>
      <option value="signed_form">Signed form</option><option value="bank_letter">Bank letter</option><option value="portal">Portal</option></select>`, c.get('user')));
});
registryRoutes.post('/registry/new/verify-banking', async (c) => {
  const b = await c.req.parseBody();
  return propose(c, { kind: 'verify_banking', investorEntityId: str(b.entityId),
    method: str(b.method) as 'phone_callback' | 'signed_form' | 'portal' | 'bank_letter' });
});

// --- Commitment ---------------------------------------------------------------------------------------
registryRoutes.get('/registry/new/commitment', async (c) => {
  const funds = (await c.get('deps').pool.query<{ id: string; name: string }>('SELECT id, name FROM fund ORDER BY name')).rows;
  const entities = await entityOptions(c);
  const fundId = c.req.query('fund');
  return c.html(form('New commitment', '/registry/new/commitment', html`
    <label>Fund</label><select name="fundId">${funds.map((f) => html`<option value="${f.id}" ${f.id === fundId ? 'selected' : ''}>${f.name}</option>`)}</select>
    <label>Investor entity</label><select name="entityId">${entities.map((e) => html`<option value="${e.id}">${e.legal_name} (${e.investor})</option>`)}</select>
    <label>Commitment (AUD)</label><input name="amount" class="num" required placeholder="1,500,000.00">
    <label>Close date</label><input type="date" name="closeDate" required>
    <p class="muted">A commitment is to the fund, not a vehicle. The investor entity's KYC must be approved.</p>`, c.get('user')));
});
registryRoutes.post('/registry/new/commitment', async (c) => {
  const b = await c.req.parseBody();
  return propose(c, { kind: 'create_commitment', fundId: str(b.fundId), investorEntityId: str(b.entityId), amount: str(b.amount), closeDate: str(b.closeDate) });
});

// --- Investors list -----------------------------------------------------------------------------------
registryRoutes.get('/investors', async (c) => {
  const { rows } = await c.get('deps').pool.query<{
    investor: string; legal_name: string; kyc_status: string; banking_verified: boolean; bank_account_number: string | null; created_at: Date;
  }>(`SELECT i.name AS investor, ie.legal_name, ie.kyc_status, ie.banking_verified, ie.bank_account_number, ie.created_at
      FROM investor_entity ie JOIN investor i ON i.id = ie.investor_id ORDER BY i.name, ie.legal_name`);
  return c.html(layout(c.get('user'), 'Investors', html`
    <p><a href="/registry/new/investor">New investor</a> · <a href="/registry/new/entity-update">Update KYC / bank</a> · <a href="/registry/new/verify-banking">Verify bank details</a></p>
    ${table(['Investor', 'Legal entity', 'KYC', 'Bank account', 'Bank verified', 'Added'], rows.map((r) => html`<tr><td>${r.investor}</td><td>${r.legal_name}</td>
      <td>${badge(r.kyc_status === 'approved' ? 'approved' : r.kyc_status)}</td><td>${r.bank_account_number ? `ending ${r.bank_account_number.slice(-3)}` : html`<span class="muted">none</span>`}</td>
      <td>${r.banking_verified ? badge('approved') : badge('pending')}</td><td>${au(r.created_at)}</td></tr>`))}`));
});
