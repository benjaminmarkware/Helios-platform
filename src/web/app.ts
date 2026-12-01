import { Hono } from 'hono';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { html } from 'hono/html';
import { HTTPException } from 'hono/http-exception';
import { isRefusal } from '../db/actor.js';
import { ledgerRoutes } from './routes/ledger.js';
import { fundRoutes } from './routes/funds.js';
import { registryRoutes } from './routes/registry.js';
import { auTime, aud, badge, layout, table, type AppDeps, type Env, type User } from './ui.js';

const COOKIE = 'helios_user';


/**
 * The admin interface. Plain server-rendered pages over the same domain functions the tests use, so every
 * rule (maker-checker, balancing, locked periods, audit) applies exactly as it does in code.
 *
 * Sign-in is LOCAL TEST MODE ONLY: pick a test user from a list. It must never be reachable from the internet;
 * see src/web/server.ts, which refuses to start in production and listens on 127.0.0.1 only.
 */
export function createApp(deps: AppDeps, opts: { signIn: 'local-test-users' }): Hono<Env> {
  if (opts.signIn !== 'local-test-users') throw new Error('Only local test sign-in exists yet.');
  const app = new Hono<Env>();

  // Refuse cross-site form posts.
  app.use('*', csrf());
  app.use('*', async (c, next) => { c.set('deps', deps); await next(); });

  app.get('/login', async (c) => {
    const users = (await deps.pool.query<User>('SELECT id, name, email FROM app_user ORDER BY name')).rows;
    return c.html(layout(null, 'Sign in (local test mode)', html`
      <p class="muted">Choose a test user. Maker-checker means the person who prepares something cannot approve it, so use two users to run a full process.</p>
      <form method="post" action="/login" class="stack card">
        <label>Test user</label>
        <select name="userId">${users.map((u) => html`<option value="${u.id}">${u.name} (${u.email})</option>`)}</select>
        <p><button class="primary">Sign in</button></p>
      </form>`));
  });

  app.post('/login', async (c) => {
    const { userId } = await c.req.parseBody();
    const ok = await deps.pool.query('SELECT 1 FROM app_user WHERE id = $1', [String(userId)]);
    if (!ok.rowCount) return c.redirect('/login');
    await setSignedCookie(c, COOKIE, String(userId), deps.cookieSecret, { httpOnly: true, sameSite: 'Strict', path: '/' });
    return c.redirect('/');
  });

  app.post('/logout', (c) => { deleteCookie(c, COOKIE, { path: '/' }); return c.redirect('/login'); });

  // Everything else needs a signed-in user.
  app.use('*', async (c, next) => {
    const id = await getSignedCookie(c, deps.cookieSecret, COOKIE);
    const user = id ? (await deps.pool.query<User>('SELECT id, name, email FROM app_user WHERE id = $1', [id])).rows[0] : undefined;
    if (!user) return c.redirect('/login');
    c.set('user', user);
    await next();
  });

  app.get('/', async (c) => {
    const me = c.get('user');
    const items = await workQueue(deps, me.id);
    const mine = items.filter((i) => i.preparedById === me.id);
    const theirs = items.filter((i) => i.preparedById !== me.id);
    const row = (i: QueueItem, canDecide: boolean) => html`<tr>
      <td>${i.kind}</td><td><a href="${i.link}">${i.summary}</a></td><td>${i.preparedBy}</td><td>${auTime(i.preparedAt)}</td>
      <td>${canDecide ? html`<a href="${i.link}"><button class="primary">Review</button></a>` : badge('pending')}</td></tr>`;
    return c.html(layout(me, 'Work queue', html`
      <h2>Waiting for you to approve (${theirs.length})</h2>
      ${table(['Type', 'What', 'Prepared by', 'When', ''], theirs.map((i) => row(i, true)), 'Nothing is waiting for your approval.')}
      <h2>You prepared, waiting for someone else (${mine.length})</h2>
      ${table(['Type', 'What', 'Prepared by', 'When', ''], mine.map((i) => row(i, false)), 'Nothing you prepared is waiting.')}
      <p class="muted">Approvals happen on each item's review page, which shows everything being approved. You cannot approve anything you prepared.</p>`));
  });

  app.get('/refusals', async (c) => {
    const { rows } = await deps.pool.query<{ occurred_at: Date; name: string; action: string | null; reason: string }>(
      `SELECT r.occurred_at, u.name, r.action, r.reason FROM control_refusal r JOIN app_user u ON u.id = r.actor_id
       ORDER BY r.occurred_at DESC LIMIT 200`);
    return c.html(layout(c.get('user'), 'Refused actions', html`
      <p class="muted">Every action a control refused: who tried, what, when and the reason they were shown. Nothing refused was saved; this record cannot be edited.</p>
      ${table(['When', 'Who', 'Action', 'Reason'], rows.map((r) => html`<tr><td>${auTime(r.occurred_at)}</td><td>${r.name}</td><td>${r.action ?? ''}</td>
        <td style="white-space:pre-line">${r.reason}</td></tr>`), 'No refused actions.')}`));
  });

  app.route('/', registryRoutes);
  app.route('/', fundRoutes);
  app.route('/', ledgerRoutes);

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse(); // e.g. 403 for a cross-site form post
    const user = c.get('user') ?? null;
    // Control refusals are written for the user; anything else is a bug.
    const known = isRefusal(err);
    if (!known) console.error(err);
    return c.html(layout(user, 'That did not go through', html`
      <div class="err">${known ? err.message : 'Something went wrong. Nothing was saved. The details are in the server log.'}</div>
      <p class="muted">Nothing was saved: each action is all-or-nothing.</p>
      <p><a href="javascript:history.back()">Go back</a></p>`), known ? 400 : 500);
  });

  return app;
}

