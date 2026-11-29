import type pg from 'pg';

/**
 * Service levels measured by the system from its own records (no one types them in):
 *  - approval → notices: from the GP-side approval of a call or distribution to the last notice being issued.
 *  - period end → locked → statements: from the end of the quarter (midnight, Sydney time, after the period's last
 *    day) to every vehicle being closed and locked, and to capital statements being issued.
 *  - restatements: the number of times a closed and locked period was reopened. Target: zero.
 * Durations are in seconds. A negative figure means it happened before the period ended (only possible with test data).
 */

export interface EventServiceLevel {
  eventId: string;
  description: string | null;
  eventType: string;
  approvedAt: Date;
  noticesIssuedAt: Date | null;
  approvalToNoticesSeconds: number | null;
}

export interface PeriodServiceLevel {
  periodEnd: string;
  periodEndsAt: Date;
  allLockedAt: Date | null;
  statementsIssuedAt: Date | null;
  periodEndToLockedSeconds: number | null;
  periodEndToStatementsSeconds: number | null;
}

export interface ServiceLevels {
  events: EventServiceLevel[];
  periods: PeriodServiceLevel[];
  restatements: number;
}

const secs = (a: Date | null, b: Date | null) => (a && b ? Math.round((b.getTime() - a.getTime()) / 1000) : null);

export async function serviceLevels(db: pg.Pool | pg.PoolClient, fundId: string): Promise<ServiceLevels> {
  const events = (await db.query<{ id: string; description: string | null; event_type: string; approved_at: Date; issued_at: Date | null }>(
    `SELECT fe.id, fe.description, fe.event_type, fe.approved_at,
            (SELECT max(d.issued_at) FROM document d WHERE d.fund_event_id = fe.id) AS issued_at
     FROM fund_event fe WHERE fe.fund_id = $1 AND fe.approved_at IS NOT NULL AND fe.status = 'posted'
     ORDER BY fe.event_date, fe.approved_at`, [fundId])).rows;

  const periods = (await db.query<{ period_end: string; ends_at: Date; vehicles: number; locked: number; locked_at: Date | null; issued_at: Date | null }>(
    `SELECT to_char(p.end_date, 'YYYY-MM-DD') AS period_end,
            ((p.end_date + 1)::timestamp AT TIME ZONE 'Australia/Sydney') AS ends_at,
            (SELECT count(*)::int FROM vehicle WHERE fund_id = $1) AS vehicles,
            count(*) FILTER (WHERE p.status = 'locked')::int AS locked,
            max(pc.decided_at) AS locked_at,
            (SELECT max(d.issued_at) FROM document d JOIN commitment c ON c.id = d.commitment_id
              WHERE c.fund_id = $1 AND d.document_type = 'capital_statement' AND d.period_end = p.end_date) AS issued_at
     FROM period p JOIN vehicle v ON v.id = p.vehicle_id
     LEFT JOIN LATERAL (SELECT decided_at FROM period_close WHERE period_id = p.id AND status = 'approved'
                        ORDER BY decided_at DESC LIMIT 1) pc ON true
     WHERE v.fund_id = $1 GROUP BY p.end_date ORDER BY p.end_date`, [fundId])).rows;

  const { n } = (await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_event a JOIN period p ON p.id::text = a.row_id JOIN vehicle v ON v.id = p.vehicle_id
     WHERE a.table_name = 'period' AND a.action = 'update' AND v.fund_id = $1
       AND a.before ->> 'status' = 'locked' AND a.after ->> 'status' = 'open'`, [fundId])).rows[0]!;

  return {
    events: events.map((e) => ({
      eventId: e.id, description: e.description, eventType: e.event_type, approvedAt: e.approved_at,
      noticesIssuedAt: e.issued_at, approvalToNoticesSeconds: secs(e.approved_at, e.issued_at),
    })),
    periods: periods.map((p) => {
      const allLockedAt = p.locked === p.vehicles ? p.locked_at : null;
      return {
        periodEnd: p.period_end, periodEndsAt: p.ends_at, allLockedAt, statementsIssuedAt: p.issued_at,
        periodEndToLockedSeconds: secs(p.ends_at, allLockedAt), periodEndToStatementsSeconds: secs(p.ends_at, p.issued_at),
      };
    }),
    restatements: n,
  };
}

/** "2 d 3 h", "4 h 12 min", "35 s"; negative durations are shown as "before period end". */
export function formatDuration(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds < 0) return `${formatDuration(-seconds)} before period end`;
  const d = Math.floor(seconds / 86400), h = Math.floor((seconds % 86400) / 3600), m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min`;
  return `${seconds} s`;
}
