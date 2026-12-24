import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { DB_TEST_ENV_VAR, hasIntegrationDbEnv } from './dbTestEnv.js';
import { fixtureToken, getIntegrationDbUrl } from './testHarness.js';
import * as globalSetupModule from './globalSetup.js';

const { Client } = pg;

/**
 * TICKET-P9-011 review finding F1 — `globalSetup.ts#teardown()` must never
 * run `DROP SCHEMA` against a URL its own `setup()` didn't successfully
 * validate and migrate THIS run. Reproduces the reviewer's exact trigger
 * (a refused `setup()`, followed by `teardown()` — Vitest calls `teardown`
 * even when `setup` threw) against a real, disposable second database
 * standing in for "something a refused run must not touch" — never the
 * suite's own migrated database.
 *
 * `setup`/`teardown` are plain exported functions; calling them directly
 * here (rather than only ever through Vitest's own globalSetup lifecycle)
 * exercises the real implementation with no mocking.
 */
describe.skipIf(!hasIntegrationDbEnv())('globalSetup safety — real Postgres', () => {
  let admin: InstanceType<typeof Client>;
  let baseUrl: URL;
  // Ends in "prod", so the guard must refuse it. Unique per run, and only ever dropped once this
  // file has created it: an existing database is never touched.
  const canaryDbName = `canary_${fixtureToken()}_prod`;
  let canaryCreated = false;

  beforeAll(async () => {
    // Confirms the real `npm run test:db` globalSetup actually ran before
    // this file opens any connection of its own — same structural guard as
    // every other integration test file (`loadIntegrationDb`), so this file
    // is just as inert as the rest under plain `npm test` (review finding F2).
    baseUrl = new URL(getIntegrationDbUrl());
    admin = new Client({ connectionString: baseUrl.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${canaryDbName}"`);
    canaryCreated = true;

    const canaryUrl = new URL(baseUrl.toString());
    canaryUrl.pathname = `/${canaryDbName}`;
    const canary = new Client({ connectionString: canaryUrl.toString() });
    await canary.connect();
    try {
      await canary.query('CREATE TABLE canary (id int)');
    } finally {
      await canary.end();
    }
  }, 30_000);

  afterAll(async () => {
    if (canaryCreated) await admin.query(`DROP DATABASE "${canaryDbName}"`);
    await admin?.end();
  });

  async function canaryTableSurvives(): Promise<boolean> {
    const canaryUrl = new URL(baseUrl.toString());
    canaryUrl.pathname = `/${canaryDbName}`;
    const client = new Client({ connectionString: canaryUrl.toString() });
    await client.connect();
    try {
      const result = await client.query<{ reg: string | null }>(
        "SELECT to_regclass('public.canary') AS reg",
      );
      return result.rows[0]?.reg !== null;
    } finally {
      await client.end();
    }
  }

  async function withTemporaryTestDatabaseUrl(value: string, run: () => Promise<void>) {
    const original = process.env[DB_TEST_ENV_VAR];
    process.env[DB_TEST_ENV_VAR] = value;
    try {
      await run();
    } finally {
      if (original === undefined) delete process.env[DB_TEST_ENV_VAR];
      else process.env[DB_TEST_ENV_VAR] = original;
    }
  }

  test('a refused database name: setup() throws, teardown() is a no-op, the canary survives', async () => {
    const canaryUrl = new URL(baseUrl.toString());
    canaryUrl.pathname = `/${canaryDbName}`;

    await withTemporaryTestDatabaseUrl(canaryUrl.toString(), async () => {
      await expect(globalSetupModule.setup({ provide: () => {} })).rejects.toThrow(
        /disposable-looking/,
      );
      // Vitest calls teardown() even when setup() threw — this is exactly
      // the reviewer's reproduction of F1.
      await expect(globalSetupModule.teardown()).resolves.toBeUndefined();
    });

    expect(await canaryTableSurvives()).toBe(true);
  });

  test('a non-loopback host: setup() throws before any connection is attempted, teardown() is a no-op', async () => {
    // RFC 5737 TEST-NET-3 — guaranteed non-routable. `assertLooksDisposable`
    // is the first thing `wipePublicSchema` runs, before any `Client` is
    // even constructed, so a passing `.rejects.toThrow(/loopback host/)`
    // below already proves no connection was attempted; the elapsed-time
    // bound makes that concrete — a real connection attempt to an
    // unreachable address would not fail this fast.
    const nonLoopbackUrl = `postgresql://ci:ci@203.0.113.1:5432/${canaryDbName}`;
    const startedAt = Date.now();

    await withTemporaryTestDatabaseUrl(nonLoopbackUrl, async () => {
      await expect(globalSetupModule.setup({ provide: () => {} })).rejects.toThrow(
        /loopback host/,
      );
      await expect(globalSetupModule.teardown()).resolves.toBeUndefined();
    });

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(await canaryTableSurvives()).toBe(true);
  });
});
