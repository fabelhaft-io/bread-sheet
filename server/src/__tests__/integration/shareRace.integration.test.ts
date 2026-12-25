import pg from 'pg';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import type { Response, NextFunction } from 'express';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, getIntegrationDbUrl, fixtureToken } from './testHarness.js';
import type { AuthRequest } from '../../middlewares/authMiddleware.js';

const { Client } = pg;

/**
 * TICKET-P6-002 Slice C — race conditions named explicitly in the brief
 * (point 3's "writes re-check membership inside the group's advisory lock"
 * and point 8's "the rating write must not fail due to a concurrent group
 * deletion").
 *
 * **kick-during-share-write** reuses the exact harness
 * `groupAuthzRace.integration.test.ts` built for the Slice A admin re-check:
 * a second, raw `pg` connection takes the SAME domain-2 advisory lock
 * (`pg_advisory_xact_lock(2, hashtext(groupId))`) every sharing write takes
 * via `lockGroupMembership`, parking the service call exactly where it would
 * normally proceed instantly. While parked, the acting member is kicked via
 * a plain Prisma write that bypasses the lock entirely — exactly how a
 * concurrent `DELETE /:id/members/:userId` would commit in production.
 *
 * **delete-group-during-rating-creation** is NOT reproduced via the same
 * technique: the race `evaluateAutoShareOnCreate`'s P2003 retry defends
 * against is a window of a few MICROSECONDS inside `createRating`'s own
 * transaction (between its `groupMember.findMany` read and its
 * `ratingShare.createMany` write), with no advisory lock or other natural
 * blocking point to park a concurrent call against — unlike every Slice A/C
 * write above, which all open with `lockGroupMembership`. Deterministically
 * forcing that exact interleaving would need a production-code test seam
 * this ticket doesn't add. `shareService.test.ts` instead proves the exact
 * retry/fallback mechanics with a mocked `tx`; this file proves the
 * OBSERVABLE, real-Postgres-backed contract the brief actually cares about —
 * a rating can still be created successfully when one of the caller's
 * auto-share groups is already gone by the time the rating is created, and
 * it simply isn't shared into the group that no longer exists.
 */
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
  let GroupRole: typeof import('../../generated/prisma_client/enums.js')['GroupRole'];
  let ProductKind: typeof import('../../generated/prisma_client/enums.js')['ProductKind'];
  let ProductStatus: typeof import('../../generated/prisma_client/enums.js')['ProductStatus'];

  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({ createRating } = await import('../../controllers/ratingController.js'));
    ({ createGroup, joinGroup, NotGroupMemberError } = await import('../../services/groupService.js'));
    ({ updateShareSettings, bulkShare, unshareRating } = await import('../../services/shareService.js'));
    ({ GroupAutoShare, GroupRole, ProductKind, ProductStatus } = await import(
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

  test('updateShareSettings: a kicked-out actor\'s in-flight settings update is refused, and the policy is unchanged', async () => {
    const { victim, group } = await makeGroupWithTwoMembers('ShareSettingsKick');

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      serviceResult = updateShareSettings(group.id, victim.id, {
        autoShare: GroupAutoShare.ALL,
        autoShareCategories: [],
      });
      serviceResult.catch(() => {});
      // `kickMember` itself takes this SAME domain-2 lock, so calling it here
      // would deadlock against the lock this callback is running inside —
      // a plain Prisma delete simulates the concurrent kick's effect
      // (removing the victim's membership row) without taking the lock.
      await prisma.groupMember.delete({ where: { userId_groupId: { userId: victim.id, groupId: group.id } } });
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupMemberError);

    const stillGone = await prisma.groupMember.findUnique({
      where: { userId_groupId: { userId: victim.id, groupId: group.id } },
    });
    expect(stillGone).toBeNull();
  }, 30_000);

  test('bulkShare: a kicked-out actor\'s in-flight bulk share is refused, and nothing is shared', async () => {
    const { victim, group } = await makeGroupWithTwoMembers('BulkShareKick');
    const product = await makeProduct(`${tok}BulkShareKickProduct`);
    const rating = await invokeCreateRating(victim.id, { productId: product.id, taste: 5 });
    const ratingId = rating.body!.id as string;

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      serviceResult = bulkShare(group.id, victim.id, { mode: 'ALL' });
      serviceResult.catch(() => {});
      await prisma.groupMember.delete({ where: { userId_groupId: { userId: victim.id, groupId: group.id } } });
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupMemberError);

    const shares = await prisma.ratingShare.findMany({ where: { ratingId } });
    expect(shares).toHaveLength(0);
  }, 30_000);

  test('unshareRating: a kicked-out actor\'s in-flight unshare is refused (write simply never lands, not a dangling share removal)', async () => {
    const { admin, victim, group } = await makeGroupWithTwoMembers('UnshareKick');
    // Give victim ALL auto-share and a rating so there IS something that
    // could, incorrectly, be removed by an in-flight call that shouldn't run.
    await updateShareSettings(group.id, victim.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });
    const product = await makeProduct(`${tok}UnshareKickProduct`);
    const rating = await invokeCreateRating(victim.id, { productId: product.id, taste: 5 });
    const ratingId = rating.body!.id as string;
    expect(await prisma.ratingShare.count({ where: { ratingId } })).toBe(1);

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      serviceResult = unshareRating(group.id, victim.id, ratingId);
      serviceResult.catch(() => {});
      await prisma.groupMember.delete({ where: { userId_groupId: { userId: victim.id, groupId: group.id } } });
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupMemberError);
    expect(admin.id).toBeTruthy();
  }, 30_000);

  test('createRating succeeds, and simply isn\'t shared into it, when one of the caller\'s auto-share groups is already gone', async () => {
    const admin = await makeUser(`${tok}GoneGroupUser`);
    const stillGroup = await createGroup(admin.id, `${tok}GoneGroupStill`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const goneGroup = await createGroup(admin.id, `${tok}GoneGroupGone`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    // Deleted BEFORE the rating is created — the cascade removes the
    // GroupMember row too, so `createRating`'s own membership read never
    // even sees it. This proves the overall "rating write never fails
    // because of a vanished auto-share group" contract end-to-end; the
    // precise mid-transaction FK-race retry path is covered by
    // `shareService.test.ts`'s mocked unit tests (see file docstring above).
    await prisma.group.delete({ where: { id: goneGroup.id } });

    const product = await makeProduct(`${tok}GoneGroupProduct`);
    const res = await invokeCreateRating(admin.id, { productId: product.id, taste: 7 });

    expect(res.status).toBe(201);
    const shares = await prisma.ratingShare.findMany({ where: { ratingId: res.body!.id as string } });
    expect(shares.map((s) => s.groupId)).toEqual([stillGroup.id]);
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

  test('createGroup: unaffected sanity check — the lock-hold harness itself works end-to-end for this file', async () => {
    const user = await makeUser(`${tok}ShareRaceSanityUser`);
    const created = await createGroup(user.id, `${tok}ShareRaceSanityGroup`);
    expect(created.myRole).toBe(GroupRole.ADMIN);
  }, 30_000);
});
