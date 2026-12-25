import prisma from '../db.js';
import { Prisma } from '../generated/prisma_client/client.js';
import { GroupAutoShare, GroupRole } from '../generated/prisma_client/enums.js';
import { MAX_GROUPS_PER_USER, MAX_MEMBERS_PER_GROUP } from '../constants/groupConfig.js';
import { generateInviteCode, normalizeInviteCode } from './inviteCode.js';
import { assertOwnCategoryIds } from './autoShareValidation.js';
import type { ShareSettingsInput } from '../validators/shareValidator.js';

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
 *
 * **Authorization is re-checked inside the lock, not trusted from the
 * router (fix-cycle-1, finding F1).** The `requireGroupAdmin` router guard
 * (`middlewares/groupAuth.ts`) looks up the actor's membership BEFORE this
 * module's transaction even opens; a demotion or kick that commits in the
 * gap between that lookup and this module taking its advisory lock is
 * invisible to a write that only trusts the guard. Every admin-only mutation
 * (`renameGroup`, `deleteGroup`, `kickMember`, `changeMemberRole`,
 * `regenerateInviteCode`) therefore calls `assertActingAdmin` AFTER taking
 * `lockGroupMembership`, re-reading the actor's own row and throwing
 * `NotGroupAdminError` (the same `403 group_admin_required` body the guard
 * itself answers with) if it is no longer `ADMIN`. `leaveGroup` and
 * `joinGroup` already re-derive every invariant from a fresh, lock-protected
 * read of the ACTOR's own row (never from a value the router guard
 * computed), so they needed no equivalent change.
 *
 * **Invite-code collisions retry the whole transaction, not a statement
 * inside one (fix-cycle-1, finding F2).** A `P2002` inside a Prisma
 * interactive transaction aborts the transaction — there are no
 * per-statement savepoints — so `createGroup`/`regenerateInviteCode` run
 * each attempt in its OWN `prisma.$transaction` via
 * `runWithFreshCodePerAttempt`, generating a fresh code (and, for
 * `regenerateInviteCode`, re-taking the lock and re-asserting the actor is
 * still admin) every time.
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

/**
 * TICKET-P6-002 fix-cycle-1, finding F1. The router's `requireGroupAdmin`
 * guard looks up the actor's membership **before** the service's transaction
 * even opens; if the actor is demoted (or kicked) in the gap between that
 * lookup and the service taking its advisory lock, the guard's decision is
 * stale and the write must not trust it. Every admin-only write therefore
 * re-reads the actor's own membership row *after* taking `lockGroupMembership`
 * (see `assertActingAdmin`) and throws this error — mapped by the controller
 * to the exact same `403 { code: 'group_admin_required', ... }` body the
 * guard itself answers with, so a client can't tell "never was an admin"
 * apart from "was demoted mid-request".
 */
export class NotGroupAdminError extends Error {
  readonly code = 'group_admin_required';
  constructor() {
    super('Only a group admin can do that');
  }
}

/**
 * TICKET-P6-002 fix-cycle-1, finding F6. `getGroupDetail` used
 * `findUniqueOrThrow`, so a group deleted in the race window between the
 * router's `requireGroupMember` guard and this read answered `404` instead
 * of the uniform `403` every other group endpoint gives a non-member (and
 * which an outsider cannot distinguish from "this id was never real" — see
 * `middlewares/groupAuth.ts`). Mapped by the controller to the exact same
 * `403 { code: 'not_a_group_member', ... }` body the guard answers with.
 */
export class NotGroupMemberError extends Error {
  readonly code = 'not_a_group_member';
  constructor() {
    super('You are not a member of this group');
  }
}

