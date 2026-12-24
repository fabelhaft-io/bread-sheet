import { execFileSync } from 'node:child_process';
import { describe, test, expect, beforeAll } from 'vitest';
import { hasIntegrationDbEnv, getScopedDatabaseUrl } from './dbTestEnv.js';
import { loadIntegrationDb } from './testHarness.js';

/**
 * TICKET-P9-011 — `prisma migrate diff` between the migrated database and
 * `prisma/schema.prisma` reports no drift.
 *
 * Important, investigated finding (see the ticket's PR description / the
 * coordinator report for this ticket): Prisma 7's `migrate diff` comparing a
 * live database to `--to-schema prisma/schema.prisma` **does not represent
 * the two hand-written partial unique indexes at all** —
 * `custom_product_name_unique` and `one_pending_edit_per_product` are
 * invisible to it in *either* direction. Dropping one of them by hand and
 * re-running the diff still reports "No difference detected." This isn't a
 * bug worked around here; it's a real limitation of the tool, so this test
 * does two separate things rather than trusting `migrate diff` for
 * everything:
 *
 *   1. Asserts `migrate diff` reports no difference — this catches drift in
 *      everything Prisma's schema language CAN represent (columns, enums,
 *      FKs, the `@@index(... type: Gin)` trigram indexes).
 *   2. Separately queries `pg_indexes` directly for the two hand-written
 *      partial indexes, with their exact `WHERE` clause — this is the only
 *      thing that actually proves they exist and weren't dropped, since (1)
 *      structurally cannot.
 */
describe.skipIf(!hasIntegrationDbEnv())('prisma migrate diff — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
  }, 30_000);

  test('migrate diff reports no difference between the migrated DB and schema.prisma', () => {
    const output = execFileSync(
      'npx',
      ['prisma', 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma'],
      {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: getScopedDatabaseUrl(), DB_SSL: 'disabled' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(output).toMatch(/No difference detected/);
  });

  test('custom_product_name_unique exists, scoped to non-REJECTED CUSTOM rows', async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'custom_product_name_unique'
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/UNIQUE INDEX/i);
    expect(rows[0]!.indexdef).toMatch(/"nameKey"/);
    expect(rows[0]!.indexdef).toMatch(/kind = 'CUSTOM'/);
    expect(rows[0]!.indexdef).toMatch(/status <> 'REJECTED'/);
  });

  test('one_pending_edit_per_product exists, scoped to PENDING edits', async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'one_pending_edit_per_product'
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/UNIQUE INDEX/i);
    expect(rows[0]!.indexdef).toMatch(/"productId"/);
    expect(rows[0]!.indexdef).toMatch(/status = 'PENDING'/);
  });
});
