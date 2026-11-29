import type pg from 'pg';
import PDFDocument from 'pdfkit';
import { withActor, logRefusals } from '../db/actor.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';
import { FundEventError } from '../events/fund-events.js';
import { sha256, type DocumentStore } from './store.js';

/** Everything printed on one investor's capital call notice — all read from posted records. */
export interface CallNoticeData {
  commitmentId: string;
  investorLegalName: string;
  fundName: string;
  eventId: string;
  callDate: string;
  dueDate: string | null;
  description: string | null;
  commitmentCents: Cents;
  undrawnBeforeCents: Cents;
  undrawnAfterCents: Cents;
  totalCents: Cents;
  vehicles: Array<{
    vehicleCode: string;
    vehicleName: string;
    amountCents: Cents;
    purposes: Array<{ purpose: string; amountCents: Cents }>;
    payment: { accountName: string; bsb: string; accountNumber: string; reference: string };
  }>;
}

const PURPOSE_LABEL: Record<string, string> = {
  investment: 'Investments',
  management_fee: 'Management fees',
  expenses: 'Fund expenses',
  other: 'Other',
};

/** en-AU date, DD/MM/YYYY. */
export const auDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** Assembles notice data for every investor in a POSTED capital call. Refuses if any payment details are missing. */
export async function buildCallNotices(db: pg.Pool | pg.PoolClient, eventId: string): Promise<CallNoticeData[]> {
  const ev = (await db.query<{
    id: string; status: string; event_type: string; event_date: string; due_date: string | null;
    description: string | null; fund_name: string;
  }>(
    `SELECT fe.id, fe.status, fe.event_type, to_char(fe.event_date, 'YYYY-MM-DD') AS event_date,
            to_char(fe.due_date, 'YYYY-MM-DD') AS due_date, fe.description, f.name AS fund_name
     FROM fund_event fe JOIN fund f ON f.id = fe.fund_id WHERE fe.id = $1`, [eventId])).rows[0];
  if (!ev) throw new FundEventError('not_found', 'Fund event not found.');
  if (ev.event_type !== 'capital_call' || ev.status !== 'posted') {
    throw new FundEventError('invalid_state', 'Notices can only be issued for a posted capital call.');
  }

  const rows = (await db.query<{
    commitment_id: string; legal_name: string; commitment_cents: string; undrawn_before_cents: string;
    line_cents: string; code: string; vehicle_name: string; bank_account_name: string | null; bsb: string | null;
    bank_account_number: string | null; purpose: string; purpose_cents: string;
  }>(
    `SELECT cm.id AS commitment_id, ie.legal_name, cm.amount_cents::text AS commitment_cents,
            il.undrawn_before_cents::text, il.amount_cents::text AS line_cents,
            v.code, v.name AS vehicle_name, v.bank_account_name, v.bsb, v.bank_account_number,
            la.purpose, la.amount_cents::text AS purpose_cents
     FROM investor_line il
     JOIN event_component ec ON ec.id = il.component_id
     JOIN vehicle v ON v.id = ec.vehicle_id
     JOIN position p ON p.id = il.position_id
     JOIN commitment cm ON cm.id = p.commitment_id
     JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     JOIN investor_line_amount la ON la.investor_line_id = il.id
     WHERE ec.fund_event_id = $1
     ORDER BY ie.legal_name, cm.id, v.code, la.purpose`, [eventId])).rows;

  const missingBank = [...new Set(rows.filter((r) => !r.bsb || !r.bank_account_number || !r.bank_account_name).map((r) => r.code))];
  if (missingBank.length) {
    throw new FundEventError('invalid_state', `Notices cannot be issued: no bank details on file for vehicle ${missingBank.join(', ')}.`);
  }

  const notices = new Map<string, CallNoticeData>();
  for (const r of rows) {
    let n = notices.get(r.commitment_id);
    if (!n) {
      n = {
        commitmentId: r.commitment_id, investorLegalName: r.legal_name, fundName: ev.fund_name, eventId: ev.id,
        callDate: ev.event_date, dueDate: ev.due_date, description: ev.description,
        commitmentCents: BigInt(r.commitment_cents), undrawnBeforeCents: BigInt(r.undrawn_before_cents),
        undrawnAfterCents: 0n, totalCents: 0n, vehicles: [],
      };
      notices.set(r.commitment_id, n);
    }
    let v = n.vehicles.find((x) => x.vehicleCode === r.code);
    if (!v) {
      v = {
        vehicleCode: r.code, vehicleName: r.vehicle_name, amountCents: BigInt(r.line_cents), purposes: [],
        payment: {
          accountName: r.bank_account_name!, bsb: r.bsb!, accountNumber: r.bank_account_number!,
          reference: `${ev.id.slice(0, 8).toUpperCase()}-${r.commitment_id.slice(0, 6).toUpperCase()}`,
        },
      };
      n.vehicles.push(v);
      n.totalCents += v.amountCents;
      // Vehicles are posted in code order, so the first vehicle's "before" is the undrawn before the whole call.
      if (n.vehicles.length === 1) n.undrawnBeforeCents = BigInt(r.undrawn_before_cents);
    }
    v.purposes.push({ purpose: r.purpose, amountCents: BigInt(r.purpose_cents) });
  }
  for (const n of notices.values()) n.undrawnAfterCents = n.undrawnBeforeCents - n.totalCents;
  return [...notices.values()];
}

