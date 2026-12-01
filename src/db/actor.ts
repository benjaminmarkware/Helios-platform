import { AsyncLocalStorage } from 'node:async_hooks';
import type pg from 'pg';

/** Errors raised by Helios controls: written for the user, and recorded as refusals. Anything else is a bug. */
export const CONTROL_ERRORS = new Set(['UserError', 'FeeError', 'FeeEngineError', 'EqualisationError', 'EqualisationEngineError', 'LedgerError', 'RegistryError', 'FundEventError', 'CloseError', 'StatementError',
  'CallEngineError', 'DistributionEngineError', 'CloseEngineError']);

/** True when an error is a control refusing an action (a domain rule, or a database rule raised by a trigger or constraint). */
export function isRefusal(err: unknown): err is Error {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code ?? '';
  return CONTROL_ERRORS.has(err.name) || code === 'P0001' || code.startsWith('23');
}

// The action currently being attempted. Nested calls (an action that opens a transaction) record a refusal
// once, under the outermost action, so the record says what the person was trying to do.
const attempt = new AsyncLocalStorage<true>();

/**
 * Runs `work`; if a control refuses it, records the refusal (who, what, when, why) in control_refusal and rethrows.
 * The record is written on its own, after any rollback, so it survives even though the refused action did not.
 * A failure to record is logged but never hides the original refusal.
 */
export async function logRefusals<T>(pool: pg.Pool, actorId: string, action: string | null, work: () => Promise<T>): Promise<T> {
  if (attempt.getStore()) return work(); // an outer action will record it
  try {
    return await attempt.run(true, work);
  } catch (err) {
    if (isRefusal(err)) {
      try {
        await pool.query(
          'INSERT INTO control_refusal (actor_id, action, error_type, error_code, reason) VALUES ($1, $2, $3, $4, $5)',
          [actorId, action, err.name, (err as { code?: string }).code ?? null, err.message || err.name]);
      } catch (logErr) {
        console.error('Could not record a refused action:', logErr);
      }
    }
    throw err;
  }
}

/**
 * Runs `work` inside one database transaction acting as `actorId`.
 * Every change made inside is audited against that user, and either all of it commits or none of it does.
 * If a control refuses it, the refusal is recorded (see logRefusals).
 */
export async function withActor<T>(
  pool: pg.Pool,
  actorId: string,
  work: (client: pg.PoolClient) => Promise<T>,
  action: string | null = null,
): Promise<T> {
  return logRefusals(pool, actorId, action, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('helios.actor', $1, true)", [actorId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}
