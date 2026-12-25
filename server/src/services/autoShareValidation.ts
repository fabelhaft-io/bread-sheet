import prisma from '../db.js';

/**
 * TICKET-P6-002 Slice C — a tiny, dependency-free helper shared by
 * `groupService.ts` (`createGroup`'s founder settings) and `shareService.ts`
 * (`updateShareSettings`, `bulkShare`'s `CATEGORIES` mode). It lives in its
 * own module, not in either of those two, specifically so neither has to
 * import the other: `groupService` needs this at group-creation time and
 * `shareService` needs `groupService`'s locking/membership helpers, and a
 * two-way import between those two files would be a cycle.
 */

export class ForeignAutoShareCategoryError extends Error {
  readonly code = 'category_forbidden';
  constructor() {
    super('autoShareCategories may only reference your own categories');
  }
}

type CategoryClient = Pick<typeof prisma, 'userCategory'>;

/**
 * Throws unless every id in `categoryIds` (already deduplicated by the
 * caller's validator) is one of `userId`'s own `UserCategory` rows. An empty
 * array is always fine — it's a no-op, not "zero of zero ids are owned".
 */
export async function assertOwnCategoryIds(
  client: CategoryClient,
  userId: string,
  categoryIds: string[],
): Promise<void> {
  if (categoryIds.length === 0) return;
  const owned = await client.userCategory.count({
    where: { userId, id: { in: categoryIds } },
  });
  if (owned !== categoryIds.length) {
    throw new ForeignAutoShareCategoryError();
  }
}
