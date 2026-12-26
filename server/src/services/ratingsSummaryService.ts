import prisma from '../db.js';
import { Prisma } from '../generated/prisma_client/client.js';
import type { ProductKind } from '../generated/prisma_client/enums.js';
import { resolveImageUrl } from './imageService.js';
import { assertProductVisible, INVISIBLE_PRODUCT_STATUS } from './productVisibility.js';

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

const GROUP_PRODUCTS_LIMIT = 1000;

interface GroupProduct {
  id: string;
  kind: ProductKind;
  name: string;
  brand: string | null;
  image: string | null;
  gtin: string | null;
  suggestedCategory: string | null;
  sharedAt: Date;
  groups: GroupRatingsSummary[];
}

interface GroupAggRow extends Omit<GroupProduct, 'groups'> {
  groupId: string;
  groupName: string;
  count: number;
  average: number;
  topTaste: number;
  topUserId: string;
  topUsername: string | null;
}

function getGroupAggregates(userId: string, productId?: string) {
  return prisma.$queryRaw<GroupAggRow[]>(Prisma.sql`
    WITH stats AS (
      SELECT DISTINCT ON (r."productId", rs."groupId")
        r."productId", rs."groupId", r.taste AS "topTaste", r."userId" AS "topUserId",
        COUNT(*) OVER shared AS count, AVG(r.taste) OVER shared AS average,
        MAX(rs."createdAt") OVER shared AS "groupSharedAt"
      FROM "GroupMember" gm
      JOIN "RatingShare" rs ON rs."groupId" = gm."groupId"
      JOIN "Rating" r ON r.id = rs."ratingId"
      WHERE gm."userId" = ${userId}
        ${productId === undefined ? Prisma.empty : Prisma.sql`AND r."productId" = ${productId}`}
      WINDOW shared AS (PARTITION BY r."productId", rs."groupId")
      ORDER BY r."productId", rs."groupId", r.taste DESC, rs."createdAt", rs.id
    ), latest AS (
      SELECT s."productId", MAX(s."groupSharedAt") AS "sharedAt"
      FROM stats s
      JOIN "Product" p ON p.id = s."productId"
      WHERE p.status <> ${INVISIBLE_PRODUCT_STATUS}::"ProductStatus"
      GROUP BY s."productId"
      ORDER BY "sharedAt" DESC, s."productId"
      LIMIT ${GROUP_PRODUCTS_LIMIT}
    )
    SELECT p.id, p.kind, p.name, p.brand, p.image, pp.gtin, p."suggestedCategory", l."sharedAt",
      g.id AS "groupId", g.name AS "groupName", s.count::int AS count, s.average,
      s."topTaste", s."topUserId", u.username AS "topUsername"
    FROM latest l
    JOIN stats s ON s."productId" = l."productId"
    JOIN "Product" p ON p.id = l."productId"
    LEFT JOIN "PackagedProduct" pp ON pp."productId" = p.id
    JOIN "Group" g ON g.id = s."groupId"
    JOIN "User" u ON u.id = s."topUserId"
    ORDER BY l."sharedAt" DESC, p.id, g.name, g.id
  `);
}

function toGroupSummary(row: GroupAggRow): GroupRatingsSummary {
  const { groupId, groupName, count, average, topTaste, topUserId, topUsername } = row;
  const group: GroupRatingsSummary = { id: groupId, name: groupName, average, count };
  if (count >= MIN_GROUP_RATINGS_FOR_TOP && Math.abs(topTaste - average) > TOP_EQUALS_AVERAGE_EPSILON) {
    group.top = { taste: topTaste, userId: topUserId, username: topUsername };
  }
  return group;
}

export async function listGroupProducts(userId: string): Promise<GroupProduct[]> {
  const products = new Map<string, GroupProduct>();
  for (const row of await getGroupAggregates(userId)) {
    const { id, kind, name, brand, image, gtin, suggestedCategory, sharedAt } = row;
    let product = products.get(id);
    if (!product) {
      product = { id, kind, name, brand, image: resolveImageUrl(image), gtin, suggestedCategory, sharedAt, groups: [] };
      products.set(id, product);
    }
    product.groups.push(toGroupSummary(row));
  }
  return [...products.values()];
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

  const groups = (await getGroupAggregates(userId, productId)).map(toGroupSummary);
  return { mine, global, groups };
}
