#!/usr/bin/env node
// TICKET-P9-011 — guard for `npm run test:db`.
//
// `npm test` (plain `vitest run`) is allowed to run with no database: the
// integration suite under `src/__tests__/integration/` self-skips via
// `describe.skipIf(!hasIntegrationDbEnv())` and is reported as **skipped**,
// not hidden. `npm run test:db` exists specifically so CI can assert the
// real-database suite actually ran — a bare `vitest run` would otherwise
// happily report "0 failed, N skipped" and exit 0 even with no database
// configured at all, which is exactly the "green having tested nothing"
// outcome this script exists to prevent. It fails loudly instead.
if (!process.env.TEST_DATABASE_URL) {
  console.error(
    'TEST_DATABASE_URL is not set. `npm run test:db` requires a disposable Postgres ' +
      'instance to run the real-database integration suite against — see ' +
      'docs/architecture/backend.md § "Real-database integration tests".',
  );
  process.exit(1);
}
