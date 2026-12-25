import prisma from '../db.js';
import { assertProductVisible } from './productVisibility.js';

/**
 * TICKET-P6-002 Slice C — `GET /api/products/:productId/ratings/summary`,
 * the single read path for "how is this product rated" (consumed by the
 * product screen and, later, P6-004's overview card).
 */

const GLOBAL_COUNT_SUPPRESSION_THRESHOLD = 3;
const MIN_GROUP_RATINGS_FOR_TOP = 2;
// Taste scores are multiples of 0.5, so a group where every rating is
// identical always averages back to that EXACT value in IEEE-754 double
// arithmetic (summing N copies of a dyadic fraction and dividing by N is
// exact for every N this app's group-size cap permits). This epsilon is
// defence in depth, not load-bearing.
const TOP_EQUALS_AVERAGE_EPSILON = 1e-9;

export interface MineSummary {
  taste: number;
  comment: string | null;
  updatedAt: Date;
}

export interface GlobalSummary {
  average: number | null;
  /** Omitted entirely (never `null`) below `GLOBAL_COUNT_SUPPRESSION_THRESHOLD` ratings. */
  count?: number;
}

export interface GroupRatingsSummary {
  id: string;
  name: string;
  average: number;
  count: number;
  top: { taste: number; userId: string; username: string | null } | null;
}

export interface ProductRatingsSummary {
  mine: MineSummary | null;
  global: GlobalSummary;
  groups: GroupRatingsSummary[];
}

interface GroupAggRow {
  id: string;
  name: string;
  count: number;
  average: number | string;
  topTaste: number | null;
  topUserId: string | null;
  topUsername: string | null;
}

/**
 * `userId` is always a registered caller — this endpoint is
 * `requireAuth` + `requireRegistered` per the ticket (point 6 of the slice
 * brief), so an anonymous session never reaches here at all, including for
 * the otherwise-anonymous `global` aggregate.
 */
export async function getProductRatingsSummary(
  userId: string,
  productId: string,
): Promise<ProductRatingsSummary> {
  // REJECTED products 404 for everyone, on every product-reading endpoint —
  // same rule as the rest of the API, enforced once here rather than
  // re-typed into each of the three aggregates below.
  await assertProductVisible({ isAnonymous: false }, productId);

  const mineRow = await prisma.rating.findUnique({
    where: { userId_productId: { userId, productId } },
    select: { taste: true, comment: true, updatedAt: true },
  });
  const mine: MineSummary | null = mineRow
    ? { taste: mineRow.taste, comment: mineRow.comment, updatedAt: mineRow.updatedAt }
    : null;

  const globalAgg = await prisma.rating.aggregate({
    where: { productId },
    _avg: { taste: true },
    _count: { _all: true },
  });
  const globalCount = globalAgg._count._all;
  const global: GlobalSummary = {
    average: globalAgg._avg.taste,
    ...(globalCount >= GLOBAL_COUNT_SUPPRESSION_THRESHOLD ? { count: globalCount } : {}),
  };

  // One query for every group the caller belongs to — never a per-group
  // round trip. A group the caller belongs to but with zero ratings shared
  // for THIS product is simply absent from `rows` (the inner joins below
  // produce no row for it), which is what "a group with no ratings shared
  // for this product is omitted" (P6-004's overview AC) gets for free from
  // this endpoint rather than needing a client-side filter.
  const rows = await prisma.$queryRaw<GroupAggRow[]>`
    SELECT
      g.id,
      g.name,
      COUNT(r.id)::int AS count,
      AVG(r.taste) AS average,
      top.taste AS "topTaste",
      top."userId" AS "topUserId",
      top.username AS "topUsername"
    FROM "Group" g
    JOIN "GroupMember" gm ON gm."groupId" = g.id AND gm."userId" = ${userId}
    JOIN "RatingShare" rs ON rs."groupId" = g.id
    JOIN "Rating" r ON r.id = rs."ratingId" AND r."productId" = ${productId}
    LEFT JOIN LATERAL (
      SELECT r2.taste AS taste, r2."userId" AS "userId", u2.username AS username
      FROM "RatingShare" rs2
      JOIN "Rating" r2 ON r2.id = rs2."ratingId"
      JOIN "User" u2 ON u2.id = r2."userId"
      WHERE rs2."groupId" = g.id AND r2."productId" = ${productId}
      ORDER BY r2.taste DESC, rs2."createdAt" ASC
      LIMIT 1
    ) top ON true
    GROUP BY g.id, g.name, top.taste, top."userId", top.username
    ORDER BY g.name ASC
  `;

  const groups: GroupRatingsSummary[] = rows.map((row) => {
    const average = Number(row.average);
    const topTaste = row.topTaste;
    // "`top` is omitted when it would tell the reader nothing" — count < 2,
    // or the top score equals the group average (everyone rated the same).
    const showTop =
      row.count >= MIN_GROUP_RATINGS_FOR_TOP &&
      topTaste !== null &&
      Math.abs(topTaste - average) > TOP_EQUALS_AVERAGE_EPSILON;
    return {
      id: row.id,
      name: row.name,
      average,
      count: row.count,
      top: showTop ? { taste: topTaste as number, userId: row.topUserId as string, username: row.topUsername } : null,
    };
  });

  return { mine, global, groups };
}
