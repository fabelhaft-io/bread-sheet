/**
 * TICKET-P9-011 — shared guard/helpers for the real-Postgres integration suite.
 *
 * Two env vars gate it, both required (`hasIntegrationDbEnv`):
 *
 *   - `TEST_DATABASE_URL` — the only source of the connection string. Never
 *     falls back to the app's own `DATABASE_URL`, so a developer's real
 *     local database can't become this suite's target by accident.
 *   - `INTEGRATION_DB_ACTIVE` — set only by `scripts/run-db-tests.mjs` (what
 *     `npm run test:db` runs). Belt-and-braces: the destructive step itself
 *     (`globalSetup.ts`) only exists in `vitest.integration.config.ts`,
 *     which plain `vitest`/`npm test` never loads — so this var isn't the
 *     only thing standing between a shell export and `DROP SCHEMA`.
 */

export const DB_TEST_ENV_VAR = 'TEST_DATABASE_URL';
export const DB_ACTIVE_ENV_VAR = 'INTEGRATION_DB_ACTIVE';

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
 * anything that isn't unmistakably a throwaway instance. Called from inside
 * `globalSetup.ts`'s one DROP-SCHEMA-executing function, not from its
 * individual callers — so no call site can reach the statement without this
 * running first. Three checks, all must pass; none of this function's error
 * messages ever include the raw URL or password.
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
