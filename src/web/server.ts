import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { migrate } from '../db/migrate.js';
import { fileStore } from '../documents/store.js';
import { createApp } from './app.js';

/**
 * Starts the admin interface in LOCAL TEST MODE: anyone who can open the page can sign in as any test user.
 * So it refuses to start unless it is clearly local:
 *   - NODE_ENV must not be 'production'
 *   - it listens on 127.0.0.1 only (not reachable from other machines)
 *   - the database must be on this machine (localhost), so it can never point at a real database
 * Real sign-in replaces this before anything is hosted.
 */
const databaseUrl = process.env.DATABASE_URL ?? 'postgres://postgres@localhost:5432/helios_dev';
const port = Number(process.env.PORT ?? 3000);
const docsDir = path.resolve(process.env.DOCUMENTS_DIR ?? '.local-documents');

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to start: the admin interface only has local test sign-in, which must never run in production.');
  process.exit(1);
}
const host = new URL(databaseUrl).hostname;
if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
  console.error(`Refusing to start: local test mode only connects to a database on this machine (got "${host}").`);
  process.exit(1);
}

await migrate(databaseUrl);
const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });

// Two test users so maker-checker can be exercised. Test data only.
for (const [email, name] of [['preparer@helios.test', 'Pat Preparer'], ['approver@helios.test', 'Alex Approver']]) {
  await pool.query('INSERT INTO app_user (email, name) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING', [email, name]);
}

const app = createApp({ pool, store: fileStore(docsDir), cookieSecret: randomBytes(32).toString('hex') }, { signIn: 'local-test-users' });
serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () => {
  console.log(`Helios admin (local test mode) on http://127.0.0.1:${port}  · documents in ${docsDir}`);
});