// TICKET-P6-002 Slice C — every group summary/detail now carries the
// CALLER's OWN share settings for that group ("my groups + memberCount,
// myRole, my share settings" per the endpoint table). This is always the
// caller's own `GroupMember` row, never another member's.
export interface GroupSummary {
  id: string;
  name: string;
  createdAt: Date;
  memberCount: number;
  myRole: GroupRole;
  autoShare: GroupAutoShare;
  autoShareCategories: string[];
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

/**
 * Domain 2 — serialises every membership mutation on one group. Exported
 * (Slice A kept it private) so `shareService.ts`'s own writes
 * (share-settings, bulk share, unshare) can join the SAME lock domain as
 * every membership mutation above — a kick/leave racing one of those writes
 * is then fully serialised against it, which is what makes
 * `assertActingMember` below race-safe for the same fix-cycle-1-F1 reason
 * `assertActingAdmin` already is.
 */
export async function lockGroupMembership(tx: Prisma.TransactionClient, groupId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(2, hashtext(${groupId}))`;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Re-reads the ACTOR's own membership row inside the already-locked
 * transaction and requires `ADMIN` — see `NotGroupAdminError`'s docstring
 * for why this is necessary even though every call site's route is already
 * behind the `requireGroupAdmin` router guard. Must run after
 * `lockGroupMembership`: the advisory lock is what guarantees a concurrent
 * demotion (itself going through `changeMemberRole`, which takes the same
 * lock) is either fully visible here or hasn't started yet — never half
 * landed.
 */
async function assertActingAdmin(
  tx: Prisma.TransactionClient,
  groupId: string,
  actingUserId: string,
): Promise<void> {
  const actor = await tx.groupMember.findUnique({
    where: { userId_groupId: { userId: actingUserId, groupId } },
    select: { role: true },
  });
  if (!actor || actor.role !== GroupRole.ADMIN) {
    throw new NotGroupAdminError();
  }
}

/**
 * TICKET-P6-002 Slice C — the plain-member analogue of `assertActingAdmin`,
 * for the three sharing writes (`updateShareSettings`, `bulkShare`,
 * `unshareRating`) that the ticket requires to "recheck membership inside
 * the group's advisory lock, so a member who is kicked or leaves during a
 * request can't leave shares behind": the router's `requireGroupMember`
 * guard runs BEFORE this module's transaction opens, so a kick/leave that
 * commits in the gap is invisible to a write that only trusts the guard —
 * same race `assertActingAdmin` closes for admin-only writes. Must run
 * after `lockGroupMembership`, for the same reason.
 */
export async function assertActingMember(
  tx: Prisma.TransactionClient,
  groupId: string,
  actingUserId: string,
): Promise<void> {
  const actor = await tx.groupMember.findUnique({
    where: { userId_groupId: { userId: actingUserId, groupId } },
    select: { id: true },
  });
  if (!actor) {
    throw new NotGroupMemberError();
  }
}

const MAX_CODE_ALLOCATION_ATTEMPTS = 10;

/**
 * TICKET-P6-002 fix-cycle-1, finding F2. A `P2002` inside a Prisma
 * interactive transaction aborts that transaction outright — there are no
 * per-statement savepoints — so a retry loop whose `catch` just runs another
 * statement on the SAME `tx` is dead code: the retry's own insert/update then
 * throws `P2039` ("transaction already closed"), which isn't a unique
 * violation, and that's what callers actually saw. The fix is to retry the
 * WHOLE transaction, not a statement inside one: each attempt below opens
 * its own `prisma.$transaction`, generates a fresh code, and only continues
 * the loop (into a brand-new transaction) on an actual collision.
 */
async function runWithFreshCodePerAttempt<T>(
  attempt: (tx: Prisma.TransactionClient, code: string) => Promise<T>,
): Promise<T> {
  for (let i = 0; i < MAX_CODE_ALLOCATION_ATTEMPTS; i++) {
    const code = generateInviteCode();
    try {
      return await prisma.$transaction((tx) => attempt(tx, code));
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
 * creates by the same user can't both pass the count check and insert. Each
 * invite-code collision retries the ENTIRE transaction (fix-cycle-1 F2 — see
 * `runWithFreshCodePerAttempt`), including the cap check, which is cheap and
 * correct to redo.
 */
const DEFAULT_SHARE_SETTINGS: ShareSettingsInput = {
  autoShare: GroupAutoShare.NONE,
  autoShareCategories: [],
};

export async function createGroup(
  userId: string,
  name: string,
  shareSettings: ShareSettingsInput = DEFAULT_SHARE_SETTINGS,
): Promise<CreatedGroup> {
  await assertHasUsername(prisma, userId);
  // TICKET-P6-002 Slice C — the founder picks their OWN share settings for
  // the group they are about to create. Checked fresh on every retry attempt
  // below (cheap, and correct to redo — a category deleted between attempts
  // must still be caught).
  await assertOwnCategoryIds(prisma, userId, shareSettings.autoShareCategories);

  return runWithFreshCodePerAttempt(async (tx, code) => {
    await lockUserGroupQuota(tx, userId);

    const membershipCount = await tx.groupMember.count({ where: { userId } });
    if (membershipCount >= MAX_GROUPS_PER_USER) {
      throw new GroupLimitError();
    }

    const group = await tx.group.create({ data: { name, code, createdByUserId: userId } });
    await tx.groupMember.create({
      data: {
        userId,
        groupId: group.id,
        role: GroupRole.ADMIN,
        autoShare: shareSettings.autoShare,
        autoShareCategories: shareSettings.autoShareCategories,
      },
    });

    return {
      id: group.id,
      name: group.name,
      createdAt: group.createdAt,
      memberCount: 1,
      myRole: GroupRole.ADMIN,
      autoShare: shareSettings.autoShare,
      autoShareCategories: shareSettings.autoShareCategories,
      code: group.code,
    };
  });
}

/** GET /api/groups — every group the caller belongs to, with member count, own role and own share settings. */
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
    autoShare: m.autoShare,
    autoShareCategories: m.autoShareCategories,
  }));
}

/**
 * GET /api/groups/:id. Caller must already be a confirmed member (the
 * `requireGroupMember` router guard runs first) — `callerMembership` is the
 * exact row that guard looked up (TICKET-P6-002 Slice C: now including the
 * caller's own `autoShare`/`autoShareCategories`), reused here rather than
 * re-queried. `code` is included only for an ADMIN caller; member names are
 * returned because this is already a fellow-member-only read.
 */
export async function getGroupDetail(
  groupId: string,
  callerMembership: Pick<GroupMembershipRowForDetail, 'role' | 'autoShare' | 'autoShareCategories'>,
): Promise<GroupDetail> {
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    include: {
      members: {
        orderBy: { joinedAt: 'asc' },
        include: { user: { select: { username: true } } },
      },
    },
  });
  // fix-cycle-1 F6: a group deleted in the race window between the router
  // guard's lookup and this read used to 404 here (`findUniqueOrThrow`) —
  // the one crack in an otherwise uniform "403, never 404" existence-hiding
  // story. The membership row is cascaded with the group, so the NEXT
  // request against this id correctly 403s as `not_a_group_member`; this
  // just makes THIS request answer the same way instead of leaking a 404.
  if (!group) {
    throw new NotGroupMemberError();
  }

  return {
    id: group.id,
    name: group.name,
    createdAt: group.createdAt,
    memberCount: group.members.length,
    myRole: callerMembership.role,
    autoShare: callerMembership.autoShare,
    autoShareCategories: callerMembership.autoShareCategories,
    code: callerMembership.role === GroupRole.ADMIN ? group.code : null,
    members: group.members.map((m) => ({
      userId: m.userId,
      username: m.user.username,
      role: m.role,
      joinedAt: m.joinedAt,
    })),
  };
}

/** The subset of `GroupMembershipRow` (`middlewares/groupAuth.ts`) `getGroupDetail` needs. */
export interface GroupMembershipRowForDetail {
  role: GroupRole;
  autoShare: GroupAutoShare;
  autoShareCategories: string[];
}

/**
 * PATCH /api/groups/:id — rename. Rename itself has no cross-row invariant,
 * but fix-cycle-1 F1 means every admin-only write now needs the group's
 * advisory lock anyway, purely to make the actor re-check below
 * race-safe against a concurrent demotion (which takes the same lock).
 */
export async function renameGroup(groupId: string, actingUserId: string, name: string): Promise<GroupSummary> {
  return prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await assertActingAdmin(tx, groupId, actingUserId);

    // TICKET-P6-002 Slice C — `GroupSummary` now carries the caller's own
    // share settings; `assertActingAdmin` confirms the row exists and is
    // ADMIN but doesn't return it, so re-read it here (same lock, so no new
    // race) purely for these two fields, which renaming never touches.
    const actor = await tx.groupMember.findUniqueOrThrow({
      where: { userId_groupId: { userId: actingUserId, groupId } },
      select: { autoShare: true, autoShareCategories: true },
    });

    const group = await tx.group.update({
      where: { id: groupId },
      data: { name },
      include: { _count: { select: { members: true } } },
    });
    return {
      id: group.id,
      name: group.name,
      createdAt: group.createdAt,
      memberCount: group._count.members,
      myRole: GroupRole.ADMIN,
      autoShare: actor.autoShare,
      autoShareCategories: actor.autoShareCategories,
    };
  });
}

/**
 * DELETE /api/groups/:id. Cascades `GroupMember` rows (schema `onDelete:
 * Cascade`); `Rating` has no FK to either table, so ratings are untouched by
 * construction. Wrapped in the group's advisory lock so a join racing the
 * delete resolves cleanly as "unknown code" (the group is simply gone by
 * the time the joiner's own lock acquisition succeeds) instead of a
 * dangling-FK error. The lock is also what makes the fix-cycle-1 F1 actor
 * re-check below race-safe: a concurrent demotion of `actingUserId` can only
 * commit strictly before or after this transaction, never interleaved.
 */
export async function deleteGroup(groupId: string, actingUserId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await assertActingAdmin(tx, groupId, actingUserId);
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
      // Joining never accepts share settings in the request body (see the
      // endpoint table) — a new member always starts at the schema default
      // (NONE, no categories) and sets their own policy afterwards via
      // `PATCH /:id/share-settings`.
      autoShare: GroupAutoShare.NONE,
      autoShareCategories: [],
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

    // TICKET-P6-002 Slice C — "leaving a group deletes the caller's
    // RatingShare rows for it; rejoining starts with nothing shared." Run
    // unconditionally, before the group-deletion branches below: when the
    // group itself is deleted (sole admin/sole member, or the last member
    // leaving) the schema's `onDelete: Cascade` on `Group.shares` would
    // remove these anyway, so this is never wrong to do first, only
    // sometimes redundant with what happens a few lines later.
    await tx.ratingShare.deleteMany({ where: { groupId, rating: { userId } } });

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
 * state one. `assertActingAdmin` (fix-cycle-1 F1) re-reads the ACTOR's own
 * role after the lock, since the router guard's check predates it; once
 * that holds, the self-kick refusal above is what keeps kicking from EVER
 * reducing the admin count to zero (the actor, confirmed still an ADMIN,
 * can never be the target), so no separate last-admin check is needed here
 * the way `changeMemberRole`/`leaveGroup` need one.
 */
export async function kickMember(groupId: string, actingAdminUserId: string, targetUserId: string): Promise<void> {
  if (actingAdminUserId === targetUserId) {
    throw new CannotKickSelfError();
  }

  await prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await assertActingAdmin(tx, groupId, actingAdminUserId);
    const target = await tx.groupMember.findUnique({
      where: { userId_groupId: { userId: targetUserId, groupId } },
    });
    if (!target) {
      throw new MemberNotFoundError();
    }
    // TICKET-P6-002 Slice C — "kick deletes that member's shares for the
    // group", same as leaving.
    await tx.ratingShare.deleteMany({ where: { groupId, rating: { userId: targetUserId } } });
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
 * stays in `leaveGroup` above. `assertActingAdmin` (fix-cycle-1 F1) re-reads
 * the ACTOR's own role after the lock — the router guard's check predates
 * it, and without this re-check a demoted actor's in-flight request could
 * still promote a confederate to `ADMIN`.
 */
export async function changeMemberRole(
  groupId: string,
  actingUserId: string,
  targetUserId: string,
  newRole: GroupRole,
): Promise<GroupMemberView> {
  return prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await assertActingAdmin(tx, groupId, actingUserId);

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

/**
 * POST /api/groups/:id/code/regenerate — the previous code stops resolving
 * the instant this commits. Each invite-code collision retries the ENTIRE
 * transaction (fix-cycle-1 F2 — see `runWithFreshCodePerAttempt`), including
 * the lock and the fix-cycle-1 F1 actor re-check, both cheap to redo.
 */
export async function regenerateInviteCode(groupId: string, actingUserId: string): Promise<string> {
  return runWithFreshCodePerAttempt(async (tx, code) => {
    await lockGroupMembership(tx, groupId);
    await assertActingAdmin(tx, groupId, actingUserId);
    const updated = await tx.group.update({ where: { id: groupId }, data: { code } });
    return updated.code;
  });
}
