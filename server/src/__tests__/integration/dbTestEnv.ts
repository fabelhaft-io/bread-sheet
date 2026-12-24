import fs from 'node:fs';
import path from 'node:path';

/**
 * TICKET-P9-011 — shared guard/helpers for the real-Postgres integration suite.
 *
 * Exactly one env var gates this whole suite: `TEST_DATABASE_URL`. It is
 * read here and ONLY here as the source of the connection string — nothing
 * in this folder ever falls back to the app's own `DATABASE_URL`, so a
 * developer's local `server/.env` (pointed at their real dev database) can
 * never accidentally become the target of a suite that writes and deletes
 * rows. Every other module in this folder goes through `getScopedDatabaseUrl`
 * rather than reading `process.env` directly.
 *
 * **Why the default `public` schema, not a per-run random schema:** an
 * earlier version of this file gave every run its own randomly-named
 * Postgres schema, migrated and dropped per run — in principle stronger
 * isolation. Two real problems with the real `@prisma/adapter-pg` driver
 * made that not worth it:
 *
 *   1. `pg_trgm`'s `gin_trgm_ops` operator class is only visible on the one
 *      schema it was installed into — a second, differently-schemad run
 *      against the same database breaks with "operator class … does not
 *      exist" (reproduced while building this suite).
 *   2. More fundamentally: `PrismaPg` (the driver adapter `src/db.ts`
 *      uses — production code, never modified by this suite) schema-
 *      qualifies its generated SQL using an explicit `schema` constructor
 *      option, which **defaults to `public` regardless of the underlying
 *      `pg.Pool`'s `search_path`**. A connection string's `?schema=`
 *      parameter is read by Prisma's *migration engine* (`migrate deploy`)
 *      but not by the adapter, so `db.ts` — imported completely
 *      unmodified, as the ticket requires — can only ever talk to `public`.
 *      Teaching it another schema would mean changing production code
 *      (`new PrismaPg(pool, { schema })`) for a test-only concern.
 *
 * So instead: `globalSetup.ts` wipes the **default `public` schema**
 * (`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`) at the start of
 * every run, migrates fresh into it, and wipes it again at the end — a
 * schema recreated from nothing is exactly as disposable as a randomly
 * named one, and needs no change to how `db.ts` connects. This is why
 * `assertLooksDisposable` below is a hard **allowlist**, not a denylist:
 * since this now runs destructive `DROP SCHEMA public CASCADE` directly
 * against whatever `TEST_DATABASE_URL` names, that variable must look
 * unmistakably disposable, not merely "not a name we recognise as real".
 */

export const DB_TEST_ENV_VAR = 'TEST_DATABASE_URL';

/**
 * The connection URL `globalSetup.ts` confirmed migrated for this run is
 * handed to every integration test file through this small file on disk
 * (not `process.env`) — simple and robust regardless of whatever
 * process/pool model Vitest's `globalSetup` and its workers end up using.
 * `globalSetup` (always a distinct process from the workers) writes it
 * once per run after `migrate deploy` succeeds; every integration test
 * file reads it synchronously in its own `beforeAll`; `teardown()` deletes
 * it. Its presence is also what lets a test file fail loudly rather than
 * silently connect to an unmigrated database if it is somehow exercised
 * outside a `globalSetup`-driven run.
 */
const HANDOFF_FILE_PATH = path.join(process.cwd(), '.integration-db-handoff.json');

interface Handoff {
  url: string;
}

export function writeHandoff(handoff: Handoff): void {
  fs.writeFileSync(HANDOFF_FILE_PATH, JSON.stringify(handoff), 'utf8');
}

export function readHandoff(): Handoff | null {
  try {
    return JSON.parse(fs.readFileSync(HANDOFF_FILE_PATH, 'utf8')) as Handoff;
  } catch {
    return null;
  }
}

export function clearHandoff(): void {
  fs.rmSync(HANDOFF_FILE_PATH, { force: true });
}

export function hasIntegrationDbEnv(): boolean {
  return Boolean(process.env[DB_TEST_ENV_VAR]);
}

/**
 * An explicit ALLOWLIST, not a denylist: `globalSetup.ts` runs
 * `DROP SCHEMA public CASCADE` directly against whatever database
 * `TEST_DATABASE_URL` names, so the bar is "this unmistakably looks
 * disposable", not "this isn't a name we happen to recognise as real".
 * The database name must contain one of a short list of throwaway-sounding
 * words — `ci`, `test`, `disposable`, `throwaway`, `ephemeral`, `scratch` —
 * as a whole word (so `breadsheet_ci_prod` still fails, but `ci`,
 * `test_db`, `breadsheet_test` all pass). Anything else is refused before
 * any connection is made.
 */
const DISPOSABLE_NAME_RE = /(^|[_-])(ci|test|disposable|throwaway|ephemeral|scratch)([_-]|$)/i;

export function assertLooksDisposable(rawUrl: string): void {
  let dbName: string;
  try {
    const url = new URL(rawUrl);
    dbName = url.pathname.replace(/^\//, '');
  } catch {
    throw new Error(`${DB_TEST_ENV_VAR} is not a valid URL: "${rawUrl}"`);
  }
  if (!dbName) {
    throw new Error(`${DB_TEST_ENV_VAR} must include a database name`);
  }
  if (!DISPOSABLE_NAME_RE.test(dbName)) {
    throw new Error(
      `Refusing to run the integration suite against database "${dbName}" — its name doesn't ` +
        'look disposable (expected one of "ci"/"test"/"disposable"/"throwaway"/"ephemeral"/' +
        `"scratch" as a whole word). ${DB_TEST_ENV_VAR} must point at a throwaway Postgres ` +
        'instance: this suite runs `DROP SCHEMA public CASCADE` against it.',
    );
  }
}

/**
 * The connection URL `globalSetup.ts` confirmed migrated for this run.
 * Never read `DATABASE_URL` here: that would be exactly the silent fallback
 * this suite must not have.
 */
export function getScopedDatabaseUrl(): string {
  const handoff = readHandoff();
  if (!handoff) {
    throw new Error(
      `${DB_TEST_ENV_VAR} is set but the integration globalSetup did not run (no migrated ` +
        'database URL was published). Run this suite through vitest, not by importing a ' +
        'test file directly.',
    );
  }
  return handoff.url;
}
