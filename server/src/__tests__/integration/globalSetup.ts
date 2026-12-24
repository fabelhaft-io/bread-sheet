import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { DB_ACTIVE_ENV_VAR, DB_TEST_ENV_VAR, assertLooksDisposable } from './dbTestEnv.js';

const { Client } = pg;

/** Minimal shape of what Vitest actually passes `setup()` — just what's used here. */
interface GlobalSetupProject {
  provide: (key: string, value: unknown) => void;
}

function isActive(): boolean {
  return Boolean(process.env[DB_TEST_ENV_VAR]) && Boolean(process.env[DB_ACTIVE_ENV_VAR]);
}

/**
 * The exact URL THIS process's `setup()` validated and migrated — module
 * state, set only once `wipePublicSchema` + `migrate deploy` both succeed,
 * read only by this same process's `teardown()`. Never re-derived from
 * `process.env` or a file: a `setup()` that threw (refused URL, failed
 * migration) must leave `teardown()` nothing to act on. (Review finding F1:
 * `teardown()` used to re-read `TEST_DATABASE_URL` from the environment and
 * a handoff file, so a *rejected* run's `teardown()` still wiped it.)
 */
let validatedUrl: string | null = null;

/** Pre-P9-011-fix-cycle-1 handoff file this suite no longer writes (superseded by Vitest's own `provide`/`inject`, which never touches disk — see F7). Deleted unconditionally so a password-bearing leftover from an older checkout never lingers. */
const LEGACY_HANDOFF_FILE_PATH = path.join(process.cwd(), '.integration-db-handoff.json');

/**
 * The one function that runs `DROP SCHEMA` — `assertLooksDisposable` lives
 * INSIDE it, so no caller (`setup`, `teardown`, anything added later) can
 * reach the destructive statement without the check running first, every
 * single time.
 */
async function wipePublicSchema(rawUrl: string): Promise<void> {
  assertLooksDisposable(rawUrl);
  const client = new Client({ connectionString: rawUrl });
  await client.connect();
  try {
    console.log('[integration] resetting the public schema...');
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
}

/**
 * TICKET-P9-011 — Vitest `globalSetup` for the real-Postgres integration
 * suite, wired up only by `vitest.integration.config.ts` (used only by
 * `npm run test:db` — see `docs/architecture/backend.md` § "Real-database
 * integration tests"). Plain `vitest`/`npm test` never loads this file at
 * all, so the destructive step below is structurally unreachable from it,
 * not merely gated by an env var a shell could have exported by accident.
 *
 * When active: `wipePublicSchema` refuses anything that doesn't
 * unmistakably look like a throwaway instance, then recreates `public` from
 * nothing and migrates it fresh via `prisma migrate deploy` against
 * `TEST_DATABASE_URL` unmodified — `src/db.ts` (production code) is never
 * touched or pointed anywhere but the default schema. The confirmed URL is
 * handed to test files via Vitest's `provide`/`inject` (see
 * `testHarness.ts`), not a file on disk.
 */
export async function setup({ provide }: GlobalSetupProject) {
  fs.rmSync(LEGACY_HANDOFF_FILE_PATH, { force: true });

  if (!isActive()) {
    return;
  }
  const rawUrl = process.env[DB_TEST_ENV_VAR]!;

  await wipePublicSchema(rawUrl);
  console.log('[integration] migrating...');
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: rawUrl, DB_SSL: 'disabled' },
    stdio: 'inherit',
    timeout: 60_000,
  });

  validatedUrl = rawUrl;
  provide('integrationDbUrl', rawUrl);
}

/**
 * Wipes `public` again once every test file has finished, so a long-lived
 * local disposable container is left clean for the next run too. Acts only
 * on `validatedUrl` — never on an env var, a file, or anything re-read —
 * so a `setup()` that didn't reach the end (guard refusal, failed migration,
 * never ran at all) leaves this a guaranteed no-op.
 */
export async function teardown() {
  if (!validatedUrl) {
    return;
  }
  await wipePublicSchema(validatedUrl);
  validatedUrl = null;
}
