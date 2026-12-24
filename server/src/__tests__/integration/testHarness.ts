import { getScopedDatabaseUrl } from './dbTestEnv.js';

/**
 * TICKET-P9-011 — one place every integration test file goes through to get
 * at the real `src/db.ts` Prisma client, pointed at this run's schema-scoped
 * database URL (never the app's own `DATABASE_URL`).
 *
 * `db.ts` builds its connection pool from `process.env` at *import* time
 * (`buildDatabaseConfig()` runs at module top level), so the env vars below
 * must be set before the first `import('../../db.js')` anywhere in this
 * process — which is why every integration test file imports services
 * dynamically inside `beforeAll`, never with a static top-level `import`.
 */
export async function loadIntegrationDb() {
  process.env.DATABASE_URL = getScopedDatabaseUrl();
  process.env.DB_SSL = 'disabled';
  const { default: prisma } = await import('../../db.js');
  return prisma;
}

/** Short, readable per-test-run token so fixtures from different test files never collide. */
export function fixtureToken(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
