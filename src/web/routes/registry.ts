import { Hono, type Context } from 'hono';
import { html } from 'hono/html';
import { approveChange, feeTermsValues, proposeChange, rejectChange, type BankDetails, type Change, type VehicleType } from '../../registry/changes.js';
import { FEE_TYPES, bpText, feeTermsAt, ppmText } from '../../fees/terms.js';
import { STANDARD_CHART } from '../../ledger/chart.js';
import { parseDollars } from '../../money.js';
import { au, auTime, aud, badge, layout, postButton, rejectForm, table, UserError, type Env } from '../ui.js';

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
      <a href="/registry/new/commitment">New commitment</a> · <a href="/managers">Managers</a>
    </div>
    <h2>Pending (${pending.length})</h2>
    ${table(['Change', 'Prepared by', 'When', ''], pending.map((r) => html`<tr id="${r.id}"><td>${r.summary}</td><td>${r.preparer}</td><td>${auTime(r.prepared_at)}</td>
      <td><a href="/registry/${r.id}">${r.prepared_by === me.id ? 'View' : 'Review and approve'}</a></td></tr>`))}
    <h2>Recently decided</h2>
    ${table(['Change', 'Status', 'Prepared by', 'Decided by', 'When'], decided.map((r) => html`<tr><td><a href="/registry/${r.id}">${r.summary}</a>${r.rejection_reason ? html`<br><span class="muted">Reason: ${r.rejection_reason}</span>` : ''}</td>
      <td>${badge(r.status)}</td><td>${r.preparer}</td><td>${r.decider ?? ''}</td><td>${auTime(r.decided_at)}</td></tr>`))}`));
});

// --- Review a change: everything being approved, as entered --------------------------------------------
const field = (label: string, value: unknown) => html`<tr><th style="width:240px">${label}</th><td>${value === undefined || value === null || value === '' ? html`<span class="muted">—</span>` : String(value)}</td></tr>`;
const bankText = (b?: BankDetails | null) => (b ? `${b.accountName} · BSB ${b.bsb} · account ${b.accountNumber}` : '');

registryRoutes.get('/registry/:id', async (c) => {
  const { pool } = c.get('deps');
  const me = c.get('user');
  const r = (await pool.query<{
    id: string; kind: string; payload: Change; summary: string; status: string; prepared_by: string; preparer: string; prepared_at: Date;
    decider: string | null; decided_at: Date | null; rejection_reason: string | null;
  }>(`SELECT cr.id, cr.kind, cr.payload, cr.summary, cr.status, cr.prepared_by, p.name AS preparer, cr.prepared_at, d.name AS decider, cr.decided_at, cr.rejection_reason
      FROM change_request cr JOIN app_user p ON p.id = cr.prepared_by LEFT JOIN app_user d ON d.id = cr.decided_by WHERE cr.id = $1`, [c.req.param('id')])).rows[0];
  if (!r) return c.notFound();
  const ch = r.payload;
  const entity = async (id: string) => (await pool.query<{ legal_name: string; investor: string; kyc_status: string; bank_account_name: string | null; bsb: string | null; bank_account_number: string | null; banking_verified: boolean }>(
    `SELECT ie.legal_name, i.name AS investor, ie.kyc_status, ie.bank_account_name, ie.bsb, ie.bank_account_number, ie.banking_verified
     FROM investor_entity ie JOIN investor i ON i.id = ie.investor_id WHERE ie.id = $1`, [id])).rows[0];
  let body: ReturnType<typeof html>;
  switch (ch.kind) {
    case 'create_client':
      body = html`<table>${field('Client name', ch.name)}${field('ABN', ch.abn)}</table>`;
      break;
    case 'create_fund': {
      const client = (await pool.query<{ name: string }>('SELECT name FROM client WHERE id = $1', [ch.clientId])).rows[0];
      body = html`<table>${field('Client', client?.name)}${field('Fund name', ch.name)}${field('Vintage', ch.vintage)}${field('Test fund', ch.isTest ? 'Yes (test data only)' : 'No')}
        ${field('First accounting period', `${au(ch.firstPeriod.startDate)} to ${au(ch.firstPeriod.endDate)}`)}</table>
        <h2>Vehicles</h2>${table(['Code', 'Name', 'Type', 'Basis', 'Bank account name', 'BSB', 'Account number'], ch.vehicles.map((v) => html`<tr><td>${v.code}</td><td>${v.name}</td>
          <td>${v.vehicleType}</td><td>${v.accountingBasis}</td><td>${v.bank?.accountName ?? ''}</td><td>${v.bank?.bsb ?? ''}</td><td>${v.bank?.accountNumber ?? ''}</td></tr>`))}`;
      break;
    }
    case 'create_investor':
      body = html`<table>${field('Investor name', ch.name)}</table><h2>Legal entities</h2>
        ${table(['Legal entity name', 'KYC status', 'Bank account name', 'BSB', 'Account number'], ch.entities.map((e) => html`<tr><td>${e.legalName}</td><td>${e.kycStatus ?? 'pending'}</td>
          <td>${e.bank?.accountName ?? ''}</td><td>${e.bank?.bsb ?? ''}</td><td>${e.bank?.accountNumber ?? ''}</td></tr>`))}
        ${ch.entities.some((e) => e.bank) ? html`<p class="muted">New bank details start unverified. They must be verified separately before any payment.</p>` : ''}`;
      break;
    case 'update_investor_entity': {
      const e = await entity(ch.investorEntityId);
      const row = (label: string, now: string | null | undefined, proposed: string | undefined) => {
        const changed = proposed !== undefined && proposed !== (now ?? '');
        return html`<tr><th style="width:200px">${label}</th><td>${now || html`<span class="muted">—</span>`}</td>
          <td>${proposed === undefined ? html`<span class="muted">no change</span>` : changed ? html`<strong>${proposed}</strong> ${badge('changed')}` : proposed}</td></tr>`;
      };
      const bankChanges = !!ch.bank && (ch.bank.accountName !== e?.bank_account_name || ch.bank.bsb !== e?.bsb || ch.bank.accountNumber !== e?.bank_account_number);
      body = html`<table>${field('Investor entity', e ? `${e.legal_name} (${e.investor})` : ch.investorEntityId)}</table>
        <table><thead><tr><th></th><th>On file now</th><th>Proposed</th></tr></thead><tbody>
        ${row('KYC status', e?.kyc_status, ch.kycStatus)}
        ${row('Bank account name', e?.bank_account_name, ch.bank?.accountName)}
        ${row('BSB', e?.bsb, ch.bank?.bsb)}
        ${row('Account number', e?.bank_account_number, ch.bank?.accountNumber)}</tbody></table>
        ${bankChanges ? html`<div class="warn">This changes the bank account. Approving it clears the current verification. No payment can go to the new account until it is verified separately, for example by phone call-back to a number already on file.</div>` : ''}`;
      break;
    }
    case 'verify_banking': {
      const e = await entity(ch.investorEntityId);
      const x = ch.expected;
      const same = !!x && x.accountName === e?.bank_account_name && x.bsb === e?.bsb && x.accountNumber === e?.bank_account_number;
      body = html`<table>${field('Investor entity', e ? `${e.legal_name} (${e.investor})` : ch.investorEntityId)}
        ${field('Account being verified', bankText(x))}${field('Verified by', ch.method.replace(/_/g, ' '))}
        ${field('On file now', bankText(e && e.bsb ? { accountName: e.bank_account_name ?? '', bsb: e.bsb, accountNumber: e.bank_account_number ?? '' } : null))}</table>
        ${r.status === 'pending' && !same ? html`<div class="err">The bank details on file have changed since this request was made. Approval will be refused; reject it and verify the details now on file.</div>` : ''}
        <p class="muted">Approving confirms these exact details were checked with the investor. If they change later, verification is cleared automatically.</p>`;
      break;
    }
    case 'create_commitment': {
      const fund = (await pool.query<{ name: string }>('SELECT name FROM fund WHERE id = $1', [ch.fundId])).rows[0];
      const e = await entity(ch.investorEntityId);
      body = html`<table>${field('Fund', fund?.name)}${field('Investor entity', e ? `${e.legal_name} (${e.investor})` : ch.investorEntityId)}
        ${field('KYC status', e?.kyc_status)}${field('Commitment', aud(parseDollars(ch.amount)))}${field('Close date', au(ch.closeDate))}</table>
        ${e && e.kyc_status !== 'approved' ? html`<div class="warn">KYC is not approved for this entity. Approval will be refused until it is.</div>` : ''}`;
      break;
    }
    case 'add_standard_accounts': {
      const fund = (await pool.query<{ name: string }>('SELECT name FROM fund WHERE id = $1', [ch.fundId])).rows[0];
      const missing = (await pool.query<{ code: string; role: string }>(
        `SELECT v.code, r.role FROM vehicle v CROSS JOIN unnest($2::text[]) AS r(role)
         WHERE v.fund_id = $1 AND NOT EXISTS (SELECT 1 FROM account a WHERE a.vehicle_id = v.id AND a.role = r.role) ORDER BY v.code`,
        [ch.fundId, STANDARD_CHART.map((a) => a.role)])).rows;
      const name = new Map(STANDARD_CHART.map((a) => [a.role, `${a.code} ${a.name}`]));
      body = html`<table>${field('Fund', fund?.name)}</table>
        ${r.status === 'pending' ? table(['Vehicle', 'Account to be added'], missing.map((m) => html`<tr><td>${m.code}</td><td>${name.get(m.role as never)}</td></tr>`), 'Nothing is missing.') : ''}`;
      break;
    }
    case 'create_manager':
      body = html`<table>${field('Manager (legal name)', ch.legalName)}${field('ABN', ch.abn)}${field('Bank account', bankText(ch.bank))}</table>
        ${ch.bank ? html`<p class="muted">New bank details start unverified and must be verified separately before any payment.</p>` : ''}`;
      break;
    case 'update_manager': {
      const m = (await pool.query<{ legal_name: string; abn: string | null; bank_account_name: string | null; bsb: string | null; bank_account_number: string | null }>(
        'SELECT legal_name, abn, bank_account_name, bsb, bank_account_number FROM manager WHERE id = $1', [ch.managerId])).rows[0];
      const row = (label: string, now: string | null | undefined, proposed: string | undefined) => html`<tr><th style="width:200px">${label}</th>
        <td>${now || html`<span class="muted">—</span>`}</td><td>${proposed === undefined ? html`<span class="muted">no change</span>`
          : proposed !== (now ?? '') ? html`<strong>${proposed}</strong> ${badge('changed')}` : proposed}</td></tr>`;
      body = html`<table><thead><tr><th></th><th>On file now</th><th>Proposed</th></tr></thead><tbody>
        ${row('Legal name', m?.legal_name, ch.legalName)}${row('ABN', m?.abn, ch.abn)}
        ${row('Bank account name', m?.bank_account_name, ch.bank?.accountName)}${row('BSB', m?.bsb, ch.bank?.bsb)}${row('Account number', m?.bank_account_number, ch.bank?.accountNumber)}
        </tbody></table>
        ${ch.bank ? html`<div class="warn">This changes the manager's bank account. Approving it clears verification; no fee can be paid to the new account until it is verified separately.</div>` : ''}`;
      break;
    }
    case 'verify_manager_banking': {
      const m = (await pool.query<{ legal_name: string; bank_account_name: string | null; bsb: string | null; bank_account_number: string | null }>(
        'SELECT legal_name, bank_account_name, bsb, bank_account_number FROM manager WHERE id = $1', [ch.managerId])).rows[0];
      const x = ch.expected;
      const same = !!x && x.accountName === m?.bank_account_name && x.bsb === m?.bsb && x.accountNumber === m?.bank_account_number;
      body = html`<table>${field('Manager', m?.legal_name)}${field('Account being verified', bankText(x))}${field('Verified by', ch.method.replace(/_/g, ' '))}
        ${field('On file now', bankText(m && m.bsb ? { accountName: m.bank_account_name ?? '', bsb: m.bsb, accountNumber: m.bank_account_number ?? '' } : null))}</table>
        ${r.status === 'pending' && !same ? html`<div class="err">The bank details on file have changed since this request was made. Approval will be refused.</div>` : ''}`;
      break;
    }
    case 'set_fund_manager': {
      const fund = (await pool.query<{ name: string; manager: string | null }>(
        'SELECT f.name, m.legal_name AS manager FROM fund f LEFT JOIN manager m ON m.id = f.manager_id WHERE f.id = $1', [ch.fundId])).rows[0];
      const m = (await pool.query<{ legal_name: string; banking_verified: boolean }>('SELECT legal_name, banking_verified FROM manager WHERE id = $1', [ch.managerId])).rows[0];
      body = html`<table>${field('Fund', fund?.name)}${field('Manager now', fund?.manager)}${field('Proposed manager', m?.legal_name)}
        ${field('Proposed manager\'s bank details verified', m?.banking_verified ? 'Yes' : 'No')}</table>`;
      break;
    }
    case 'set_fee_terms': {
      const fund = (await pool.query<{ name: string }>('SELECT name FROM fund WHERE id = $1', [ch.fundId])).rows[0];
      const vehicle = (await pool.query<{ code: string; name: string }>('SELECT code, name FROM vehicle WHERE id = $1', [ch.defaultFeeVehicleId])).rows[0];
      const t = feeTermsValues(ch);
      const now = await feeTermsAt(pool, ch.fundId, ch.effectiveFrom);
      const cmp = (label: string, before: string | null | undefined, after: string) => html`<tr><th style="width:280px">${label}</th>
        <td>${before ?? html`<span class="muted">—</span>`}</td><td>${before != null && before !== after ? html`<strong>${after}</strong> ${badge('changed')}` : after}</td></tr>`;
      body = html`<table>${field('Fund', fund?.name)}${field('Takes effect from', au(ch.effectiveFrom))}</table>
        <table><thead><tr><th></th><th>${now ? `In force before (from ${au(now.effectiveFrom)})` : 'In force before'}</th><th>Proposed</th></tr></thead><tbody>
        ${cmp('Rate during the investment period', now && ppmText(now.rateInvestmentPeriodPpm), ppmText(t.ip))}
        ${cmp('Rate after the investment period', now && ppmText(now.ratePostPeriodPpm), ppmText(t.post))}
        ${cmp('Investment period ends', now && au(now.investmentPeriodEnd), au(ch.investmentPeriodEnd))}
        ${cmp('Default fee vehicle', now ? (now.defaultFeeVehicleId === ch.defaultFeeVehicleId ? `${vehicle?.code}` : 'another vehicle') : undefined, `${vehicle?.code ?? '?'}`)}
        ${cmp('Reduced input tax credit on GST', now && bpText(now.ritcBp), bpText(t.ritc))}
        ${FEE_TYPES.map((x) => cmp(`Offset: ${x} fees`, now && bpText(now.offsetBp[x]), bpText(t.offsets[x])))}
        </tbody></table>
        <p class="muted">Terms already in force are never changed; these apply from ${au(ch.effectiveFrom)}.</p>`;
      break;
    }
  }
  return c.html(layout(me, `Registry change: ${r.summary}`, html`
    <p><a href="/registry">Registry</a> · ${badge(r.status)} · Prepared by ${r.preparer} ${auTime(r.prepared_at)}${r.decider ? ` · Decided by ${r.decider} ${auTime(r.decided_at)}` : ''}</p>
    ${r.rejection_reason ? html`<div class="warn">Rejected: ${r.rejection_reason}</div>` : ''}
    <div class="card">${body}</div>
    ${r.status === 'pending' ? (r.prepared_by === me.id ? html`<p class="muted">You prepared this. Someone else must review and approve it.</p>`
      : html`<div class="actions">${postButton(`/registry/${r.id}/approve`, 'Approve this change', { tone: 'primary' })}${rejectForm(`/registry/${r.id}/reject`)}</div>`) : ''}`));
});

registryRoutes.post('/registry/:id/approve', async (c) => {
  await approveChange(c.get('deps').pool, { actor: c.get('user').id, changeId: c.req.param('id') });
  return c.redirect(`/registry/${c.req.param('id')}`);
});

registryRoutes.post('/registry/:id/reject', async (c) => {
  const b = await c.req.parseBody();
  await rejectChange(c.get('deps').pool, { actor: c.get('user').id, changeId: c.req.param('id'), reason: str(b.reason) });
  return c.redirect(`/registry/${c.req.param('id')}`);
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

// --- Management fee terms -----------------------------------------------------------------------------
registryRoutes.get('/registry/new/fee-terms', async (c) => {
  const fundId = c.req.query('fund') ?? '';
  const { pool } = c.get('deps');
  const fund = (await pool.query<{ id: string; name: string }>('SELECT id, name FROM fund WHERE id = $1', [fundId])).rows[0];
  if (!fund) return c.redirect('/funds');
  const vehicles = (await pool.query<{ id: string; code: string; name: string }>('SELECT id, code, name FROM vehicle WHERE fund_id = $1 ORDER BY code', [fundId])).rows;
  const now = (await pool.query<{ effective_from: string }>("SELECT to_char(max(effective_from), 'YYYY-MM-DD') AS effective_from FROM fund_fee_terms WHERE fund_id = $1", [fundId])).rows[0]?.effective_from;
  const cur = now ? await feeTermsAt(pool, fundId, now) : null;
  const pct = (bp: number) => (bp / 100).toString();
  const rate = (ppm: number) => (ppm / 10000).toString();
  return c.html(form(`Management fee terms — ${fund.name}`, '/registry/new/fee-terms', html`
    <input type="hidden" name="fundId" value="${fund.id}">
    <label>Takes effect from (the first day of a quarter: 1 January, April, July or October)</label><input type="date" name="effectiveFrom" required>
    <label>Annual rate during the investment period (%)</label><input name="rateIp" required value="${cur ? rate(cur.rateInvestmentPeriodPpm) : '2.00'}" size="8">
    <label>Annual rate after the investment period (%; blank = same as during)</label><input name="ratePost" value="${cur && cur.ratePostPeriodPpm !== cur.rateInvestmentPeriodPpm ? rate(cur.ratePostPeriodPpm) : ''}" size="8">
    <label>Investment period ends</label><input type="date" name="ipEnd" required value="${cur?.investmentPeriodEnd ?? ''}">
    <label>Default fee vehicle (used while nothing has been invested yet)</label>
    <select name="defaultVehicle">${vehicles.map((v) => html`<option value="${v.id}" ${cur ? (cur.defaultFeeVehicleId === v.id ? 'selected' : '') : (v.code === 'LP' ? 'selected' : '')}>${v.code} — ${v.name}</option>`)}</select>
    <label>Reduced input tax credit on GST (%)</label><input name="ritc" value="${cur ? pct(cur.ritcBp) : '75'}" size="6">
    <label>Fee offset percentages (share of fees the manager receives from portfolio companies that reduces the fee)</label>
    <table><tbody>${FEE_TYPES.map((x) => html`<tr><td>${x}</td><td><input name="offset_${x}" value="${cur ? pct(cur.offsetBp[x]) : '100'}" size="6"> %</td></tr>`)}</tbody></table>`, c.get('user')));
});
registryRoutes.post('/registry/new/fee-terms', async (c) => {
  const b = await c.req.parseBody();
  return propose(c, {
    kind: 'set_fee_terms', fundId: str(b.fundId), effectiveFrom: str(b.effectiveFrom), rateInvestmentPeriod: str(b.rateIp),
    ...(str(b.ratePost) ? { ratePostInvestmentPeriod: str(b.ratePost) } : {}), investmentPeriodEnd: str(b.ipEnd),
    defaultFeeVehicleId: str(b.defaultVehicle), ritcPercent: str(b.ritc),
    offsetPercent: Object.fromEntries(FEE_TYPES.map((x) => [x, str(b[`offset_${x}`])])),
  });
});

// --- Managers -----------------------------------------------------------------------------------------
registryRoutes.get('/managers', async (c) => {
  const { rows } = await c.get('deps').pool.query<{ id: string; legal_name: string; abn: string | null; bank_account_name: string | null; bsb: string | null;
    bank_account_number: string | null; banking_verified: boolean; banking_verification_method: string | null; banking_verified_at: Date | null; verifier: string | null; funds: string | null }>(
    `SELECT m.id, m.legal_name, m.abn, m.bank_account_name, m.bsb, m.bank_account_number, m.banking_verified, m.banking_verification_method, m.banking_verified_at,
            u.name AS verifier, (SELECT string_agg(name, ', ' ORDER BY name) FROM fund WHERE manager_id = m.id) AS funds
     FROM manager m LEFT JOIN app_user u ON u.id = m.banking_verified_by ORDER BY m.legal_name`);
  return c.html(layout(c.get('user'), 'Managers', html`
    <p><a href="/registry/new/manager">New manager</a> · <a href="/registry/new/manager-update">Update a manager (bank details)</a> ·
      <a href="/registry/new/manager-verify">Verify a manager's bank details</a> · <a href="/registry/new/fund-manager">Assign a manager to a fund</a></p>
    ${table(['Manager', 'ABN', 'Bank account name', 'BSB', 'Account number', 'Bank verified', 'Funds'], rows.map((m) => html`<tr><td>${m.legal_name}</td><td>${m.abn ?? ''}</td>
      <td>${m.bank_account_name ?? ''}</td><td>${m.bsb ?? ''}</td><td>${m.bank_account_number ?? ''}</td>
      <td>${m.banking_verified ? html`${badge('approved')}<br><span class="muted">${(m.banking_verification_method ?? '').replace(/_/g, ' ')}, ${m.verifier ?? ''}, ${auTime(m.banking_verified_at)}</span>`
        : m.bsb ? badge('pending') : html`<span class="muted">no details</span>`}</td><td>${m.funds ?? ''}</td></tr>`), 'No managers yet.')}`));
});

async function managerOptions(c: { get: (k: 'deps') => Env['Variables']['deps'] }) {
  return (await c.get('deps').pool.query<{ id: string; legal_name: string }>('SELECT id, legal_name FROM manager ORDER BY legal_name')).rows;
}

registryRoutes.get('/registry/new/manager', (c) => c.html(form('New manager', '/registry/new/manager', html`
  <label>Legal name</label><input name="legalName" required size="40"><label>ABN</label><input name="abn" size="20">${bankFields()}
  <p class="muted">Bank details start unverified; verify them separately before any fee is paid.</p>`, c.get('user'))));
registryRoutes.post('/registry/new/manager', async (c) => {
  const b = await c.req.parseBody();
  const bank = bankFrom(b);
  return propose(c, { kind: 'create_manager', legalName: str(b.legalName), ...(str(b.abn) ? { abn: str(b.abn) } : {}), ...(bank ? { bank } : {}) });
});

registryRoutes.get('/registry/new/manager-update', async (c) => {
  const managers = await managerOptions(c);
  return c.html(form('Update a manager', '/registry/new/manager-update', html`
    <label>Manager</label><select name="managerId">${managers.map((m) => html`<option value="${m.id}">${m.legal_name}</option>`)}</select>
    ${bankFields()}<p class="muted">Changing bank details clears verification.</p>`, c.get('user')));
});
registryRoutes.post('/registry/new/manager-update', async (c) => {
  const b = await c.req.parseBody();
  const bank = bankFrom(b);
  return propose(c, { kind: 'update_manager', managerId: str(b.managerId), ...(bank ? { bank } : {}) });
});

registryRoutes.get('/registry/new/manager-verify', async (c) => {
  const managers = await managerOptions(c);
  return c.html(form("Verify a manager's bank details", '/registry/new/manager-verify', html`
    <label>Manager</label><select name="managerId">${managers.map((m) => html`<option value="${m.id}">${m.legal_name}</option>`)}</select>
    <label>How were they verified?</label><select name="method"><option value="phone_callback">Phone call-back</option>
      <option value="signed_form">Signed form</option><option value="bank_letter">Bank letter</option><option value="portal">Portal</option></select>`, c.get('user')));
});
registryRoutes.post('/registry/new/manager-verify', async (c) => {
  const b = await c.req.parseBody();
  return propose(c, { kind: 'verify_manager_banking', managerId: str(b.managerId), method: str(b.method) as 'phone_callback' });
});

registryRoutes.get('/registry/new/fund-manager', async (c) => {
  const managers = await managerOptions(c);
  const funds = (await c.get('deps').pool.query<{ id: string; name: string }>('SELECT id, name FROM fund ORDER BY name')).rows;
  const fundId = c.req.query('fund');
  return c.html(form('Assign a manager to a fund', '/registry/new/fund-manager', html`
    <label>Fund</label><select name="fundId">${funds.map((f) => html`<option value="${f.id}" ${f.id === fundId ? 'selected' : ''}>${f.name}</option>`)}</select>
    <label>Manager</label><select name="managerId">${managers.map((m) => html`<option value="${m.id}">${m.legal_name}</option>`)}</select>`, c.get('user')));
});
registryRoutes.post('/registry/new/fund-manager', async (c) => {
  const b = await c.req.parseBody();
  return propose(c, { kind: 'set_fund_manager', fundId: str(b.fundId), managerId: str(b.managerId) });
});

// --- Investors list -----------------------------------------------------------------------------------
registryRoutes.get('/investors', async (c) => {
  const { rows } = await c.get('deps').pool.query<{
    investor: string; legal_name: string; kyc_status: string; bank_account_name: string | null; bsb: string | null; bank_account_number: string | null;
    banking_verified: boolean; banking_verification_method: string | null; banking_verified_at: Date | null; verifier: string | null; created_at: Date;
  }>(`SELECT i.name AS investor, ie.legal_name, ie.kyc_status, ie.bank_account_name, ie.bsb, ie.bank_account_number,
             ie.banking_verified, ie.banking_verification_method, ie.banking_verified_at, u.name AS verifier, ie.created_at
      FROM investor_entity ie JOIN investor i ON i.id = ie.investor_id LEFT JOIN app_user u ON u.id = ie.banking_verified_by
      ORDER BY i.name, ie.legal_name`);
  return c.html(layout(c.get('user'), 'Investors', html`
    <p><a href="/registry/new/investor">New investor</a> · <a href="/registry/new/entity-update">Update KYC / bank</a> · <a href="/registry/new/verify-banking">Verify bank details</a></p>
    ${table(['Investor', 'Legal entity', 'KYC', 'Bank account name', 'BSB', 'Account number', 'Bank verified', 'Added'], rows.map((r) => html`<tr><td>${r.investor}</td><td>${r.legal_name}</td>
      <td>${badge(r.kyc_status)}</td><td>${r.bank_account_name ?? ''}</td><td>${r.bsb ?? ''}</td><td>${r.bank_account_number ?? ''}</td>
      <td>${r.banking_verified ? html`${badge('approved')}<br><span class="muted">${(r.banking_verification_method ?? '').replace(/_/g, ' ')}, ${r.verifier ?? ''}, ${auTime(r.banking_verified_at)}</span>`
        : r.bsb ? badge('pending') : html`<span class="muted">no details</span>`}</td><td>${au(r.created_at)}</td></tr>`))}`));
});
