import type pg from 'pg';
import PDFDocument from 'pdfkit';
import { withActor, logRefusals } from '../db/actor.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';
import { auDate } from './call-notice.js';
import { sha256, type DocumentStore } from './store.js';

export class StatementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StatementError';
  }
}

/** One investor's capital account in one vehicle for the period. Profit and money in are positive. */
export interface CapitalAccountMovement {
  vehicleName: string;
  openingCents: Cents;
  contributionsCents: Cents;
  returnOfCapitalCents: Cents;
  incomeDistributionsCents: Cents;
  allocatedIncomeCents: Cents;
  allocatedExpensesCents: Cents;
  allocatedRealisedCents: Cents;
  allocatedUnrealisedCents: Cents;
  closingCents: Cents;
  lifeToDateContributionsCents: Cents;
  lifeToDateDistributionsCents: Cents;
}

export interface CapitalStatementData {
  commitmentId: string;
  investorLegalName: string;
  fundName: string;
  periodStart: string;
  periodEnd: string;
  commitmentCents: Cents;
  undrawnCents: Cents;
  vehicles: CapitalAccountMovement[];
  total: Omit<CapitalAccountMovement, 'vehicleName'>;
  /** 1 July starting the financial year that contains the period end (decided by Ben, 29 Nov 2026). */
  yearStart: string;
  yearToDate: { vehicles: CapitalAccountMovement[]; total: Omit<CapitalAccountMovement, 'vehicleName'> };
}

/** Australian financial year: 1 July to 30 June. */
export function financialYearStart(periodEnd: string): string {
  const [y, m] = periodEnd.split('-').map(Number) as [number, number];
  return `${m >= 7 ? y : y - 1}-07-01`;
}

const zero = () => Object.fromEntries(FIELDS.map((f) => [f, 0n])) as CapitalStatementData['total'];

/** Capital account movement per commitment × vehicle, from `from` to `to` inclusive. Profit and money in are positive. */
async function movementRows(db: pg.Pool | pg.PoolClient, fundId: string, from: string, to: string) {
  return (await db.query<Record<string, string>>(
    `WITH lines AS (
       SELECT p.commitment_id, p.vehicle_id, a.role, a.account_type, l.amount_cents, j.journal_date
       FROM position p
       JOIN journal_line l ON l.position_id = p.id
       JOIN journal j ON j.id = l.journal_id
       JOIN account a ON a.id = l.account_id
       JOIN vehicle v ON v.id = p.vehicle_id
       WHERE v.fund_id = $1 AND j.journal_date <= $3
     )
     SELECT c.id AS commitment_id, ie.legal_name, c.amount_cents::text AS commitment_cents, v.name AS vehicle_name, v.code,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE account_type = 'equity' AND journal_date < $2), 0))::text AS opening,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'contributed_capital' AND journal_date >= $2), 0))::text AS contributions,
       coalesce(sum(lines.amount_cents) FILTER (WHERE role IN ('distributions_roc', 'distributions_roc_recallable') AND journal_date >= $2), 0)::text AS roc,
       coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'distributions_income' AND journal_date >= $2), 0)::text AS income_dist,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'allocated_income' AND journal_date >= $2), 0))::text AS alloc_income,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'allocated_expenses' AND journal_date >= $2), 0))::text AS alloc_expenses,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'allocated_realised' AND journal_date >= $2), 0))::text AS alloc_realised,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'allocated_unrealised' AND journal_date >= $2), 0))::text AS alloc_unrealised,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE account_type = 'equity'), 0))::text AS closing,
       (-coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'contributed_capital'), 0))::text AS ltd_contributions,
       coalesce(sum(lines.amount_cents) FILTER (WHERE role IN ('distributions_roc', 'distributions_roc_recallable', 'distributions_income')), 0)::text AS ltd_distributions,
       coalesce(sum(lines.amount_cents) FILTER (WHERE role = 'distributions_roc_recallable'), 0)::text AS ltd_recallable
     FROM commitment c
     JOIN investor_entity ie ON ie.id = c.investor_entity_id
     JOIN position p ON p.commitment_id = c.id
     JOIN vehicle v ON v.id = p.vehicle_id
     LEFT JOIN lines ON lines.commitment_id = c.id AND lines.vehicle_id = p.vehicle_id
     WHERE c.fund_id = $1
     GROUP BY c.id, ie.legal_name, v.name, v.code
     ORDER BY ie.legal_name, c.id, v.code`, [fundId, from, to])).rows;
}

