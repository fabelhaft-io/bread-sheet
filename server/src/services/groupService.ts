import prisma from '../db.js';
import { Prisma } from '../generated/prisma_client/client.js';
import { GroupRole } from '../generated/prisma_client/enums.js';
import { MAX_GROUPS_PER_USER, MAX_MEMBERS_PER_GROUP } from '../constants/groupConfig.js';
import { generateInviteCode, normalizeInviteCode } from './inviteCode.js';

/**
 * TICKET-P6-002 Slice A — group membership. Sharing (`RatingShare`,
 * `autoShare`, share-settings, bulk shares, activity, the ratings-summary
 * endpoint) is Slice C and lives nowhere in this file.
 *
 * **Concurrency strategy.** Every mutation that must respect a cross-row
 * invariant (the 20-groups-per-user cap, the 100-members-per-group cap, "the
 * last admin can't leave/be demoted") runs inside a transaction that first
 * takes a Postgres advisory lock (`pg_advisory_xact_lock`, auto-released at
 * commit/rollback — no explicit unlock needed) scoped to the resource the
 * invariant is actually about:
 *
 *   - domain `1` + `hashtext(userId)`  — serialises concurrent attempts by
 *     the SAME user to create or join a group (the 20-per-user cap).
 *   - domain `2` + `hashtext(groupId)` — serialises every other membership
 *     mutation on the SAME group (join, leave, kick, role change, code
 *     regeneration, rename, delete): the 100-member cap, the last-admin
 *     invariant, and "regenerating a code / deleting a group never races a
 *     concurrent join".
 *
 * `join` needs both: it must acquire domain 1 before domain 2 (the only
 * place both are taken in one transaction), so every other call site only
 * ever takes one domain — consistent lock ordering means this can't deadlock.
 * `hashtext` is a 32-bit hash; two different ids colliding only costs an
 * unnecessary bit of serialisation between unrelated operations, never a
 * correctness problem.
 */

export class UsernameRequiredError extends Error {
  readonly code = 'username_required';
  constructor() {
    super('Set a display name before creating or joining a group');
  }
}

export class GroupLimitError extends Error {
  readonly code = 'group_limit_reached';
  constructor() {
    super(`You can belong to at most ${MAX_GROUPS_PER_USER} groups`);
  }
}

export class GroupNotFoundError extends Error {
  readonly code = 'group_not_found';
  constructor() {
    super('No group matches that invite code');
  }
}

export class AlreadyMemberError extends Error {
  readonly code = 'already_member';
  constructor() {
    super('You are already a member of this group');
  }
}

export class GroupFullError extends Error {
  readonly code = 'group_full';
  constructor() {
    super(`This group already has the maximum of ${MAX_MEMBERS_PER_GROUP} members`);
  }
}

export class CannotKickSelfError extends Error {
  readonly code = 'cannot_kick_self';
  constructor() {
    super('Use "leave" to remove yourself from a group');
  }
}

export class MemberNotFoundError extends Error {
  readonly code = 'member_not_found';
  constructor() {
    super('That user is not a member of this group');
  }
}

export class LastAdminError extends Error {
  readonly code = 'last_admin';
  constructor(message: string) {
    super(message);
  }
}

export interface GroupSummary {
  id: string;
  name: string;
  createdAt: Date;
  memberCount: number;
  myRole: GroupRole;
}

export interface GroupMemberView {
  userId: string;
  username: string | null;
  role: GroupRole;
  joinedAt: Date;
}

export interface GroupDetail extends GroupSummary {
  /** Only populated when the caller is an ADMIN — see `getGroupDetail`. */
  code: string | null;
  members: GroupMemberView[];
}

export interface CreatedGroup extends GroupSummary {
  /** Always present — the creator is always an ADMIN. */
  code: string;
}

type Client = Pick<typeof prisma, 'user' | 'group' | 'groupMember' | '$transaction' | '$executeRaw'>;

async function assertHasUsername(client: Client, userId: string): Promise<void> {
  const user = await client.user.findUnique({ where: { id: userId }, select: { username: true } });
  if (!user?.username || user.username.trim().length === 0) {
    throw new UsernameRequiredError();
  }
}

/** Domain 1 — serialises this user's own group-count-affecting operations. */
async function lockUserGroupQuota(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1, hashtext(${userId}))`;
}

/** Domain 2 — serialises every membership mutation on one group. */
async function lockGroupMembership(tx: Prisma.TransactionClient, groupId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(2, hashtext(${groupId}))`;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

const MAX_CODE_ALLOCATION_ATTEMPTS = 10;

/** Inserts a `Group` row with a freshly generated code, retrying on a collision. */
async function createGroupWithUniqueCode(
  tx: Prisma.TransactionClient,
  name: string,
  createdByUserId: string,
) {
  for (let attempt = 0; attempt < MAX_CODE_ALLOCATION_ATTEMPTS; attempt++) {
    const code = generateInviteCode();
    try {
      return await tx.group.create({ data: { name, code, createdByUserId } });
    } catch (err) {
      if (isUniqueViolation(err)) continue;
      throw err;
    }
  }
  throw new Error('Could not allocate a unique invite code after several attempts');
}

