import prisma from '../db.js';
import { Prisma } from '../generated/prisma_client/client.js';
import { GroupAutoShare } from '../generated/prisma_client/enums.js';
import {
  NotGroupMemberError,
  assertActingMember,
  lockGroupMembership,
} from './groupService.js';
import { assertOwnCategoryIds } from './autoShareValidation.js';
import { isValidUuid } from '../validators/idValidator.js';
import type { ShareSettingsInput, BulkShareInput } from '../validators/shareValidator.js';
import { ACTIVITY_PAGE_SIZE } from '../constants/shareConfig.js';

/**
 * TICKET-P6-002 Slice C — sharing. `RatingShare(ratingId, groupId)` is the
 * ONE source of truth for "can this group see this rating"; everything here
 * only ever creates or removes rows in that table (or reads through it) —
 * there is no cached/denormalised "shared" flag anywhere else.
 */

export class RatingNotFoundError extends Error {
  readonly code = 'rating_not_found';
  constructor() {
    // TICKET-P6-002 Slice C point 4 — "a foreign or unknown rating id gives
    // one identical answer, so ids can't be probed": this message (and the
    // 404 status the controller maps it to) is deliberately the same
    // whether the id doesn't exist at all or exists but belongs to someone
    // else.
    super('Rating not found');
  }
}

/**
 * Evaluated exactly once, at the moment a NEW `Rating` row is first created
 * — never on a later update to an existing rating, and never retroactively
 * when the policy itself (`autoShare`/`autoShareCategories`) changes later.
 *
 * **Why this reading, not "re-evaluate on every write":** the ticket says
 * `autoShare` "is a rule for future ratings only, evaluated when a rating is
 * created or updated", which is ambiguous about what happens on an UPDATE to
 * an already-existing rating, and the brief for this slice is explicit that
 * whichever reading is chosen must not let an update silently re-share a
 * rating a member unshared by hand (`DELETE /:id/shares/:ratingId`).
 * `RatingShare`'s presence/absence is the ONLY durable signal this schema
 * has — there is no "ever shared, now revoked" tombstone — so "re-run the
 * policy on update, but skip groups the member already removed" cannot be
 * implemented without adding exactly that tombstone (out of scope: the
 * ticket's schema section lists `RatingShare` with no such field). Running
 * the policy only at creation is the one reading that is: (a) trivially
 * correct against a manual unshare (an update never touches shares at all,
 * so there is nothing to resurrect), (b) consistent with "changing
 * `autoShare` leaves existing shares untouched" (an update to the RATING is
 * not a policy change, but treating it as a second chance to apply the
 * CURRENT policy would have the same retroactive-feeling effect the ticket
 * explicitly rules out for a direct policy edit), and (c) exactly what makes
 * "updating a shared rating keeps it shared" trivially true, rather than
 * true only by coincidence of the policy not having changed. Documented
 * again in `docs/TICKET-P6-002-C-findings.md`.
 *
 * Called from inside the SAME transaction as the rating's `create` (never
 * its `update` branch). `categoryId` is the rating's FINAL category after
 * `seedSlug`/`categoryId` resolution in that same transaction, per the
 * brief's point 2.
 */
