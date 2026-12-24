import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    // Vitest 4's default `exclude` is only node_modules + .git — `dist` is no longer
    // in it. Without this line, a local `npm run build` makes `npm test` collect every
    // suite twice (once from src/, once from its compiled twin in dist/), so the run
    // silently reports on stale emitted JS. CI never noticed: it does `npm ci && npm test`
    // with no build step, so dist/ does not exist there.
    exclude: [...configDefaults.exclude, '**/dist/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/generated/**'],
    },
    // TICKET-P9-011 — real-Postgres integration suite under
    // `src/__tests__/integration/`. A no-op unless BOTH `TEST_DATABASE_URL`
    // and `INTEGRATION_DB_ACTIVE` are set (the latter only `npm run test:db`
    // sets — see `dbTestEnv.ts`), which is also the only case `npm test`
    // runs in by default: every suite in that folder self-skips via
    // `describe.skipIf`. When active, `setup()` wipes the target database's
    // `public` schema and migrates fresh into it (see
    // `src/__tests__/integration/globalSetup.ts` / `dbTestEnv.ts`).
    globalSetup: ['./src/__tests__/integration/globalSetup.ts'],
    // Every integration test file shares the one `public` schema
    // `globalSetup` just migrated. Fixtures are namespaced with a random
    // per-test token so concurrent files can't collide, but serialising
    // file execution only when the suite is actually active is the
    // simpler, more deterministic choice for a four-file suite — and keeps
    // the normal (DB-free) `npm test` run at full parallelism even if a
    // developer merely has `TEST_DATABASE_URL` exported in their shell.
    fileParallelism: !(process.env.TEST_DATABASE_URL && process.env.INTEGRATION_DB_ACTIVE),
  },
});
