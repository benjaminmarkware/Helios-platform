import type pg from 'pg';

/**
 * Runs `work` inside one database transaction acting as `actorId`.
 * Every change made inside is audited against that user, and either all of it commits or none of it does.
 */
export async function withActor<T>(
  pool: pg.Pool,
  actorId: string,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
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
}
