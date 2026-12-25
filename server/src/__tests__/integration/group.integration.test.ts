import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Response, NextFunction } from 'express';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';
import type { GroupScopedRequest } from '../../middlewares/groupAuth.js';

/**
 * TICKET-P6-002 fix-cycle-1, finding F2. `generateInviteCode` is replaced by
 * a controllable spy so a specific test can force exactly one real
 * collision against a real unique-indexed `Group.code` column — every other
 * call (including every OTHER test in this file, which never overrides the
 * mock) falls through to the real implementation via `mockImplementation`,
 * so this has no effect on anything else. `vi.hoisted` is required because
 * `vi.mock` factories run before the rest of this module's top-level code.
 */
const mockGenerateInviteCode = vi.hoisted(() => vi.fn());
vi.mock('../../services/inviteCode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/inviteCode.js')>();
  mockGenerateInviteCode.mockImplementation(actual.generateInviteCode);
  return { ...actual, generateInviteCode: mockGenerateInviteCode };
});

/**
 * Real-Postgres proofs for group membership (TICKET-P6-002 Slice A) that a
 * mocked-`db.js` unit test can't give: the two advisory-lock-guarded caps
 * actually hold under concurrency, the last-admin invariant holds under
 * concurrency, deleting a group cascades memberships but never ratings, and
 * invite-code normalisation/regeneration behave against a real unique
 * column.
 */
