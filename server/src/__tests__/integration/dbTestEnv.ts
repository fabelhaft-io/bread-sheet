import fs from 'node:fs';
import path from 'node:path';

/**
 * TICKET-P9-011 — shared guard/helpers for the real-Postgres integration suite.
 *
 * Two env vars gate this whole suite, both required:
 *
 *   - `TEST_DATABASE_URL` — the only source of the connection string. Never
 *     falls back to the app's own `DATABASE_URL`, so a developer's real
 *     local database can't become this suite's target by accident.
 *   - `INTEGRATION_DB_ACTIVE` — set only by `scripts/run-db-tests.mjs` (what
 *     `npm run test:db` runs), never by a developer's shell. This suite
 *     runs `DROP SCHEMA public CASCADE` against whatever `TEST_DATABASE_URL`
 *     names, so merely having that var exported in your environment must
 *     not be enough to trigger it under a plain `npm test`.
 */

export const DB_TEST_ENV_VAR = 'TEST_DATABASE_URL';
export const DB_ACTIVE_ENV_VAR = 'INTEGRATION_DB_ACTIVE';

/**
 * The connection URL `globalSetup.ts` confirmed migrated for this run,
 * handed to every integration test file through a small file on disk
 * (not `process.env`, which a `globalSetup` mutation isn't guaranteed to
 * reach test workers through). Written once `migrate deploy` succeeds; read
 * by each test file's `beforeAll`; deleted by `teardown()`.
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
  return Boolean(process.env[DB_TEST_ENV_VAR]) && Boolean(process.env[DB_ACTIVE_ENV_VAR]);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Database name must END in one of these words (split on `_`/`-`), case-insensitively. */
const DISPOSABLE_LAST_WORDS = new Set([
  'ci',
  'test',
  'disposable',
  'throwaway',
  'ephemeral',
  'scratch',
]);

/**
 * Refuses to let `globalSetup.ts` run `DROP SCHEMA public CASCADE` against
 * anything that isn't unmistakably a throwaway instance. Three checks, all
 * must pass; none of this function's error messages ever include the raw
 * URL or password.
 *
 *  1. No query parameters at all. `pg`/`pg-connection-string` honour a
 *     handful (`host`, `hostaddr`, `options`, …) that can point the actual
 *     connection somewhere other than what the URL appears to name — this
 *     suite doesn't need any, so the simplest robust rule is to reject all.
 *  2. The host must be exactly `localhost`, `127.0.0.1`, or `::1` — not a
 *     prefix/suffix match, so `localhost.evil.com` fails. Checked against
 *     `URL`'s own parsed `hostname` (which already collapses percent-
 *     encoding tricks and multi-host `host1,host2` syntax into a string
 *     that can't equal a bare loopback literal), lower-cased for
 *     case-insensitive hostnames.
 *  3. The database name's LAST `_`/`-`-separated word must be one of
 *     `DISPOSABLE_LAST_WORDS` — `ci`, `breadsheet_test` pass;
 *     `breadsheet_ci_prod`, `test_prod`, `contest`, `latest` do not.
 */
export function assertLooksDisposable(rawUrl: string): void {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`${DB_TEST_ENV_VAR} is not a valid URL`);
  }

  if (url.search !== '') {
    throw new Error(
      `${DB_TEST_ENV_VAR} must not include query parameters — none are needed, and some ` +
        '(e.g. `host`) can redirect the actual connection elsewhere.',
    );
  }

  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `${DB_TEST_ENV_VAR} must point at a loopback host (localhost / 127.0.0.1 / ::1)`,
    );
  }

  const dbName = url.pathname.replace(/^\//, '');
  const lastWord = dbName.split(/[_-]+/).filter(Boolean).pop()?.toLowerCase();
  if (!lastWord || !DISPOSABLE_LAST_WORDS.has(lastWord)) {
    throw new Error(
      `${DB_TEST_ENV_VAR}'s database name must end in a disposable-looking word: ` +
        `${[...DISPOSABLE_LAST_WORDS].join('/')}`,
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
