import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';

/**
 * Replays the literal `role` TEXT -> `GroupRole` enum cast from migration
 * `20261224180645_group_management_roles_and_timestamps/migration.sql`
 * against a disposable, schema-isolated copy of a pre-migration
 * `GroupMember`-shaped table (seeded with the only two values the column
 * ever held: `ADMIN`/`MEMBER`), to prove the cast is lossless — rather than
 * trusting that a clean `prisma migrate dev` apply implies it. Runs inside
 * its own Postgres schema (dropped in `afterAll`) so it never touches the
 * shared `public` schema the rest of this suite depends on.
 */
describe.skipIf(!hasIntegrationDbEnv())('GroupMember.role TEXT -> GroupRole enum cast preserves rows', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  const schema = `migtest_${fixtureToken()}`;

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
  }, 30_000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await prisma.$disconnect();
  });

  test('ADMIN/MEMBER rows written before the migration read back identically after it', async () => {
    const migrationSql = readFileSync(
      join(
        process.cwd(),
        'prisma/migrations/20261224180645_group_management_roles_and_timestamps/migration.sql',
      ),
      'utf8',
    );

    // Pull out exactly the three `ALTER COLUMN "role"` statements the real
    // migration runs, so this test tracks the actual file rather than a
    // hand-copied approximation of it.
    const roleAlterLines = migrationSql
      .split('\n')
      .filter((line) => line.includes('ALTER COLUMN "role"'));
    expect(roleAlterLines).toHaveLength(3);

    // Scope every unqualified "GroupRole" reference to the disposable schema
    // so this run can never collide with (or depend on) the shared public
    // schema's own "GroupRole" type.
    const scopedStatements = roleAlterLines.map((line) =>
      line
        .replace(/"GroupMember"/g, `"${schema}"."GroupMember"`)
        .replace(/"GroupRole"/g, `"${schema}"."GroupRole"`),
    );

    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    await prisma.$executeRawUnsafe(`CREATE TYPE "${schema}"."GroupRole" AS ENUM ('ADMIN', 'MEMBER')`);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE "${schema}"."GroupMember" ("id" TEXT PRIMARY KEY, "role" TEXT NOT NULL DEFAULT 'MEMBER')`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}"."GroupMember" ("id", "role") VALUES ('row-admin', 'ADMIN'), ('row-member', 'MEMBER')`,
    );

    for (const statement of scopedStatements) {
      await prisma.$executeRawUnsafe(statement);
    }

    const rows = await prisma.$queryRawUnsafe<{ id: string; role: string }[]>(
      `SELECT "id", "role" FROM "${schema}"."GroupMember" ORDER BY "id"`,
    );
    expect(rows).toEqual([
      { id: 'row-admin', role: 'ADMIN' },
      { id: 'row-member', role: 'MEMBER' },
    ]);

    const columnType = await prisma.$queryRawUnsafe<{ udt_name: string }[]>(
      `SELECT udt_name FROM information_schema.columns
       WHERE table_schema = '${schema}' AND table_name = 'GroupMember' AND column_name = 'role'`,
    );
    expect(columnType[0]!.udt_name).toBe('GroupRole');
  }, 30_000);
});