describe.skipIf(!hasIntegrationDbEnv())('group membership — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let createGroup: typeof import('../../services/groupService.js')['createGroup'];
  let joinGroup: typeof import('../../services/groupService.js')['joinGroup'];
  let leaveGroup: typeof import('../../services/groupService.js')['leaveGroup'];
  let deleteGroup: typeof import('../../services/groupService.js')['deleteGroup'];
  let regenerateInviteCode: typeof import('../../services/groupService.js')['regenerateInviteCode'];
  let GroupLimitError: typeof import('../../services/groupService.js')['GroupLimitError'];
  let GroupFullError: typeof import('../../services/groupService.js')['GroupFullError'];
  let GroupNotFoundError: typeof import('../../services/groupService.js')['GroupNotFoundError'];
  let LastAdminError: typeof import('../../services/groupService.js')['LastAdminError'];
  let GroupRole: typeof import('../../generated/prisma_client/enums.js')['GroupRole'];
  let MAX_GROUPS_PER_USER: number;
  let MAX_MEMBERS_PER_GROUP: number;

  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({
      createGroup,
      joinGroup,
      leaveGroup,
      deleteGroup,
      regenerateInviteCode,
      GroupLimitError,
      GroupFullError,
      GroupNotFoundError,
      LastAdminError,
    } = await import('../../services/groupService.js'));
    ({ GroupRole } = await import('../../generated/prisma_client/enums.js'));
    ({ MAX_GROUPS_PER_USER, MAX_MEMBERS_PER_GROUP } = await import('../../constants/groupConfig.js'));
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function makeUser(username: string) {
    return prisma.user.create({ data: { username } });
  }

  /** Inserts `count` distinct pre-existing group memberships for `userId`, bypassing the service layer (fast fixture setup). */
  async function seedMemberships(userId: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const group = await prisma.group.create({
        data: { name: `${tok}Filler${i}`, code: `${tok.slice(0, 4).toUpperCase()}${i.toString().padStart(4, '0')}` },
      });
      await prisma.groupMember.create({ data: { userId, groupId: group.id, role: GroupRole.MEMBER } });
    }
  }

  test('20-groups-per-user cap holds under concurrent creates (never exceeded, never short)', async () => {
    const user = await makeUser(`${tok}CapUser`);
    await seedMemberships(user.id, MAX_GROUPS_PER_USER - 2); // 2 slots left

    const attempts = await Promise.allSettled([
      createGroup(user.id, `${tok}Race1`),
      createGroup(user.id, `${tok}Race2`),
      createGroup(user.id, `${tok}Race3`),
    ]);

    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(GroupLimitError);

    const finalCount = await prisma.groupMember.count({ where: { userId: user.id } });
    expect(finalCount).toBe(MAX_GROUPS_PER_USER);
  }, 30_000);

  test('100-members-per-group cap holds under concurrent joins (never exceeded, never short)', async () => {
    const admin = await makeUser(`${tok}FullAdmin`);
    const group = await createGroup(admin.id, `${tok}FullGroup`);
    await seedGroupMembers(group.id, MAX_MEMBERS_PER_GROUP - 1 - 2); // admin + filler = cap - 2, leaving 2 slots

    const joiners = await Promise.all([
      makeUser(`${tok}Joiner1`),
      makeUser(`${tok}Joiner2`),
      makeUser(`${tok}Joiner3`),
    ]);

    const attempts = await Promise.allSettled(joiners.map((u) => joinGroup(u.id, group.code)));
    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(GroupFullError);

    const finalCount = await prisma.groupMember.count({ where: { groupId: group.id } });
    expect(finalCount).toBe(MAX_MEMBERS_PER_GROUP);

    async function seedGroupMembers(groupId: string, count: number): Promise<void> {
      for (let i = 0; i < count; i++) {
        const filler = await makeUser(`${tok}Filler${i}`);
        await prisma.groupMember.create({ data: { userId: filler.id, groupId, role: GroupRole.MEMBER } });
      }
    }
  }, 30_000);

  test('two admins leaving at once never strands a group with a member and zero admins', async () => {
    const [admin1, admin2, member] = await Promise.all([
      makeUser(`${tok}Admin1`),
      makeUser(`${tok}Admin2`),
      makeUser(`${tok}PlainMember`),
    ]);
    const group = await prisma.group.create({ data: { name: `${tok}TwoAdmins`, code: `${tok.slice(0, 8).toUpperCase()}` } });
    await prisma.groupMember.createMany({
      data: [
        { userId: admin1.id, groupId: group.id, role: GroupRole.ADMIN },
        { userId: admin2.id, groupId: group.id, role: GroupRole.ADMIN },
        { userId: member.id, groupId: group.id, role: GroupRole.MEMBER },
      ],
    });

    const attempts = await Promise.allSettled([
      leaveGroup(group.id, admin1.id),
      leaveGroup(group.id, admin2.id),
    ]);

    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected');
    // Exactly one admin's leave is let through (whichever wins the group's
    // advisory lock first) — the other is refused outright, because letting
    // both through would have left `member` alone in a group with no admin
    // able to ever again reach an admin-only route.
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(LastAdminError);

    const remaining = await prisma.groupMember.findMany({ where: { groupId: group.id } });
    expect(remaining).toHaveLength(2);
    expect(remaining.filter((m) => m.role === GroupRole.ADMIN)).toHaveLength(1);
    expect(remaining.some((m) => m.userId === member.id)).toBe(true);
  }, 30_000);

  test('deleting a group cascades GroupMember rows but leaves Rating and User rows untouched', async () => {
    const user = await makeUser(`${tok}CascadeUser`);
    const group = await createGroup(user.id, `${tok}CascadeGroup`);
    const product = await prisma.product.create({
      data: { kind: 'PACKAGED', name: `${tok}CascadeProduct`, status: 'VERIFIED', submittedByUserId: user.id },
    });
    const rating = await prisma.rating.create({
      data: { userId: user.id, productId: product.id, score: 7.5, taste: 7.5 },
    });

    await deleteGroup(group.id, user.id);

    const members = await prisma.groupMember.findMany({ where: { groupId: group.id } });
    expect(members).toHaveLength(0);

    const stillUser = await prisma.user.findUnique({ where: { id: user.id } });
    expect(stillUser).not.toBeNull();

    const stillRating = await prisma.rating.findUnique({ where: { id: rating.id } });
    expect(stillRating).not.toBeNull();
    expect(stillRating?.productId).toBe(product.id);
  }, 30_000);

  test('join accepts a code with lowercase letters, spaces and dashes', async () => {
    const admin = await makeUser(`${tok}NormAdmin`);
    const created = await createGroup(admin.id, `${tok}NormGroup`);
    const joiner = await makeUser(`${tok}NormJoiner`);

    const messy = created.code
      .toLowerCase()
      .split('')
      .map((ch, i) => (i % 2 === 0 ? ` ${ch}` : `-${ch}`))
      .join('');

    const result = await joinGroup(joiner.id, messy);
    expect(result.id).toBe(created.id);

    const membership = await prisma.groupMember.findUnique({
      where: { userId_groupId: { userId: joiner.id, groupId: created.id } },
    });
    expect(membership).not.toBeNull();
  }, 30_000);

  test('regenerating the invite code invalidates the old code immediately', async () => {
    const admin = await makeUser(`${tok}RegenAdmin`);
    const created = await createGroup(admin.id, `${tok}RegenGroup`);
    const oldCode = created.code;

    const newCode = await regenerateInviteCode(created.id, admin.id);
    expect(newCode).not.toBe(oldCode);

    const joiner = await makeUser(`${tok}RegenJoiner`);
    await expect(joinGroup(joiner.id, oldCode)).rejects.toBeInstanceOf(GroupNotFoundError);

    const result = await joinGroup(joiner.id, newCode);
    expect(result.id).toBe(created.id);
  }, 30_000);

  describe('invite-code collision retry actually retries (fix-cycle-1 F2)', () => {
    // A `P2002` inside a Prisma interactive transaction used to abort the
    // whole transaction, so the "retry" loop's next statement threw P2039
    // ("transaction already closed") instead of a second unique violation —
    // the caller saw a bare 500, not a successful retry. These tests force a
    // REAL collision against the real `Group.code` unique index and assert
    // the call still succeeds, having actually retried (not merely returned
    // the colliding code by coincidence).
    test('createGroup retries with a fresh code when the first generated code is already taken', async () => {
      const takenCode = `${tok.slice(0, 4).toUpperCase()}TAKN`.slice(0, 8).padEnd(8, 'X');
      await prisma.group.create({ data: { name: `${tok}Collider1`, code: takenCode } });

      mockGenerateInviteCode.mockClear();
      mockGenerateInviteCode.mockImplementationOnce(() => takenCode);

      const user = await makeUser(`${tok}CreateCollisionUser`);
      const created = await createGroup(user.id, `${tok}CreateCollisionGroup`);

      expect(created.code).not.toBe(takenCode);
      expect(mockGenerateInviteCode.mock.calls.length).toBeGreaterThanOrEqual(2);

      const row = await prisma.group.findUniqueOrThrow({ where: { id: created.id } });
      expect(row.code).toBe(created.code);
    }, 30_000);

    test('regenerateInviteCode retries with a fresh code when the first generated code is already taken', async () => {
      const takenCode = `${tok.slice(0, 4).toUpperCase()}TAK2`.slice(0, 8).padEnd(8, 'Y');
      await prisma.group.create({ data: { name: `${tok}Collider2`, code: takenCode } });

      const admin = await makeUser(`${tok}RegenCollisionAdmin`);
      const created = await createGroup(admin.id, `${tok}RegenCollisionGroup`);
      const originalCode = created.code;

      mockGenerateInviteCode.mockClear();
      mockGenerateInviteCode.mockImplementationOnce(() => takenCode);

      const newCode = await regenerateInviteCode(created.id, admin.id);

      expect(newCode).not.toBe(takenCode);
      expect(newCode).not.toBe(originalCode);
      expect(mockGenerateInviteCode.mock.calls.length).toBeGreaterThanOrEqual(2);

      const row = await prisma.group.findUniqueOrThrow({ where: { id: created.id } });
      expect(row.code).toBe(newCode);
    }, 30_000);
  });

  describe('requireGroupMember / requireGroupAdmin against real rows (not a mocked db.js)', () => {
    function invokeGuard(
      guard: typeof import('../../middlewares/groupAuth.js')['requireGroupMember'],
      userId: string,
      groupId: string,
    ) {
      const req = { user: { id: userId, isAnonymous: false }, params: { id: groupId } } as unknown as GroupScopedRequest;
      const result = { status: undefined as number | undefined, body: undefined as unknown };
      const res = {
        status: (code: number) => {
          result.status = code;
          return res;
        },
        json: (body: unknown) => {
          result.body = body;
        },
      } as unknown as Response;
      let nextCalled = false;
      const next: NextFunction = (err) => {
        if (err) throw err;
        nextCalled = true;
      };
      return guard(req, res, next).then(() => ({ ...result, nextCalled, req }));
    }

    test('requireGroupMember passes a real member through and attaches the membership row', async () => {
      const { requireGroupMember } = await import('../../middlewares/groupAuth.js');
      const admin = await makeUser(`${tok}GuardAdmin1`);
      const group = await createGroup(admin.id, `${tok}GuardGroup1`);

      const outcome = await invokeGuard(requireGroupMember, admin.id, group.id);
      expect(outcome.nextCalled).toBe(true);
      expect(outcome.status).toBeUndefined();
      expect(outcome.req.groupMembership?.role).toBe(GroupRole.ADMIN);
    }, 30_000);

    test('requireGroupMember 403s a real stranger to a real group', async () => {
      const { requireGroupMember } = await import('../../middlewares/groupAuth.js');
      const admin = await makeUser(`${tok}GuardAdmin2`);
      const group = await createGroup(admin.id, `${tok}GuardGroup2`);
      const stranger = await makeUser(`${tok}GuardStranger2`);

      const outcome = await invokeGuard(requireGroupMember, stranger.id, group.id);
      expect(outcome.nextCalled).toBe(false);
      expect(outcome.status).toBe(403);
      expect(outcome.body).toEqual({ code: 'not_a_group_member', message: 'You are not a member of this group' });
    }, 30_000);

    test('requireGroupAdmin 403s a real plain MEMBER of a real group', async () => {
      const { requireGroupAdmin } = await import('../../middlewares/groupAuth.js');
      const admin = await makeUser(`${tok}GuardAdmin3`);
      const group = await createGroup(admin.id, `${tok}GuardGroup3`);
      const member = await makeUser(`${tok}GuardMember3`);
      await joinGroup(member.id, group.code);

      const outcome = await invokeGuard(requireGroupAdmin, member.id, group.id);
      expect(outcome.nextCalled).toBe(false);
      expect(outcome.status).toBe(403);
      expect(outcome.body).toEqual({ code: 'group_admin_required', message: 'Only a group admin can do that' });
    }, 30_000);

    test('requireGroupAdmin passes a real ADMIN through', async () => {
      const { requireGroupAdmin } = await import('../../middlewares/groupAuth.js');
      const admin = await makeUser(`${tok}GuardAdmin4`);
      const group = await createGroup(admin.id, `${tok}GuardGroup4`);

      const outcome = await invokeGuard(requireGroupAdmin, admin.id, group.id);
      expect(outcome.nextCalled).toBe(true);
      expect(outcome.status).toBeUndefined();
    }, 30_000);
  });
});
