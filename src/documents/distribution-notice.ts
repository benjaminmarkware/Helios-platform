import type pg from 'pg';
import PDFDocument from 'pdfkit';
import { withActor, logRefusals } from '../db/actor.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';
import { FundEventError } from '../events/fund-events.js';
import { auDate } from './call-notice.js';
import { sha256, type DocumentStore } from './store.js';

export interface DistributionNoticeData {
  commitmentId: string;
  investorLegalName: string;
  fundName: string;
  eventId: string;
  distributionDate: string;
  description: string | null;
  totalCents: Cents;
  recallableCents: Cents;
  undrawnBeforeCents: Cents;
  undrawnAfterCents: Cents;
  bankAccountLast4: string | null;
  vehicles: Array<{
    vehicleName: string;
    amountCents: Cents;
    types: Array<{ purpose: string; amountCents: Cents; recallableCents: Cents }>;
  }>;
}

const TYPE_LABEL: Record<string, string> = {
  return_of_capital: 'Return of capital',
  income: 'Income',
  realised_gain: 'Realised gains',
};

export async function buildDistributionNotices(db: pg.Pool | pg.PoolClient, eventId: string): Promise<DistributionNoticeData[]> {
  const ev = (await db.query<{ status: string; event_type: string; event_date: string; description: string | null; fund_name: string }>(
    `SELECT fe.status, fe.event_type, to_char(fe.event_date, 'YYYY-MM-DD') AS event_date, fe.description, f.name AS fund_name
     FROM fund_event fe JOIN fund f ON f.id = fe.fund_id WHERE fe.id = $1`, [eventId])).rows[0];
  if (!ev) throw new FundEventError('not_found', 'Fund event not found.');
  if (ev.event_type !== 'distribution' || ev.status !== 'posted') {
    throw new FundEventError('invalid_state', 'Notices can only be issued for a posted distribution.');
  }
  const rows = (await db.query<{
    commitment_id: string; legal_name: string; bank_account_number: string | null; banking_verified: boolean; undrawn_before_cents: string;
    vehicle_name: string; code: string; line_cents: string; purpose: string; purpose_cents: string; recallable_cents: string;
  }>(
    `SELECT cm.id AS commitment_id, ie.legal_name, ie.bank_account_number, ie.banking_verified, il.undrawn_before_cents::text,
            v.name AS vehicle_name, v.code, il.amount_cents::text AS line_cents,
            la.purpose, la.amount_cents::text AS purpose_cents, la.recallable_cents::text
     FROM investor_line il
     JOIN event_component ec ON ec.id = il.component_id
     JOIN vehicle v ON v.id = ec.vehicle_id
     JOIN position p ON p.id = il.position_id
     JOIN commitment cm ON cm.id = p.commitment_id
     JOIN investor_entity ie ON ie.id = cm.investor_entity_id
     JOIN investor_line_amount la ON la.investor_line_id = il.id
     WHERE ec.fund_event_id = $1
     ORDER BY ie.legal_name, cm.id, v.code, la.purpose`, [eventId])).rows;

  const out = new Map<string, DistributionNoticeData>();
  for (const r of rows) {
    let n = out.get(r.commitment_id);
    if (!n) {
      n = {
        commitmentId: r.commitment_id, investorLegalName: r.legal_name, fundName: ev.fund_name, eventId,
        distributionDate: ev.event_date, description: ev.description, totalCents: 0n, recallableCents: 0n,
        undrawnBeforeCents: BigInt(r.undrawn_before_cents), undrawnAfterCents: 0n,
        // Only a VERIFIED account is ever named on a notice.
        bankAccountLast4: r.banking_verified && r.bank_account_number ? r.bank_account_number.slice(-4) : null, vehicles: [],
      };
      out.set(r.commitment_id, n);
    }
    let v = n.vehicles.find((x) => x.vehicleName === r.vehicle_name);
    if (!v) {
      v = { vehicleName: r.vehicle_name, amountCents: BigInt(r.line_cents), types: [] };
      n.vehicles.push(v);
      n.totalCents += v.amountCents;
    }
    v.types.push({ purpose: r.purpose, amountCents: BigInt(r.purpose_cents), recallableCents: BigInt(r.recallable_cents) });
    n.recallableCents += BigInt(r.recallable_cents);
  }
  for (const n of out.values()) n.undrawnAfterCents = n.undrawnBeforeCents + n.recallableCents;
  return [...out.values()];
}

