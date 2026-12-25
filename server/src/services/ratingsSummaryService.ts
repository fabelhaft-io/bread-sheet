import prisma from '../db.js';
import { assertProductVisible } from './productVisibility.js';

const GLOBAL_COUNT_SUPPRESSION_THRESHOLD = 3;
const MIN_GROUP_RATINGS_FOR_TOP = 2;
const TOP_EQUALS_AVERAGE_EPSILON = 1e-9;

interface MineSummary {
  taste: number;
  comment: string | null;
  updatedAt: Date;
}

interface GlobalSummary {
  average: number | null;
  count?: number;
}

interface GroupRatingsSummary {
  id: string;
  name: string;
  average: number;
  count: number;
  top?: { taste: number; userId: string; username: string | null };
}

interface ProductRatingsSummary {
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

export async function getProductRatingsSummary(
  userId: string,
  productId: string,
): Promise<ProductRatingsSummary> {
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
    const { topTaste, topUserId, topUsername } = row;

    const top =
      row.count >= MIN_GROUP_RATINGS_FOR_TOP &&
      topTaste !== null &&
      topUserId !== null && Math.abs(topTaste - average) > TOP_EQUALS_AVERAGE_EPSILON
        ? { taste: topTaste, userId: topUserId, username: topUsername }
        : undefined;
    return {
      id: row.id,
      name: row.name,
      average,
      count: row.count,
      ...(top ? { top } : {}),
    };
  });

  return { mine, global, groups };
}