export async function evaluateAutoShareOnCreate(
  tx: Prisma.TransactionClient,
  userId: string,
  ratingId: string,
  categoryId: string | null,
): Promise<void> {
  const memberships = await tx.groupMember.findMany({
    where: { userId, autoShare: { not: GroupAutoShare.NONE } },
    select: { groupId: true, autoShare: true, autoShareCategories: true },
  });
  if (memberships.length === 0) return;

  const groupIds: string[] = [];
  for (const m of memberships) {
    if (m.autoShare === GroupAutoShare.ALL) {
      groupIds.push(m.groupId);
    } else if (m.autoShare === GroupAutoShare.CATEGORIES) {
      if (categoryId !== null && m.autoShareCategories.includes(categoryId)) {
        groupIds.push(m.groupId);
      }
    }
  }
  if (groupIds.length === 0) return;

  // `skipDuplicates` is defence in depth, not load-bearing here — this only
  // ever runs once per rating (on its first-ever creation), so there is
  // nothing to collide with yet; kept for symmetry with `bulkShare`'s
  // genuinely-can-collide inserts.
  //
  // TICKET-P6-002 Slice C point 8 — "the rating write must not fail because
  // of a concurrent group deletion". This runs inside the SAME transaction
  // as the rating's own creation, with no lock shared with `deleteGroup`'s
  // domain-2 advisory lock, so a concurrent `DELETE /api/groups/:id`
  // committing between the `groupMember.findMany` read above and this
  // INSERT can make one of `groupIds` a dangling FK — and Postgres fails a
  // multi-row `INSERT` atomically per statement, so one vanished group would
  // otherwise lose every OTHER group's share in the same batch too. Retried
  // once, filtered down to groups confirmed to still exist, rather than
  // letting that abort the rating write entirely.
  try {
    await tx.ratingShare.createMany({
      data: groupIds.map((groupId) => ({ ratingId, groupId })),
      skipDuplicates: true,
    });
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2003') {
      throw err;
    }
    const survivingGroups = await tx.group.findMany({
      where: { id: { in: groupIds } },
      select: { id: true },
    });
    if (survivingGroups.length === 0) return;
    try {
      await tx.ratingShare.createMany({
        data: survivingGroups.map((g) => ({ ratingId, groupId: g.id })),
        skipDuplicates: true,
      });
    } catch (retryErr) {
      // A second group vanishing in the few milliseconds since the
      // surviving-groups re-check is astronomically unlikely; swallow it
      // rather than fail the rating write a second time. Worst case, the
      // rating simply isn't auto-shared into whichever group disappeared —
      // which is correct, since that group no longer exists to see it.
      if (!(retryErr instanceof Prisma.PrismaClientKnownRequestError) || retryErr.code !== 'P2003') {
        throw retryErr;
      }
    }
  }
}

/**
 * PATCH /api/groups/:id/share-settings. Ownership of `autoShareCategories`
 * is checked, and the membership recheck (`assertActingMember`) happens,
 * INSIDE the same locked transaction — so a category deleted or a kick
 * landing mid-request can't leave a stale write behind.
 */
export async function updateShareSettings(
  groupId: string,
  actingUserId: string,
  input: ShareSettingsInput,
): Promise<ShareSettingsInput> {
  return prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await assertActingMember(tx, groupId, actingUserId);
    await assertOwnCategoryIds(tx, actingUserId, input.autoShareCategories);

    const updated = await tx.groupMember.update({
      where: { userId_groupId: { userId: actingUserId, groupId } },
      data: { autoShare: input.autoShare, autoShareCategories: input.autoShareCategories },
    });
    return { autoShare: updated.autoShare, autoShareCategories: updated.autoShareCategories };
  });
}

export interface BulkShareResult {
  sharedCount: number;
}

/**
 * PUT /api/groups/:id/shares. Always ADDITIVE — it shares ratings INTO the
 * group; it never removes a share not named by the request (unsharing is
 * `DELETE /:id/shares/:ratingId`, one rating at a time). Every mode resolves
 * to a target set of the CALLER's OWN rating ids and then writes them with
 * one `createMany` — never a per-rating query/write loop.
 */