function toMovement(r: Record<string, string>, label: string): CapitalAccountMovement {
  const m: CapitalAccountMovement = {
    vehicleName: r.vehicle_name!,
    openingCents: BigInt(r.opening!),
    contributionsCents: BigInt(r.contributions!),
    returnOfCapitalCents: BigInt(r.roc!),
    incomeDistributionsCents: BigInt(r.income_dist!),
    allocatedIncomeCents: BigInt(r.alloc_income!),
    allocatedExpensesCents: BigInt(r.alloc_expenses!),
    allocatedRealisedCents: BigInt(r.alloc_realised!),
    allocatedUnrealisedCents: BigInt(r.alloc_unrealised!),
    closingCents: BigInt(r.closing!),
    lifeToDateContributionsCents: BigInt(r.ltd_contributions!),
    lifeToDateDistributionsCents: BigInt(r.ltd_distributions!),
  };
  const rolled = m.openingCents + m.contributionsCents - m.returnOfCapitalCents - m.incomeDistributionsCents +
    m.allocatedIncomeCents + m.allocatedExpensesCents + m.allocatedRealisedCents + m.allocatedUnrealisedCents;
  if (rolled !== m.closingCents) {
    throw new StatementError(`${r.legal_name} / ${r.code} (${label}): capital account does not roll forward (${formatAud(rolled)} vs ${formatAud(m.closingCents)}).`);
  }
  return m;
}

const FIELDS = [
  'openingCents', 'contributionsCents', 'returnOfCapitalCents', 'incomeDistributionsCents', 'allocatedIncomeCents',
  'allocatedExpensesCents', 'allocatedRealisedCents', 'allocatedUnrealisedCents', 'closingCents',
  'lifeToDateContributionsCents', 'lifeToDateDistributionsCents',
] as const;

/**
 * Builds every investor's capital statement for a fund's period end, straight from posted journals.
 * Refused unless every vehicle's period ending on that date is locked (i.e. closed with all checks passed).
 * Each vehicle's movement is checked to roll forward exactly: opening + movements = closing.
 */
export async function buildCapitalStatements(
  db: pg.Pool | pg.PoolClient,
  args: { fundId: string; periodEnd: string },
): Promise<CapitalStatementData[]> {
  const periods = (await db.query<{ code: string; status: string; start_date: string }>(
    `SELECT v.code, p.status, to_char(p.start_date, 'YYYY-MM-DD') AS start_date
     FROM vehicle v LEFT JOIN period p ON p.vehicle_id = v.id AND p.end_date = $2
     WHERE v.fund_id = $1 ORDER BY v.code`, [args.fundId, args.periodEnd])).rows;
  const notLocked = periods.filter((p) => p.status !== 'locked').map((p) => p.code);
  if (notLocked.length) {
    throw new StatementError(`Statements need every vehicle's period ending ${auDate(args.periodEnd)} closed and locked; not yet: ${notLocked.join(', ')}.`);
  }
  const start = periods[0]!.start_date;

  const fund = (await db.query<{ name: string }>('SELECT name FROM fund WHERE id = $1', [args.fundId])).rows[0]!;
  const yearStart = financialYearStart(args.periodEnd);
  const rows = await movementRows(db, args.fundId, start, args.periodEnd);
  const ytdByKey = new Map((await movementRows(db, args.fundId, yearStart, args.periodEnd))
    .map((r) => [`${r.commitment_id}|${r.code}`, toMovement(r, 'Year to date')]));

  const out = new Map<string, CapitalStatementData & { contributedAll: Cents; recallableAll: Cents }>();
  for (const r of rows) {
    const m = toMovement(r, 'Quarter');
    const ytd = ytdByKey.get(`${r.commitment_id}|${r.code}`)!;
    let s = out.get(r.commitment_id!);
    if (!s) {
      s = {
        commitmentId: r.commitment_id!, investorLegalName: r.legal_name!, fundName: fund.name, periodStart: start,
        periodEnd: args.periodEnd, commitmentCents: BigInt(r.commitment_cents!), undrawnCents: 0n, vehicles: [],
        total: zero(), yearStart, yearToDate: { vehicles: [], total: zero() },
        contributedAll: 0n, recallableAll: 0n,
      };
      out.set(r.commitment_id!, s);
    }
    s.vehicles.push(m);
    s.yearToDate.vehicles.push(ytd);
    for (const f of FIELDS) { s.total[f] += m[f]; s.yearToDate.total[f] += ytd[f]; }
    s.contributedAll += m.lifeToDateContributionsCents;
    s.recallableAll += BigInt(r.ltd_recallable!);
  }
  return [...out.values()].map(({ contributedAll, recallableAll, ...s }) => ({
    ...s, undrawnCents: s.commitmentCents - contributedAll + recallableAll,
  }));
}