/** Overwrites an existing `Group`'s code, retrying on a collision. The old code stops resolving the instant this commits. */
async function regenerateUniqueCode(tx: Prisma.TransactionClient, groupId: string): Promise<string> {
  for (let attempt = 0; attempt < MAX_CODE_ALLOCATION_ATTEMPTS; attempt++) {
    const code = generateInviteCode();
    try {
      const updated = await tx.group.update({ where: { id: groupId }, data: { code } });
      return updated.code;
    } catch (err) {
      if (isUniqueViolation(err)) continue;
      throw err;
    }
  }
  throw new Error('Could not allocate a unique invite code after several attempts');
}

/**
 * POST /api/groups. Creator becomes ADMIN. Race-safe against the
 * 20-groups-per-user cap via the domain-1 advisory lock: two concurrent
 * creates by the same user can't both pass the count check and insert.
 */
export async function createGroup(userId: string, name: string): Promise<CreatedGroup> {
  await assertHasUsername(prisma, userId);

  return prisma.$transaction(async (tx) => {
    await lockUserGroupQuota(tx, userId);

    const membershipCount = await tx.groupMember.count({ where: { userId } });
    if (membershipCount >= MAX_GROUPS_PER_USER) {
      throw new GroupLimitError();
    }

    const group = await createGroupWithUniqueCode(tx, name, userId);
    await tx.groupMember.create({ data: { userId, groupId: group.id, role: GroupRole.ADMIN } });

    return {
      id: group.id,
      name: group.name,
      createdAt: group.createdAt,
      memberCount: 1,
      myRole: GroupRole.ADMIN,
      code: group.code,
    };
  });
}

/** GET /api/groups — every group the caller belongs to, with member count and own role. */
export async function listMyGroups(userId: string): Promise<GroupSummary[]> {
  const memberships = await prisma.groupMember.findMany({
    where: { userId },
    include: { group: { include: { _count: { select: { members: true } } } } },
    orderBy: { joinedAt: 'asc' },
  });

  return memberships.map((m) => ({
    id: m.group.id,
    name: m.group.name,
    createdAt: m.group.createdAt,
    memberCount: m.group._count.members,
    myRole: m.role,
  }));
}

/**
 * GET /api/groups/:id. Caller must already be a confirmed member (the
 * `requireGroupMember` router guard runs first) — `callerRole` is what that
 * guard looked up, reused here rather than re-queried. `code` is included
 * only for an ADMIN caller; member names are returned because this is
 * already a fellow-member-only read.
 */
export async function getGroupDetail(groupId: string, callerRole: GroupRole): Promise<GroupDetail> {
  const group = await prisma.group.findUniqueOrThrow({
    where: { id: groupId },
    include: {
      members: {
        orderBy: { joinedAt: 'asc' },
        include: { user: { select: { username: true } } },
      },
    },
  });

  return {
    id: group.id,
    name: group.name,
    createdAt: group.createdAt,
    memberCount: group.members.length,
    myRole: callerRole,
    code: callerRole === GroupRole.ADMIN ? group.code : null,
    members: group.members.map((m) => ({
      userId: m.userId,
      username: m.user.username,
      role: m.role,
      joinedAt: m.joinedAt,
    })),
  };
}

/** PATCH /api/groups/:id — rename. No cross-row invariant, so no advisory lock is needed. */
export async function renameGroup(groupId: string, name: string): Promise<GroupSummary> {
  const group = await prisma.group.update({
    where: { id: groupId },
    data: { name },
    include: { _count: { select: { members: true } } },
  });
  return {
    id: group.id,
    name: group.name,
    createdAt: group.createdAt,
    memberCount: group._count.members,
    myRole: GroupRole.ADMIN, // only an ADMIN can reach this (route guard)
  };
}

/**
 * DELETE /api/groups/:id. Cascades `GroupMember` rows (schema `onDelete:
 * Cascade`); `Rating` has no FK to either table, so ratings are untouched by
 * construction. Wrapped in the group's advisory lock so a join racing the
 * delete resolves cleanly as "unknown code" (the group is simply gone by
 * the time the joiner's own lock acquisition succeeds) instead of a
 * dangling-FK error.
 */
export async function deleteGroup(groupId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await tx.group.delete({ where: { id: groupId } });
  });
}

/**
 * POST /api/groups/join. Unknown/garbled codes and "this code's group no
 * longer exists" collapse to the same `GroupNotFoundError` — a 404 that
 * reveals nothing about which case it was.
 */
