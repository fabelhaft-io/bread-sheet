import prisma from '../db.js';
import { Prisma } from '../generated/prisma_client/client.js';
import { assertActingMember, lockGroupMembership } from './groupService.js';
import { resolveImageUrl } from './imageService.js';
import { INVISIBLE_PRODUCT_STATUS } from './productVisibility.js';
import { assertOwnCategoryIds } from './autoShareValidation.js';
import { isValidUuid } from '../validators/idValidator.js';
import type { ShareSettingsInput, BulkShareInput } from '../validators/shareValidator.js';
import { ACTIVITY_PAGE_SIZE } from '../constants/shareConfig.js';

export class RatingNotFoundError extends Error {
  readonly code = 'rating_not_found';
  constructor() {
    super('Rating not found');
  }
}

// Updates must not restore a manually removed share.
export async function evaluateAutoShareOnCreate(
  tx: Prisma.TransactionClient,
  userId: string,
  ratingId: string,
  categoryId: string | null,
  shareGroupIds?: string[],
): Promise<void> {
  if (shareGroupIds?.length === 0) return;

  const candidateFilter = shareGroupIds
    ? Prisma.sql`"groupId" IN (${Prisma.join(shareGroupIds)})`
    : Prisma.sql`"autoShare" <> 'NONE'`;
  const policyFilter = shareGroupIds ? Prisma.empty : Prisma.sql`
    AND ("autoShare" = 'ALL'
      OR ("autoShare" = 'CATEGORIES' AND ${categoryId} = ANY("autoShareCategories")))
  `;
  // Match group deletion's lock order: group rows first, then memberships.
  const groups = await tx.$queryRaw<{ id: string }[]>`
    SELECT g.id FROM "Group" g
    WHERE g.id IN (
      SELECT "groupId" FROM "GroupMember" WHERE "userId" = ${userId} AND ${candidateFilter}
    )
    ORDER BY g.id FOR KEY SHARE
  `;
  if (groups.length === 0) return;

  await tx.$executeRaw`
    WITH memberships AS (
      SELECT "groupId" FROM "GroupMember"
      WHERE "userId" = ${userId} AND "groupId" IN (${Prisma.join(groups.map(({ id }) => id))})
        ${policyFilter}
      FOR KEY SHARE
    )
    INSERT INTO "RatingShare" (id, "ratingId", "groupId")
    SELECT gen_random_uuid()::text, ${ratingId}, "groupId" FROM memberships
    ON CONFLICT ("ratingId", "groupId") DO NOTHING
  `;
}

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

export async function bulkShare(
  groupId: string,
  actingUserId: string,
  input: BulkShareInput,
): Promise<{ sharedCount: number }> {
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
      // Use the same 404 for unknown and foreign ids to prevent probing.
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

interface ActivityProduct {
  id: string;
  kind: string;
  name: string;
  brand: string | null;
  image: string | null;
}

interface ActivityItem {
  ratingId: string;
  sharedAt: Date;
  taste: number;
  comment: string | null;
  username: string | null;
  product: ActivityProduct;
}

interface ActivityPage {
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
    WHERE rs."groupId" = ${groupId} AND p.status <> ${INVISIBLE_PRODUCT_STATUS}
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
    product: { id: row.productId, kind: row.kind, name: row.name, brand: row.brand, image: resolveImageUrl(row.image) },
  }));

  let nextCursor: string | null = null;
  if (hasMore) {
    const last = page[page.length - 1]!;
    nextCursor = encodeActivityCursor({ g: groupId, t: last.sharedAt.toISOString(), id: last.shareId });
  }

  return { items, nextCursor };
}