/** Renders one notice as a PDF. Deterministic for the same data. */
export function renderCallNoticePdf(n: CallNoticeData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', margin: 56,
      info: { Title: `Capital Call Notice - ${n.fundName}`, Author: 'Helios', CreationDate: new Date(`${n.callDate}T00:00:00Z`) },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const right = (text: string, y?: number) => doc.text(text, 56, y, { width: 483, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(18).text('Capital Call Notice');
    doc.moveDown(0.3).font('Helvetica').fontSize(11).text(n.fundName);
    doc.moveDown();
    doc.fontSize(10)
      .text(`To: ${n.investorLegalName}`)
      .text(`Notice date: ${auDate(n.callDate)}`)
      .text(`Payment due: ${n.dueDate ? auDate(n.dueDate) : 'On receipt'}`);
    if (n.description) doc.text(`Purpose: ${n.description}`);
    doc.moveDown();

    doc.font('Helvetica-Bold').fontSize(12).text('Amount called');
    doc.moveDown(0.4).fontSize(10);
    for (const v of n.vehicles) {
      const y = doc.y;
      doc.font('Helvetica-Bold').text(v.vehicleName, 56, y);
      right(formatAud(v.amountCents), y);
      doc.font('Helvetica');
      for (const p of v.purposes) {
        const py = doc.y;
        doc.text(`    ${PURPOSE_LABEL[p.purpose] ?? p.purpose}`, 56, py);
        right(formatAud(p.amountCents), py);
      }
      doc.moveDown(0.4);
    }
    const ty = doc.y;
    doc.font('Helvetica-Bold').text('Total payable', 56, ty);
    right(formatAud(n.totalCents), ty);
    doc.moveDown();

    doc.font('Helvetica-Bold').fontSize(12).text('Your commitment');
    doc.moveDown(0.4).font('Helvetica').fontSize(10);
    for (const [label, cents] of [
      ['Total commitment', n.commitmentCents],
      ['Undrawn before this call', n.undrawnBeforeCents],
      ['This call', n.totalCents],
      ['Undrawn after this call', n.undrawnAfterCents],
    ] as const) {
      const y = doc.y;
      doc.text(label, 56, y);
      right(formatAud(cents), y);
    }
    doc.moveDown();

    doc.font('Helvetica-Bold').fontSize(12).text('Payment instructions');
    doc.moveDown(0.4).font('Helvetica').fontSize(10)
      .text('Please pay each amount to the account of the vehicle it is called for, quoting the reference.');
    for (const v of n.vehicles) {
      doc.moveDown(0.4).font('Helvetica-Bold').text(`${v.vehicleName}: ${formatAud(v.amountCents)}`).font('Helvetica')
        .text(`Account name: ${v.payment.accountName}`)
        .text(`BSB: ${v.payment.bsb}    Account number: ${v.payment.accountNumber}`)
        .text(`Reference: ${v.payment.reference}`);
    }
    doc.moveDown().fontSize(8).fillColor('#555555')
      .text('Before paying, confirm these bank details by phone with the fund administrator using a number you already hold. ' +
        'We will never change payment details by email.');
    doc.end();
  });
}

export interface IssuedNotice {
  documentId: string;
  commitmentId: string;
  storageKey: string;
  sha256: string;
  totalCents: Cents;
}

/**
 * Issues one notice per investor for a posted call: renders, stores (write-once) and records each document
 * with its SHA-256 hash. Refuses to issue twice for the same investor and event.
 */
export async function issueCallNotices(
  pool: pg.Pool,
  args: { actor: string; eventId: string; store: DocumentStore },
): Promise<IssuedNotice[]> {
  return logRefusals(pool, args.actor, 'issueCallNotices', async () => {
    const notices = await buildCallNotices(pool, args.eventId);
    const already = await pool.query(
      "SELECT 1 FROM document WHERE document_type = 'call_notice' AND fund_event_id = $1 LIMIT 1", [args.eventId]);
    if (already.rowCount) throw new FundEventError('invalid_state', 'Notices have already been issued for this call.');

    const rendered = await Promise.all(notices.map(async (n) => {
      const bytes = await renderCallNoticePdf(n);
      return { n, bytes, key: `call-notices/${args.eventId}/${n.commitmentId}.pdf`, hash: sha256(bytes) };
    }));
    for (const r of rendered) await args.store.put(r.key, r.bytes);

    return withActor(pool, args.actor, async (c) => {
      const issued: IssuedNotice[] = [];
      for (const r of rendered) {
        const id = (await c.query<{ id: string }>(
          `INSERT INTO document (document_type, commitment_id, fund_event_id, storage_key, sha256, issued_by)
           VALUES ('call_notice', $1, $2, $3, $4, $5) RETURNING id`,
          [r.n.commitmentId, args.eventId, r.key, r.hash, args.actor])).rows[0]!.id;
        issued.push({ documentId: id, commitmentId: r.n.commitmentId, storageKey: r.key, sha256: r.hash, totalCents: r.n.totalCents });
      }
      return issued;
    });
  });
}