export async function bulkShare(
  groupId: string,
  actingUserId: string,
  input: BulkShareInput,
): Promise<BulkShareResult> {
  return prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await assertActingMember(tx, groupId, actingUserId);

    let ratingIds: string[];
    if (input.mode === 'ALL') {
      const rows = await tx.rating.findMany({ where: { userId: actingUserId }, select: { id: true } });
      ratingIds = rows.map((r) => r.id);
    } else if (input.mode === 'CATEGORIES') {
      await assertOwnCategoryIds(tx, actingUserId, input.categories);
      const rows = await tx.rating.findMany({
        where: { userId: actingUserId, categoryId: { in: input.categories } },
        select: { id: true },
      });
      ratingIds = rows.map((r) => r.id);
    } else {
      // SELECTED — every id must both exist and belong to the caller. A
      // foreign/unknown id in the set gives the SAME `RatingNotFoundError`
      // as the single-rating unshare route, for the same id-probing reason.
      const rows = await tx.rating.findMany({
        where: { id: { in: input.ratingIds }, userId: actingUserId },
        select: { id: true },
      });
      if (rows.length !== input.ratingIds.length) {
        throw new RatingNotFoundError();
      }
      ratingIds = rows.map((r) => r.id);
    }

    if (ratingIds.length === 0) {
      return { sharedCount: 0 };
    }

    const result = await tx.ratingShare.createMany({
      data: ratingIds.map((ratingId) => ({ ratingId, groupId })),
      skipDuplicates: true,
    });
    return { sharedCount: result.count };
  });
}

/**
 * DELETE /api/groups/:id/shares/:ratingId. Idempotent: unsharing a rating
 * that was never shared (or already unshared) with this group is still a
 * clean success, not an error — DELETE semantics, same as every other
 * delete route in this codebase.
 */
export async function unshareRating(groupId: string, actingUserId: string, ratingId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockGroupMembership(tx, groupId);
    await assertActingMember(tx, groupId, actingUserId);

    const rating = await tx.rating.findUnique({ where: { id: ratingId }, select: { id: true, userId: true } });
    if (!rating || rating.userId !== actingUserId) {
      throw new RatingNotFoundError();
    }

    await tx.ratingShare.deleteMany({ where: { groupId, ratingId: rating.id } });
  });
}

export interface ActivityProduct {
  id: string;
  kind: string;
  name: string;
  brand: string | null;
  image: string | null;
}

export interface ActivityItem {
  ratingId: string;
  sharedAt: Date;
  taste: number;
  comment: string | null;
  username: string | null;
  product: ActivityProduct;
}

export interface ActivityPage {
  items: ActivityItem[];
  nextCursor: string | null;
}

export class ActivityCursorError extends Error {
  readonly code = 'invalid_cursor';
}

interface ActivityCursor {
  g: string;
  t: string; // ISO timestamp of `RatingShare.createdAt`
  id: string; // `RatingShare.id` tiebreaker
}

function encodeActivityCursor(cursor: ActivityCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function isActivityCursorShape(value: unknown): value is ActivityCursor {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.g === 'string' &&
    isValidUuid(v.g) &&
    typeof v.t === 'string' &&
    !Number.isNaN(Date.parse(v.t)) &&
    typeof v.id === 'string' &&
    isValidUuid(v.id)
  );
}

/** Returns `undefined` for "no cursor" (first page); throws on anything malformed or bound to a different group. */
function decodeActivityCursor(raw: unknown, groupId: string): ActivityCursor | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 2048) {
    throw new ActivityCursorError('cursor is malformed');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new ActivityCursorError('cursor is malformed');
  }
  if (!isActivityCursorShape(parsed)) {
    throw new ActivityCursorError('cursor is malformed');
  }
  if (parsed.g !== groupId) {
    throw new ActivityCursorError('cursor does not match this group');
  }
  return parsed;
}

interface ActivityRow {
  shareId: string;
  sharedAt: Date;
  ratingId: string;
  taste: number;
  comment: string | null;
  username: string | null;
  productId: string;
  kind: string;
  name: string;
  brand: string | null;
  image: string | null;
}

/**
 * GET /api/groups/:id/activity — ratings shared into the group, newest
 * share first, keyset-paginated (opaque cursor over `(createdAt, id)` DESC,
 * so pagination is stable under concurrent writes — never `OFFSET`, same
 * convention as `productSearchService.ts`). A product that has since become
 * `REJECTED` is filtered out (the `productVisibility` rule, re-stated here
 * as a raw-SQL predicate for the same reason `productSearchService.ts`
 * does: this join can't take a Prisma `where` object).
 */
