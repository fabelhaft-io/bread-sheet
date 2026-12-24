import { execFileSync } from 'node:child_process';
import pg from 'pg';
import {
  DB_ACTIVE_ENV_VAR,
  DB_TEST_ENV_VAR,
  assertLooksDisposable,
  clearHandoff,
  readHandoff,
  writeHandoff,
} from './dbTestEnv.js';

const { Client } = pg;

function isActive(): boolean {
  return Boolean(process.env[DB_TEST_ENV_VAR]) && Boolean(process.env[DB_ACTIVE_ENV_VAR]);
}

/**
 * TICKET-P9-011 — Vitest `globalSetup` for the real-Postgres integration
 * suite (see `docs/architecture/backend.md` § "Real-database integration
 * tests"). A no-op unless BOTH `TEST_DATABASE_URL` and `INTEGRATION_DB_ACTIVE`
 * are set — only `scripts/run-db-tests.mjs` sets the latter, so exporting
 * `TEST_DATABASE_URL` in a shell and running plain `npm test` never triggers
 * the destructive step below; every suite in this folder reports as
 * **skipped** instead (`dbTestEnv.ts#hasIntegrationDbEnv`).
 *
 * When active: `assertLooksDisposable` refuses anything that doesn't
 * unmistakably look like a throwaway instance, then `public` is recreated
 * from nothing (`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`) and
 * migrated fresh via `prisma migrate deploy` against `TEST_DATABASE_URL`
 * unmodified — `src/db.ts` (production code) is never touched or pointed
 * anywhere but the default schema. The confirmed-migrated URL is written to
 * a small handoff file for test files to read (see `dbTestEnv.ts`).
 * `teardown()` wipes `public` again so a long-lived local container is
 * left clean for the next run too.
 */
export async function setup() {
  if (!isActive()) {
    return;
  }
  const rawUrl = process.env[DB_TEST_ENV_VAR]!;

  assertLooksDisposable(rawUrl);
  await resetPublicSchema(rawUrl);

  console.log('[integration] migrating...');
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: rawUrl, DB_SSL: 'disabled' },
    stdio: 'inherit',
    timeout: 60_000,
  });

  writeHandoff({ url: rawUrl });
}

export async function teardown() {
  if (!isActive() || !readHandoff()) {
    return;
  }
  await resetPublicSchema(process.env[DB_TEST_ENV_VAR]!);
  clearHandoff();
}

/** Recreates the `public` schema from nothing — the suite's actual safety mechanism. */
async function resetPublicSchema(baseUrl: string): Promise<void> {
  const client = new Client({ connectionString: baseUrl });
  await client.connect();
  try {
    console.log('[integration] resetting the public schema...');
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
}
