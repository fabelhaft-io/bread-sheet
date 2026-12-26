import { categoryPredicateFor, type CategoryFilterSelection } from '@/features/categories/filter';
import { findSeedBySlug } from '@/features/categories/seeds';
import type { GroupProduct } from '@/features/groups/types';
import type { RatingEntry, RatingsSummary } from '@/features/ratings/types';
import { filterRatingsByQuery } from '@/features/search/match';

export type HomeSort = 'newest' | 'best';
export type HomeScope = 'mine' | 'groups' | 'all';

type RatedRow = Pick<RatingEntry, 'id' | 'category' | 'product' | 'score' | 'createdAt' | 'comment'>;
export type HomeRatedRow = RatedRow & { groups?: RatingsSummary['groups'] };

export function groupRatedRows(products: readonly GroupProduct[]): HomeRatedRow[] {
  return products.map((product) => {
    const seed = findSeedBySlug(product.suggestedCategory);
    return {
      id: product.id,
      product,
      category: seed ? { id: seed.slug, name: seed.name } : { id: 'other', name: 'Other' },
      score: Math.max(...product.groups.map((group) => group.average)),
      createdAt: product.sharedAt,
      comment: null,
      groups: product.groups,
    };
  });
}

export function selectRatedRows(
  rows: HomeRatedRow[], query: string, selection: CategoryFilterSelection, sort: HomeSort,
) {
  return filterRatingsByQuery(rows, query, categoryPredicateFor(selection)).sort((a, b) =>
    (sort === 'best' ? b.score - a.score : 0) || Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
}
