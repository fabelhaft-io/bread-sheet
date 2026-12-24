import { execFileSync } from 'node:child_process';
import pg from 'pg';
import {
  DB_TEST_ENV_VAR,
  assertLooksDisposable,
  clearHandoff,
  readHandoff,
  writeHandoff,
} from './dbTestEnv.js';

const { Client } = pg;

/**
 * TICKET-P9-011 — Vitest `globalSetup` for the real-Postgres integration
 * suite (see `docs/architecture/backend.md` § "Real-database integration
 * tests" for the full picture, and `dbTestEnv.ts`'s docstring for why this
 * wipes the default `public` schema rather than creating a random one).
 *
 * Runs once per `vitest` invocation, before any test file. If
 * `TEST_DATABASE_URL` is unset this is a no-op — every suite in
 * `src/__tests__/integration/` self-skips (`describe.skipIf`), so `npm test`
 * never needs a database. When it IS set:
 *
 *   1. `assertLooksDisposable` refuses anything whose database name doesn't
 *      unmistakably look like a throwaway instance (this step runs a
 *      destructive statement next).
 *   2. The `public` schema is recreated from nothing
 *      (`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`) — a clean
 *      slate every run, immune to anything a previous (possibly crashed)
 *      run left behind, including a stray `pg_trgm` install.
 *   3. `prisma migrate deploy` runs against `TEST_DATABASE_URL` unmodified
 *      (no schema query param — `db.ts`, production code, is never asked
 *      to talk to anything but the default schema).
 *   4. The confirmed-migrated URL is written to a small JSON handoff file
 *      (`writeHandoff`/`readHandoff`), not `process.env` — a plain file on
 *      disk needs no assumption about whether a `globalSetup` env mutation
 *      reaches test workers under whatever pool Vitest happens to use.
 *   5. `teardown()` wipes `public` again once every test file has
 *      finished, so a long-lived local disposable container is left clean
 *      for the next run, not just for this one.
 */
export async function setup() {
  const rawUrl = process.env[DB_TEST_ENV_VAR];
  if (!rawUrl) {
    return;
  }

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
  const rawUrl = process.env[DB_TEST_ENV_VAR];
  if (!rawUrl) {
    return;
  }
  if (!readHandoff()) {
    return;
  }
  await resetPublicSchema(rawUrl);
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
