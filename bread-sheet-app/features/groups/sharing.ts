import type { GroupSummary } from '@/features/groups/types';
import type { RatingEntry } from '@/features/ratings/types';
import { dropRatingsSummary, ratingsCache } from '@/lib/offline/caches';
import { refreshGroupProducts } from '@/lib/offline/group-products';
import { getActiveCacheUser } from '@/lib/offline/store';

export function autoShareGroupIds(groups: GroupSummary[], categoryId?: string): string[] {
  return groups.filter((group) => group.autoShare === 'ALL' || (group.autoShare === 'CATEGORIES'
    && categoryId !== undefined && group.autoShareCategories?.includes(categoryId))).map((group) => group.id);
}

export function withRatingShare<T extends RatingEntry>(rating: T, groupId: string, shared: boolean): T {
  const others = (rating.sharedGroupIds ?? []).filter((id) => id !== groupId);
  return { ...rating, sharedGroupIds: shared ? [...others, groupId] : others };
}

export async function cacheRatingShares(userId: string, groupId: string, matches: (rating: RatingEntry) => boolean, shared: boolean) {
  if (getActiveCacheUser() !== userId) return;
  void refreshGroupProducts(userId, 'changed');
  const ratings = await ratingsCache.read();
  if (!ratings || getActiveCacheUser() !== userId) return;
  const affected = ratings.filter(matches);
  await ratingsCache.write(ratings.map((rating) => matches(rating) ? withRatingShare(rating, groupId, shared) : rating));
  if (getActiveCacheUser() === userId) await Promise.all(affected.map((rating) => dropRatingsSummary(rating.product.id)));
}