export function renderDistributionNoticePdf(n: DistributionNoticeData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', margin: 56,
      info: { Title: `Distribution Notice - ${n.fundName}`, Author: 'Helios', CreationDate: new Date(`${n.distributionDate}T00:00:00Z`) },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const row = (label: string, amount: string, bold = false) => {
      const y = doc.y;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').text(label, 56, y);
      doc.text(amount, 56, y, { width: 483, align: 'right' });
    };

    doc.font('Helvetica-Bold').fontSize(18).text('Distribution Notice');
    doc.moveDown(0.3).font('Helvetica').fontSize(11).text(n.fundName);
    doc.moveDown().fontSize(10).text(`To: ${n.investorLegalName}`).text(`Distribution date: ${auDate(n.distributionDate)}`);
    if (n.description) doc.text(`Description: ${n.description}`);
    doc.moveDown().font('Helvetica-Bold').fontSize(12).text('Your distribution');
    doc.moveDown(0.4).fontSize(10);
    for (const v of n.vehicles) {
      row(v.vehicleName, formatAud(v.amountCents), true);
      for (const t of v.types) {
        row(`    ${TYPE_LABEL[t.purpose] ?? t.purpose}`, formatAud(t.amountCents));
        if (t.recallableCents) row('        of which recallable', formatAud(t.recallableCents));
      }
      doc.moveDown(0.4);
    }
    row('Total distribution', formatAud(n.totalCents), true);
    doc.moveDown();
    if (n.recallableCents) {
      doc.font('Helvetica-Bold').fontSize(12).text('Recallable amount');
      doc.moveDown(0.4).fontSize(10);
      row('Undrawn commitment before this distribution', formatAud(n.undrawnBeforeCents));
      row('Recallable amount added back', formatAud(n.recallableCents));
      row('Undrawn commitment after this distribution', formatAud(n.undrawnAfterCents), true);
      doc.moveDown(0.4).font('Helvetica').fontSize(9)
        .text('The recallable amount may be called again under the fund documents and is added back to your undrawn commitment.');
      doc.moveDown();
    }
    doc.font('Helvetica-Bold').fontSize(12).text('Payment');
    doc.moveDown(0.4).font('Helvetica').fontSize(10).text(n.bankAccountLast4
      ? `To be paid to your verified account ending ${n.bankAccountLast4}.`
      : 'Payment details are being confirmed with you; payment will follow once verified.');
    doc.end();
  });
}

export async function issueDistributionNotices(
  pool: pg.Pool,
  args: { actor: string; eventId: string; store: DocumentStore },
): Promise<Array<{ documentId: string; commitmentId: string; storageKey: string; sha256: string; totalCents: Cents }>> {
  return logRefusals(pool, args.actor, 'issueDistributionNotices', async () => {
    const notices = await buildDistributionNotices(pool, args.eventId);
    const already = await pool.query(
      "SELECT 1 FROM document WHERE document_type = 'distribution_notice' AND fund_event_id = $1 LIMIT 1", [args.eventId]);
    if (already.rowCount) throw new FundEventError('invalid_state', 'Notices have already been issued for this distribution.');
    const rendered = await Promise.all(notices.map(async (n) => {
      const bytes = await renderDistributionNoticePdf(n);
      return { n, bytes, key: `distribution-notices/${args.eventId}/${n.commitmentId}.pdf`, hash: sha256(bytes) };
    }));
    for (const r of rendered) await args.store.put(r.key, r.bytes);
    return withActor(pool, args.actor, async (c) => {
      const issued = [];
      for (const r of rendered) {
        const id = (await c.query<{ id: string }>(
          `INSERT INTO document (document_type, commitment_id, fund_event_id, storage_key, sha256, issued_by)
           VALUES ('distribution_notice', $1, $2, $3, $4, $5) RETURNING id`,
          [r.n.commitmentId, args.eventId, r.key, r.hash, args.actor])).rows[0]!.id;
        issued.push({ documentId: id, commitmentId: r.n.commitmentId, storageKey: r.key, sha256: r.hash, totalCents: r.n.totalCents });
      }
      return issued;
    });
  });
}