interface QueueItem {
  kind: string; summary: string; link: string; preparedById: string; preparedBy: string; preparedAt: Date;
}

async function workQueue(deps: AppDeps, _me: string): Promise<QueueItem[]> {
  const { rows } = await deps.pool.query<{
    kind: string; id: string; summary: string; prepared_by: string; preparer: string; prepared_at: Date; extra: string | null;
  }>(`
    SELECT 'Registry change' AS kind, cr.id, cr.summary, cr.prepared_by, u.name AS preparer, cr.prepared_at, NULL AS extra
      FROM change_request cr JOIN app_user u ON u.id = cr.prepared_by WHERE cr.status = 'pending'
    UNION ALL
    SELECT CASE fe.event_type WHEN 'capital_call' THEN 'Capital call' ELSE 'Distribution' END, fe.id,
           f.name || ' — ' || coalesce(fe.description, '') || ' (' || to_char(fe.event_date, 'DD/MM/YYYY') || ')',
           fe.prepared_by, u.name, fe.created_at, NULL
      FROM fund_event fe JOIN fund f ON f.id = fe.fund_id JOIN app_user u ON u.id = fe.prepared_by WHERE fe.status = 'pending_approval'
    UNION ALL
    SELECT 'Call receipts', b.id,
           count(r.id) || ' receipt(s) totalling ' || sum(r.amount_cents)::text, b.prepared_by, u.name, b.prepared_at, NULL
      FROM receipt_batch b JOIN call_receipt r ON r.batch_id = b.id JOIN app_user u ON u.id = b.prepared_by
      WHERE b.status = 'requested' GROUP BY b.id, u.name
    UNION ALL
    SELECT 'Distribution payment', pb.id,
           coalesce(fe.description, 'Distribution') || ' — pay on ' || to_char(pb.payment_date, 'DD/MM/YYYY'),
           pb.requested_by, u.name, pb.requested_at, pb.fund_event_id::text
      FROM payment_batch pb JOIN fund_event fe ON fe.id = pb.fund_event_id JOIN app_user u ON u.id = pb.requested_by
      WHERE pb.status = 'requested'
    UNION ALL
    SELECT 'Ledger request', lr.id, v.code || ': ' || lr.summary, lr.prepared_by, u.name, lr.prepared_at, lr.vehicle_id::text
      FROM ledger_request lr JOIN vehicle v ON v.id = lr.vehicle_id JOIN app_user u ON u.id = lr.prepared_by WHERE lr.status = 'requested'
    UNION ALL
    SELECT 'Management fee run', r.id, f.name || ': quarter starting ' || to_char(r.quarter_start, 'DD/MM/YYYY'), r.prepared_by, u.name, r.prepared_at, NULL
      FROM fee_run r JOIN fund f ON f.id = r.fund_id JOIN app_user u ON u.id = r.prepared_by WHERE r.status = 'prepared'
    UNION ALL
    SELECT 'Manager payment', mp.id, f.name || ': pay ' || m.legal_name || ' on ' || to_char(mp.payment_date, 'DD/MM/YYYY'), mp.prepared_by, u.name, mp.prepared_at, NULL
      FROM manager_payment mp JOIN fund f ON f.id = mp.fund_id JOIN manager m ON m.id = mp.manager_id JOIN app_user u ON u.id = mp.prepared_by WHERE mp.status = 'requested'
    UNION ALL
    SELECT 'Fee run reversal', rv.id, f.name || ': reverse the fee run for the quarter starting ' || to_char(r.quarter_start, 'DD/MM/YYYY'), rv.prepared_by, u.name, rv.prepared_at, NULL
      FROM fee_run_reversal rv JOIN fee_run r ON r.id = rv.fee_run_id JOIN fund f ON f.id = r.fund_id JOIN app_user u ON u.id = rv.prepared_by WHERE rv.status = 'requested'
    UNION ALL
    SELECT 'Fee offset', o.id, f.name || ': ' || o.fee_type || ' fee from ' || o.company || ' (' || v.code || ')', o.prepared_by, u.name, o.prepared_at, NULL
      FROM offsettable_fee o JOIN fund f ON f.id = o.fund_id JOIN vehicle v ON v.id = o.vehicle_id JOIN app_user u ON u.id = o.prepared_by
      WHERE o.status = 'requested'
    UNION ALL
    SELECT 'Quarter-end close', pc.id, v.code || ': close period ending ' || to_char(p.end_date, 'DD/MM/YYYY'),
           pc.prepared_by, u.name, pc.prepared_at, NULL
      FROM period_close pc JOIN period p ON p.id = pc.period_id JOIN vehicle v ON v.id = p.vehicle_id
      JOIN app_user u ON u.id = pc.prepared_by WHERE pc.status = 'prepared'
    ORDER BY prepared_at`);
  return rows.map((r) => {
    const base = { kind: r.kind, preparedById: r.prepared_by, preparedBy: r.preparer, preparedAt: r.prepared_at };
    switch (r.kind) {
      case 'Registry change':
        return { ...base, summary: r.summary, link: `/registry/${r.id}` };
      case 'Call receipts': {
        const [n, , , total] = r.summary.split(' ');
        return { ...base, summary: `${n} receipt(s) totalling ${aud(total!)}`, link: `/receipts/${r.id}` };
      }
      case 'Distribution payment':
        return { ...base, summary: r.summary, link: `/payments/${r.id}` };
      case 'Ledger request':
        return { ...base, summary: r.summary, link: `/ledger-requests/${r.id}` };
      case 'Management fee run':
        return { ...base, summary: r.summary, link: `/fee-runs/${r.id}` };
      case 'Manager payment':
        return { ...base, summary: r.summary, link: `/manager-payments/${r.id}` };
      case 'Fee run reversal':
        return { ...base, summary: r.summary, link: `/fee-run-reversals/${r.id}` };
      case 'Fee offset':
        return { ...base, summary: r.summary, link: `/offsets/${r.id}` };
      case 'Quarter-end close':
        return { ...base, summary: r.summary, link: `/closes/${r.id}` };
      default: // capital call / distribution
        return { ...base, summary: r.summary, link: `/events/${r.id}` };
    }
  });
}

