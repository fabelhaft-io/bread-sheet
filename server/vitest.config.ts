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
    // TICKET-P9-011 — this config deliberately never wires up
    // `src/__tests__/integration/globalSetup.ts` (see
    // `vitest.integration.config.ts`, used only by `npm run test:db`), so the
    // real-Postgres suite's destructive step (`DROP SCHEMA`) cannot run
    // under plain `vitest`/`npm test` at all — not merely gated by an env
    // var a shell could have exported by accident (review finding F2). The
    // four `*.integration.test.ts` files are still collected here: in the
    // normal case they self-skip via `describe.skipIf` (visible as
    // "skipped", never silently excluded from the run); if both guard env
    // vars happen to be set anyway, they fail loudly instead — with no
    // `globalSetup` run, there's no migrated database URL to inject, so the
    // test files throw a clear error rather than doing anything destructive.
  },
});
