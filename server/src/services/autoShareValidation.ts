import prisma from '../db.js';

export class ForeignAutoShareCategoryError extends Error {
  readonly code = 'category_forbidden';
  constructor() {
    super('autoShareCategories may only reference your own categories');
  }
}

type CategoryClient = Pick<typeof prisma, 'userCategory'>;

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