export async function getGroupActivity(groupId: string, rawCursor: unknown): Promise<ActivityPage> {
  const cursor = decodeActivityCursor(rawCursor, groupId);

  const cursorCondition = cursor
    ? Prisma.sql`AND (
        rs."createdAt" < ${new Date(cursor.t)}
        OR (rs."createdAt" = ${new Date(cursor.t)} AND rs.id < ${cursor.id})
      )`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<ActivityRow[]>`
    SELECT
      rs.id AS "shareId",
      rs."createdAt" AS "sharedAt",
      r.id AS "ratingId",
      r.taste,
      r.comment,
      u.username,
      p.id AS "productId",
      p.kind,
      p.name,
      p.brand,
      p.image
    FROM "RatingShare" rs
    JOIN "Rating" r ON r.id = rs."ratingId"
    JOIN "User" u ON u.id = r."userId"
    JOIN "Product" p ON p.id = r."productId"
    WHERE rs."groupId" = ${groupId} AND p.status <> 'REJECTED'
    ${cursorCondition}
    ORDER BY rs."createdAt" DESC, rs.id DESC
    LIMIT ${ACTIVITY_PAGE_SIZE + 1}
  `;

  const hasMore = rows.length > ACTIVITY_PAGE_SIZE;
  const page = hasMore ? rows.slice(0, ACTIVITY_PAGE_SIZE) : rows;

  const items: ActivityItem[] = page.map((row) => ({
    ratingId: row.ratingId,
    sharedAt: row.sharedAt,
    taste: row.taste,
    comment: row.comment,
    username: row.username,
    product: { id: row.productId, kind: row.kind, name: row.name, brand: row.brand, image: row.image },
  }));

  let nextCursor: string | null = null;
  if (hasMore) {
    const last = page[page.length - 1]!;
    nextCursor = encodeActivityCursor({ g: groupId, t: last.sharedAt.toISOString(), id: last.shareId });
  }

  return { items, nextCursor };
}

/**
 * Called from `categoryService.ts#deleteCategory`. "A category the member
 * later deletes drops out of the [auto-share] policy silently" — scoped to
 * `userId`'s OWN memberships (`autoShareCategories` only ever references the
 * member's own categories), and bounded by `MAX_GROUPS_PER_USER` (20), so a
 * plain JS filter over a small `findMany` is simpler and just as correct as
 * a `array_remove` raw query.
 */
export async function dropCategoryFromAutoShare(userId: string, categoryId: string): Promise<void> {
  const memberships = await prisma.groupMember.findMany({
    where: { userId, autoShareCategories: { has: categoryId } },
    select: { id: true, autoShareCategories: true },
  });
  for (const m of memberships) {
    await prisma.groupMember.update({
      where: { id: m.id },
      data: { autoShareCategories: m.autoShareCategories.filter((id) => id !== categoryId) },
    });
  }
}

/**
 * Called from `categoryService.ts#mergeCategory`. "Merging one moves the
 * policy to the target" — replaces `sourceId` with `targetId` in every one
 * of the user's own memberships that referenced it, deduplicating in case
 * the target id was already present.
 */
export async function replaceCategoryInAutoShare(
  userId: string,
  sourceId: string,
  targetId: string,
): Promise<void> {
  const memberships = await prisma.groupMember.findMany({
    where: { userId, autoShareCategories: { has: sourceId } },
    select: { id: true, autoShareCategories: true },
  });
  for (const m of memberships) {
    const replaced = m.autoShareCategories.map((id) => (id === sourceId ? targetId : id));
    const deduped = Array.from(new Set(replaced));
    await prisma.groupMember.update({
      where: { id: m.id },
      data: { autoShareCategories: deduped },
    });
  }
}

// Re-exported for controllers that only need the "not a member" 403 shape
// from this module's own call sites (keeps shareController.ts's imports to
// one module for every error it needs to branch on).
export { NotGroupMemberError };