export async function joinGroup(userId: string, rawCode: string): Promise<GroupSummary> {
  await assertHasUsername(prisma, userId);
  const code = normalizeInviteCode(rawCode);

  return prisma.$transaction(async (tx) => {
    await lockUserGroupQuota(tx, userId);
    const membershipCount = await tx.groupMember.count({ where: { userId } });
    if (membershipCount >= MAX_GROUPS_PER_USER) {
      throw new GroupLimitError();
    }

    const group = await tx.group.findUnique({ where: { code } });
    if (!group) {
      throw new GroupNotFoundError();
    }

    await lockGroupMembership(tx, group.id);

    const existing = await tx.groupMember.findUnique({
      where: { userId_groupId: { userId, groupId: group.id } },
    });
    if (existing) {
      throw new AlreadyMemberError();
    }

    const memberCount = await tx.groupMember.count({ where: { groupId: group.id } });
    if (memberCount >= MAX_MEMBERS_PER_GROUP) {
      throw new GroupFullError();
    }

    await tx.groupMember.create({ data: { userId, groupId: group.id, role: GroupRole.MEMBER } });

    return {
      id: group.id,
      name: group.name,
      createdAt: group.createdAt,
      memberCount: memberCount + 1,
      myRole: GroupRole.MEMBER,
    };
  });
}

/** Admin rows currently in the group, row-locked for the duration of the enclosing transaction. */
async function lockedAdminIds(tx: Prisma.TransactionClient, groupId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "GroupMember" WHERE "groupId" = ${groupId} AND "role" = 'ADMIN'::"GroupRole" FOR UPDATE
  `;
  return rows.map((r) => r.id);
}

/**
 * DELETE /api/groups/:id/members/me. The last ADMIN of a group with other
 * members cannot leave (`409`) until they promote someone; the last member
 * overall leaving deletes the group. Race-safe: `lockGroupMembership` is
 * taken before anything is read, so two concurrent leave attempts on the
 * same group (e.g. the only two members both leaving at once) are fully
 * serialised.
 */
export async function leaveGroup(groupId: string, userId: string): Promise<{ groupDeleted: boolean }> {
  return prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);

    const membership = await tx.groupMember.findUnique({
      where: { userId_groupId: { userId, groupId } },
    });
    if (!membership) {
      throw new MemberNotFoundError();
    }

    if (membership.role === GroupRole.ADMIN) {
      const adminIds = await lockedAdminIds(tx, groupId);
      if (adminIds.length <= 1) {
        const totalMembers = await tx.groupMember.count({ where: { groupId } });
        if (totalMembers > 1) {
          throw new LastAdminError(
            'You are the last admin. Promote another member to admin before leaving.',
          );
        }
        // Sole admin, sole member: leaving removes the group entirely.
        await tx.group.delete({ where: { id: groupId } });
        return { groupDeleted: true };
      }
    }

    await tx.groupMember.delete({ where: { id: membership.id } });
    const remaining = await tx.groupMember.count({ where: { groupId } });
    if (remaining === 0) {
      await tx.group.delete({ where: { id: groupId } });
      return { groupDeleted: true };
    }
    return { groupDeleted: false };
  });
}

/**
 * DELETE /api/groups/:id/members/:userId. Kicking yourself is refused
 * outright (use leave) before any lock is taken — it is a shape error, not a
 * state one. Because the acting admin is never the target, kicking can
 * never reduce the admin count to zero on its own (the actor remains), so
 * no last-admin check applies here.
 */
export async function kickMember(groupId: string, actingAdminUserId: string, targetUserId: string): Promise<void> {
  if (actingAdminUserId === targetUserId) {
    throw new CannotKickSelfError();
  }

  await prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    const target = await tx.groupMember.findUnique({
      where: { userId_groupId: { userId: targetUserId, groupId } },
    });
    if (!target) {
      throw new MemberNotFoundError();
    }
    await tx.groupMember.delete({ where: { id: target.id } });
  });
}

/**
 * PATCH /api/groups/:id/members/:userId — role change. Demoting the sole
 * ADMIN is always rejected (`409`), independent of how many other members
 * exist: unlike leaving, a demotion keeps the group alive, and a group with
 * zero admins could never again reach any admin-only route (including this
 * one), permanently locking it. A sole admin who is also the sole member can
 * still leave — that deletes the whole group instead of stranding it, and
 * stays in `leaveGroup` above.
 */
export async function changeMemberRole(
  groupId: string,
  targetUserId: string,
  newRole: GroupRole,
): Promise<GroupMemberView> {
  return prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);

    const target = await tx.groupMember.findUnique({
      where: { userId_groupId: { userId: targetUserId, groupId } },
      include: { user: { select: { username: true } } },
    });
    if (!target) {
      throw new MemberNotFoundError();
    }

    if (target.role === newRole) {
      return { userId: target.userId, username: target.user.username, role: target.role, joinedAt: target.joinedAt };
    }

    if (target.role === GroupRole.ADMIN && newRole === GroupRole.MEMBER) {
      const adminIds = await lockedAdminIds(tx, groupId);
      if (adminIds.length <= 1) {
        throw new LastAdminError('You are the last admin. Promote another member first.');
      }
    }

    const updated = await tx.groupMember.update({
      where: { id: target.id },
      data: { role: newRole },
      include: { user: { select: { username: true } } },
    });
    return {
      userId: updated.userId,
      username: updated.user.username,
      role: updated.role,
      joinedAt: updated.joinedAt,
    };
  });
}

/** POST /api/groups/:id/code/regenerate — the previous code stops resolving the instant this commits. */
export async function regenerateInviteCode(groupId: string): Promise<string> {
  return prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    return regenerateUniqueCode(tx, groupId);
  });
}