export function renderCapitalStatementPdf(s: CapitalStatementData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', layout: 'landscape', margin: 40,
      info: { Title: `Capital Account Statement - ${s.fundName}`, Author: 'Helios', CreationDate: new Date(`${s.periodEnd}T00:00:00Z`) },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('Helvetica-Bold').fontSize(16).text('Capital Account Statement');
    doc.moveDown(0.2).font('Helvetica').fontSize(10).text(s.fundName)
      .text(`Investor: ${s.investorLegalName}`)
      .text(`Period: ${auDate(s.periodStart)} to ${auDate(s.periodEnd)}`);
    doc.moveDown();

    const cols = [...s.vehicles.map((v) => v.vehicleName), 'Total'];
    const data = [...s.vehicles, s.total];
    const labelW = 220;
    const colW = Math.min(130, (762 - labelW) / cols.length);
    const row = (label: string, values: string[], bold = false) => {
      const y = doc.y;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).text(label, 40, y, { width: labelW });
      values.forEach((v, i) => doc.text(v, 40 + labelW + i * colW, y, { width: colW - 6, align: 'right' }));
      doc.moveDown(0.35);
    };
    const neg = (c: Cents) => (c === 0n ? formatAud(0n) : `(${formatAud(c)})`);
    const movement = (title: string, d: Array<Omit<CapitalAccountMovement, 'vehicleName'>>) => {
      row(title, cols, true);
      row('Opening capital', d.map((x) => formatAud(x.openingCents)), true);
      row('Contributions', d.map((x) => formatAud(x.contributionsCents)));
      row('Distributions - return of capital', d.map((x) => neg(x.returnOfCapitalCents)));
      row('Distributions - income and gains', d.map((x) => neg(x.incomeDistributionsCents)));
      row('Share of income', d.map((x) => formatAud(x.allocatedIncomeCents)));
      row('Share of fees and expenses', d.map((x) => formatAud(x.allocatedExpensesCents)));
      row('Share of realised gains/(losses)', d.map((x) => formatAud(x.allocatedRealisedCents)));
      row('Share of unrealised gains/(losses)', d.map((x) => formatAud(x.allocatedUnrealisedCents)));
      row('Closing capital', d.map((x) => formatAud(x.closingCents)), true);
      doc.moveDown(0.6);
    };
    movement(`Quarter: ${auDate(s.periodStart)} to ${auDate(s.periodEnd)}`, data);
    movement(`Financial year to date: ${auDate(s.yearStart)} to ${auDate(s.periodEnd)}`, [...s.yearToDate.vehicles, s.yearToDate.total]);
    doc.moveDown(0.5);
    row('Contributions since inception', data.map((d) => formatAud(d.lifeToDateContributionsCents)));
    row('Distributions since inception', data.map((d) => formatAud(d.lifeToDateDistributionsCents)));
    doc.moveDown();
    row('Total commitment', [formatAud(s.commitmentCents)], true);
    row('Undrawn commitment at period end', [formatAud(s.undrawnCents)], true);
    doc.moveDown().font('Helvetica').fontSize(8).fillColor('#555555')
      .text('Results are allocated by each investor\'s share of net contributed capital in each vehicle at period end. ' +
        'Undrawn commitment includes any recallable distributions.', 40, doc.y, { width: 762 });
    doc.end();
  });
}

export async function issueCapitalStatements(
  pool: pg.Pool,
  args: { actor: string; fundId: string; periodEnd: string; store: DocumentStore },
): Promise<Array<{ documentId: string; commitmentId: string; storageKey: string; sha256: string; closingCents: Cents }>> {
  return logRefusals(pool, args.actor, 'issueCapitalStatements', async () => {
    const statements = await buildCapitalStatements(pool, args);
    const ids = statements.map((s) => s.commitmentId);
    const already = await pool.query(
      "SELECT 1 FROM document WHERE document_type = 'capital_statement' AND period_end = $1 AND commitment_id = ANY($2) LIMIT 1",
      [args.periodEnd, ids]);
    if (already.rowCount) throw new StatementError('Statements have already been issued for this period.');
    const rendered = await Promise.all(statements.map(async (s) => {
      const bytes = await renderCapitalStatementPdf(s);
      return { s, bytes, key: `capital-statements/${args.fundId}/${args.periodEnd}/${s.commitmentId}.pdf`, hash: sha256(bytes) };
    }));
    for (const r of rendered) await args.store.put(r.key, r.bytes);
    return withActor(pool, args.actor, async (c) => {
      const issued = [];
      for (const r of rendered) {
        const id = (await c.query<{ id: string }>(
          `INSERT INTO document (document_type, commitment_id, period_end, storage_key, sha256, issued_by)
           VALUES ('capital_statement', $1, $2, $3, $4, $5) RETURNING id`,
          [r.s.commitmentId, args.periodEnd, r.key, r.hash, args.actor])).rows[0]!.id;
        issued.push({ documentId: id, commitmentId: r.s.commitmentId, storageKey: r.key, sha256: r.hash, closingCents: r.s.total.closingCents });
      }
      return issued;
    });
  });
}
