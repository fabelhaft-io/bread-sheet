#!/usr/bin/env node
// TICKET-P9-011 — `npm run test:db`.
//
// Fails loudly (never a hollow "0 tests" pass) if TEST_DATABASE_URL is
// missing. Sets INTEGRATION_DB_ACTIVE itself — the only thing that makes
// the integration suite's globalSetup actually run (see dbTestEnv.ts) — so
// a developer who merely has TEST_DATABASE_URL exported in their shell and
// runs plain `npm test` never triggers it.
import { spawnSync } from 'node:child_process';

if (!process.env.TEST_DATABASE_URL) {
  console.error(
    'TEST_DATABASE_URL is not set. `npm run test:db` requires a disposable Postgres ' +
      'instance to run the real-database integration suite against — see ' +
      'docs/architecture/backend.md § "Real-database integration tests".',
  );
  process.exit(1);
}

const result = spawnSync('npx', ['vitest', 'run', 'src/__tests__/integration'], {
  stdio: 'inherit',
  env: { ...process.env, INTEGRATION_DB_ACTIVE: '1' },
});

process.exit(result.status ?? 1);
