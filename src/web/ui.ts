import { html, raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import type pg from 'pg';
import type { DocumentStore } from '../documents/store.js';
import { formatAud, parseDollars, type Cents } from '../money.js';

export type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export interface User { id: string; name: string; email: string }

export interface AppDeps {
  pool: pg.Pool;
  store: DocumentStore;
  /** Signs cookies. A fresh random value per start in local mode. */
  cookieSecret: string;
}

export type Env = { Variables: { user: User; deps: AppDeps } };

/** dd/mm/yyyy from an ISO date (or a Date). */
export function au(d: string | Date | null | undefined): string {
  if (!d) return '';
  const iso = typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

export function auTime(d: Date | string | null | undefined): string {
  if (!d) return '';
  return new Date(d).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'short', timeStyle: 'short' });
}

export const aud = (c: Cents | string | number | null | undefined) => (c === null || c === undefined ? '' : formatAud(BigInt(c)));

/** Dollars text from a form into cents; blank is zero. */
export function dollarsField(v: unknown, label: string): Cents {
  const s = String(v ?? '').trim();
  if (!s) return 0n;
  try { return parseDollars(s); } catch { throw new UserError(`${label}: "${s}" is not a valid dollar amount (use e.g. 1,250,000.00).`); }
}

/** A problem with what the user entered, shown back to them. */
export class UserError extends Error {
  constructor(message: string) { super(message); this.name = 'UserError'; }
}

export const STATUS_TONE: Record<string, string> = {
  draft: 'grey', pending: 'amber', pending_approval: 'amber', requested: 'amber', prepared: 'amber', closing: 'amber',
  approved: 'green', posted: 'green', met: 'green', passed: 'green', overdue: 'red', missed: 'red', failed: 'red', due: 'amber', paid: 'green', active: 'green', open: 'green', locked: 'blue',
  rejected: 'red', cancelled: 'red',
};
export const badge = (s: string) => html`<span class="badge ${STATUS_TONE[s] ?? 'grey'}">${s.replace(/_/g, ' ')}</span>`;

export function layout(user: User | null, title: string, body: Html): Html {
  return html`<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Helios</title>
<style>${raw(CSS)}</style></head>
<body>
<header>
  <a class="brand" href="/">Helios</a>
  ${user ? html`<nav><a href="/">Work queue</a><a href="/funds">Funds</a><a href="/registry">Registry</a><a href="/investors">Investors</a><a href="/refusals">Refused actions</a></nav>
  <form method="post" action="/logout" class="who"><span>${user.name}</span><button class="link">Sign out</button></form>` : ''}
</header>
<div class="banner">Local test mode · test data only · not for real investor data</div>
<main><h1>${title}</h1>${body}</main>
</body></html>`;
}

export const table = (head: string[], rows: Html[], empty = 'Nothing here yet.') => rows.length
  ? html`<table><thead><tr>${head.map((h) => html`<th class="${/amount|balance|commit|undrawn|called|received|outstanding|debit|credit|total|capital|net/i.test(h) ? 'num' : ''}">${h}</th>`)}</tr></thead><tbody>${rows}</tbody></table>`
  : html`<p class="muted">${empty}</p>`;

export const postButton = (action: string, label: string, opts: { tone?: 'primary' | 'danger'; confirm?: string } = {}) =>
  html`<form method="post" action="${action}" class="inline"${opts.confirm ? raw(` onsubmit="return confirm('${opts.confirm.replace(/'/g, '')}')"`) : ''}><button class="${opts.tone ?? ''}">${label}</button></form>`;

export const rejectForm = (action: string) =>
  html`<form method="post" action="${action}" class="inline reject"><input name="reason" placeholder="Reason for rejecting" required><button class="danger">Reject</button></form>`;

const CSS = `
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#1d2433;background:#f6f7f9}
header{display:flex;align-items:center;gap:24px;padding:10px 24px;background:#14213d;color:#fff}
header a{color:#fff;text-decoration:none}.brand{font-weight:700;font-size:17px}nav{display:flex;gap:18px;flex:1}
.who{display:flex;gap:10px;align-items:center;margin:0}.who .link{color:#cfd8ea}
.banner{background:#fff4d6;color:#7a5a00;padding:4px 24px;font-size:12px}
main{max-width:1180px;margin:0 auto;padding:16px 24px 60px}h1{font-size:22px;margin:8px 0 16px}h2{font-size:16px;margin:28px 0 8px}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #e1e4ea;margin:6px 0 12px}
th,td{padding:6px 10px;border-bottom:1px solid #eef0f4;text-align:left;vertical-align:top}th{background:#f0f2f6;font-weight:600;font-size:12px;color:#4a5468}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}tr.total td{font-weight:600;border-top:2px solid #c9ced8}
.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;background:#e8eaef}
.badge.green{background:#dcf3e3;color:#16632f}.badge.amber{background:#fdeccc;color:#7a4b00}.badge.red{background:#fadcdc;color:#8c1d1d}.badge.blue{background:#dde8fb;color:#1e4c9a}
.card{background:#fff;border:1px solid #e1e4ea;padding:14px 16px;margin:10px 0}
form.inline{display:inline-flex;gap:6px;margin:0 6px 0 0}form.stack label{display:block;margin:8px 0 2px;font-weight:600;font-size:12px;color:#4a5468}
input,select,textarea{font:inherit;padding:5px 7px;border:1px solid #c5cbd6;border-radius:4px;background:#fff}input.num{text-align:right;width:140px}
button{font:inherit;padding:5px 12px;border:1px solid #9aa3b5;border-radius:4px;background:#fff;cursor:pointer}
button.primary{background:#14213d;color:#fff;border-color:#14213d}button.danger{border-color:#b33;color:#b33}button.link{border:0;background:none;padding:0;text-decoration:underline}
.muted{color:#6b7385}.err{background:#fde8e8;border:1px solid #f0b4b4;color:#7d1a1a;padding:12px 14px}.ok{background:#e4f5ea;border:1px solid #a9dcb9;padding:10px 14px}
.warn{background:#fff6e0;border:1px solid #f0d79a;padding:10px 14px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
a{color:#1e4c9a}.actions{margin:10px 0;display:flex;flex-wrap:wrap;gap:6px;align-items:center}.reject input{width:200px}
`;
