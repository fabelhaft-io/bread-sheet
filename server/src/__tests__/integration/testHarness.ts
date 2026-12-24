import { inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The connection URL `globalSetup.ts#setup()` validated and migrated this run. */
    integrationDbUrl: string;
  }
}

/**
 * The connection URL `globalSetup.ts` confirmed migrated for this run,
 * read via Vitest's `provide`/`inject` — never a file on disk (review
 * finding F7: a handoff file would carry the password with it) and never
 * `DATABASE_URL`, which would be exactly the silent fallback this suite
 * must not have.
 */
export function getIntegrationDbUrl(): string {
  const url = inject('integrationDbUrl');
  if (!url) {
    throw new Error(
      `${'TEST_DATABASE_URL'} is set but globalSetup did not provide a migrated database URL. ` +
        'Run this suite through vitest (`npm run test:db`), not by importing a test file directly.',
    );
  }
  return url;
}

/**
 * TICKET-P9-011 — one place every integration test file goes through to get
 * at the real `src/db.ts` Prisma client, pointed at this run's migrated
 * database (never the app's own `DATABASE_URL`).
 *
 * `db.ts` builds its connection pool from `process.env` at *import* time
 * (`buildDatabaseConfig()` runs at module top level), so the env vars below
 * must be set before the first `import('../../db.js')` anywhere in this
 * process — which is why every integration test file imports services
 * dynamically inside `beforeAll`, never with a static top-level `import`.
 */
export async function loadIntegrationDb() {
  process.env.DATABASE_URL = getIntegrationDbUrl();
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
