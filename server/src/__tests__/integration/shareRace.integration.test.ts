import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import type { Response, NextFunction } from 'express';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, getIntegrationDbUrl, fixtureToken } from './testHarness.js';
import type { AuthRequest } from '../../middlewares/authMiddleware.js';

const { Client } = pg;

describe.skipIf(!hasIntegrationDbEnv())('sharing races — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let createRating: typeof import('../../controllers/ratingController.js')['createRating'];
  let createGroup: typeof import('../../services/groupService.js')['createGroup'];
  let joinGroup: typeof import('../../services/groupService.js')['joinGroup'];
  let updateShareSettings: typeof import('../../services/shareService.js')['updateShareSettings'];
  let bulkShare: typeof import('../../services/shareService.js')['bulkShare'];
  let unshareRating: typeof import('../../services/shareService.js')['unshareRating'];
  let NotGroupMemberError: typeof import('../../services/groupService.js')['NotGroupMemberError'];
  let GroupAutoShare: typeof import('../../generated/prisma_client/enums.js')['GroupAutoShare'];
  let kickMember: typeof import('../../services/groupService.js')['kickMember'];
  let evaluateAutoShareOnCreate: typeof import('../../services/shareService.js')['evaluateAutoShareOnCreate'];
  let ProductKind: typeof import('../../generated/prisma_client/enums.js')['ProductKind'];
  let ProductStatus: typeof import('../../generated/prisma_client/enums.js')['ProductStatus'];

  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({ createRating } = await import('../../controllers/ratingController.js'));
    ({ createGroup, joinGroup, kickMember, NotGroupMemberError } = await import('../../services/groupService.js'));
    ({ updateShareSettings, bulkShare, unshareRating, evaluateAutoShareOnCreate } = await import('../../services/shareService.js'));
    ({ GroupAutoShare, ProductKind, ProductStatus } = await import(
      '../../generated/prisma_client/enums.js'
    ));
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function makeUser(username: string) {
    return prisma.user.create({ data: { username } });
  }

  async function makeProduct(name: string) {
    return prisma.product.create({
      data: { kind: ProductKind.PACKAGED, name, status: ProductStatus.VERIFIED },
    });
  }

  function invokeCreateRating(userId: string, body: Record<string, unknown>) {
    const req = { user: { id: userId, isAnonymous: false }, body } as unknown as AuthRequest;
    const captured: { status?: number; body?: Record<string, unknown> } = {};
    const res = {
      status: (code: number) => {
        captured.status = code;
        return res;
      },
      json: (body: unknown) => {
        captured.body = body as Record<string, unknown>;
      },
    } as unknown as Response;
    const next: NextFunction = (err) => {
      if (err) throw err;
    };
    return Promise.resolve(createRating(req, res, next)).then(() => captured);
  }

  /** Holds `pg_advisory_xact_lock(2, hashtext(groupId))` on its own connection for the duration of `during`. */
  async function holdGroupLockWhile(groupId: string, during: () => Promise<void>): Promise<void> {
    const client = new Client({ connectionString: getIntegrationDbUrl() });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(2, hashtext($1))', [groupId]);
      await during();
    } finally {
      await client.query('COMMIT'); // releases the advisory lock
      await client.end();
    }
  }

  async function makeGroupWithTwoMembers(prefix: string) {
    const admin = await makeUser(`${tok}${prefix}Admin`);
    const victim = await makeUser(`${tok}${prefix}Victim`);
    const group = await createGroup(admin.id, `${tok}${prefix}Group`);
    await joinGroup(victim.id, group.code);
    return { admin, victim, group };
  }

  test.each(['settings', 'bulk share', 'unshare'] as const)(
    'rejects an in-flight %s write after the caller loses membership', async (operation) => {
      const { victim, group } = await makeGroupWithTwoMembers('SharingKick');
      await updateShareSettings(group.id, victim.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });
      const product = await makeProduct(`${tok}SharingKickProduct`);
      const rating = await invokeCreateRating(victim.id, { productId: product.id, taste: 5 });
      const ratingId = rating.body!.id as string;
      if (operation === 'bulk share') await unshareRating(group.id, victim.id, ratingId);

      let result!: Promise<unknown>;
      await holdGroupLockWhile(group.id, async () => {
        result = operation === 'settings'
          ? updateShareSettings(group.id, victim.id, { autoShare: GroupAutoShare.NONE, autoShareCategories: [] })
          : operation === 'bulk share'
            ? bulkShare(group.id, victim.id, { mode: 'ALL' })
            : unshareRating(group.id, victim.id, ratingId);
        result.catch(() => {});
        // Remove membership without taking the advisory lock held by this test.
        await prisma.groupMember.delete({ where: { userId_groupId: { userId: victim.id, groupId: group.id } } });
      });

      await expect(result).rejects.toBeInstanceOf(NotGroupMemberError);
      expect(await prisma.ratingShare.count({ where: { ratingId } })).toBe(operation === 'bulk share' ? 0 : 1);
    }, 30_000,
  );

  async function waitForInterleaving(ready: () => Promise<boolean>) {
    for (let i = 0; i < 100; i++) {
      if (await ready()) return;
      await sleep(20);
    }
    throw new Error('Concurrent write did not reach the expected interleaving');
  }

  test('saves the rating and shares only with surviving groups during a concurrent group deletion', async () => {
    const admin = await makeUser(`${tok}GoneGroupUser`);
    const settings = { autoShare: GroupAutoShare.ALL, autoShareCategories: [] };
    const stillGroup = await createGroup(admin.id, `${tok}GoneGroupStill`, settings);
    const goneGroup = await createGroup(admin.id, `${tok}GoneGroupGone`, settings);
    const product = await makeProduct(`${tok}GoneGroupProduct`);
    const client = new Client({ connectionString: getIntegrationDbUrl() });
    await client.connect();
    let result!: ReturnType<typeof invokeCreateRating>;
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM "Group" WHERE id = $1', [goneGroup.id]);
      result = invokeCreateRating(admin.id, { productId: product.id, taste: 7 });
      result.catch(() => {});
      await waitForInterleaving(async () => {
        const { rows } = await client.query<{ blocked: boolean }>(`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked
        `);
        return rows[0]!.blocked;
      });
      await client.query('COMMIT');
    } finally {
      await client.end();
    }

    const res = await result;
    expect(res.status).toBe(201);
    const ratingId = res.body!.id as string;
    expect(await prisma.rating.count({ where: { id: ratingId } })).toBe(1);
    const shares = await prisma.ratingShare.findMany({ where: { ratingId } });
    expect(shares.map((s) => s.groupId)).toEqual([stillGroup.id]);
  }, 30_000);

  test('a kick during rating creation leaves no share for the removed member', async () => {
    const { admin, victim, group } = await makeGroupWithTwoMembers('RatingKick');
    await updateShareSettings(group.id, victim.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });
    const product = await makeProduct(`${tok}RatingKickProduct`);
    let kick!: Promise<void>;
    const rating = await prisma.$transaction(async (tx) => {
      const rating = await tx.rating.create({ data: { userId: victim.id, productId: product.id, taste: 6, score: 6 } });
      await evaluateAutoShareOnCreate(tx, victim.id, rating.id, rating.categoryId);
      expect(await tx.ratingShare.count({ where: { ratingId: rating.id } })).toBe(1);

      let completed = false;
      kick = kickMember(group.id, admin.id, victim.id);
      kick.then(() => { completed = true; }, () => { completed = true; });
      // The kick must reach its blocking delete (or finish early if there is no lock).
      await waitForInterleaving(async () => {
        const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked
        `;
        return completed || row!.blocked;
      });
      return rating;
    });
    await kick;

    expect(await prisma.groupMember.count({ where: { groupId: group.id, userId: victim.id } })).toBe(0);
    expect(await prisma.ratingShare.count({ where: { ratingId: rating.id } })).toBe(0);
  }, 30_000);

  test('deleting a group cascades its RatingShare rows (cascade FK), never orphaning them', async () => {
    const admin = await makeUser(`${tok}CascadeShareUser`);
    const group = await createGroup(admin.id, `${tok}CascadeShareGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}CascadeShareProduct`);
    const rating = await invokeCreateRating(admin.id, { productId: product.id, taste: 6 });
    const ratingId = rating.body!.id as string;
    expect(await prisma.ratingShare.count({ where: { ratingId } })).toBe(1);

    await prisma.group.delete({ where: { id: group.id } });

    expect(await prisma.ratingShare.count({ where: { ratingId } })).toBe(0);
    const stillRating = await prisma.rating.findUnique({ where: { id: ratingId } });
    expect(stillRating).not.toBeNull();
  }, 30_000);
});
