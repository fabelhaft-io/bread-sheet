import { defineConfig, mergeConfig } from 'vitest/config';
import baseConfig from './vitest.config.js';

/**
 * TICKET-P9-011 — used ONLY by `npm run test:db` (`scripts/run-db-tests.mjs`
 * passes `--config` explicitly). The only thing this adds over the default
 * config is wiring up `globalSetup.ts`, which is what actually runs
 * `DROP SCHEMA public CASCADE` + `prisma migrate deploy` against
 * `TEST_DATABASE_URL` — kept out of `vitest.config.ts` so plain
 * `vitest`/`npm test` can never reach it (review finding F2).
 */
export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      globalSetup: ['./src/__tests__/integration/globalSetup.ts'],
      // Every integration test file shares the one `public` schema
      // `globalSetup` just migrated; serialise file execution so concurrent
      // files can't step on each other's fixtures.
      fileParallelism: false,
    },
  }),
);
