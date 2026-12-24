#!/usr/bin/env node
// TICKET-P9-011 — `npm run test:db`.
//
// Fails loudly (never a hollow "0 tests" pass) if TEST_DATABASE_URL is
// missing, or if it doesn't look disposable — and prints the *reason* here,
// before vitest ever starts, because vitest's own error reporter garbles an
// error thrown from inside `globalSetup` (review finding F3; see
// docs/architecture/backend.md). Imports the actual guard the suite itself
// uses (run via `tsx`, which this script needs to import a `.ts` module) so
// there is exactly one implementation of "looks disposable", not two that
// could drift apart.
import { spawnSync } from 'node:child_process';
import { DB_TEST_ENV_VAR, assertLooksDisposable } from '../src/__tests__/integration/dbTestEnv.js';

const rawUrl = process.env[DB_TEST_ENV_VAR];
if (!rawUrl) {
  console.error(
    `${DB_TEST_ENV_VAR} is not set. \`npm run test:db\` requires a disposable Postgres ` +
      'instance to run the real-database integration suite against — see ' +
      'docs/architecture/backend.md § "Real-database integration tests".',
  );
  process.exit(1);
}

try {
  assertLooksDisposable(rawUrl);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

// INTEGRATION_DB_ACTIVE set only here — see dbTestEnv.ts's docstring for why
// a plain `npm test` must never see this var set.
const result = spawnSync(
  'npx',
  ['vitest', 'run', '--config', 'vitest.integration.config.ts', 'src/__tests__/integration'],
  {
    stdio: 'inherit',
    env: { ...process.env, INTEGRATION_DB_ACTIVE: '1' },
  },
);

process.exit(result.status ?? 1);
