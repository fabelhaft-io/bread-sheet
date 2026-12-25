import type { ProductDetail } from '@/features/products/types';
import type { RatingEntry } from '@/features/ratings/types';
import type { GroupDetail, GroupSummary } from '@/features/groups/types';

import {
  GROUP_DETAIL_CACHE_LIMIT,
  PRODUCT_CACHE_LIMIT,
  type QueuedRatingIntent,
  dropGroupFromCaches,
  findCachedRating,
  groupDetailCache,
  groupsCache,
  peekProductIdByGtin,
  productCache,
  ratingsCache,
  readProductIdByGtin,
  reconcileRatingsWithOutbox,
  upsertCachedRating,
} from './caches';
import { __resetOfflineStoreForTests, setActiveCacheUser } from './store';

jest.mock('expo-file-system/legacy', () => {
  const files = new Map<string, string>();
  return {
    __files: files,
    documentDirectory: 'file:///documents/',
    getInfoAsync: jest.fn(async (uri: string) => ({ exists: files.has(uri) })),
    readAsStringAsync: jest.fn(async (uri: string) => {
      const value = files.get(uri);
      if (value === undefined) throw new Error(`ENOENT: ${uri}`);
      return value;
    }),
    writeAsStringAsync: jest.fn(async (uri: string, contents: string) => {
      files.set(uri, contents);
    }),
    deleteAsync: jest.fn(async (uri: string) => {
      for (const key of [...files.keys()]) if (key.startsWith(uri)) files.delete(key);
    }),
    makeDirectoryAsync: jest.fn(async () => {}),
    readDirectoryAsync: jest.fn(async () => []),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const files = (require('expo-file-system/legacy') as { __files: Map<string, string> }).__files;

function product(id: string, gtin?: string, kind: 'PACKAGED' | 'CUSTOM' = 'PACKAGED'): ProductDetail {
  return {
    id,
    kind,
    name: `Product ${id}`,
    brand: null,
    image: null,
    description: null,
    packaged: gtin
      ? {
          gtin,
          genericName: null,
          energyKcal: null,
          fat: null,
          saturatedFat: null,
          carbohydrates: null,
          sugars: null,
          protein: null,
          salt: null,
          servingSize: null,
          ingredients: null,
        }
      : null,
  };
}

function rating(
  productId: string,
  taste: number,
  category: RatingEntry['category'] = null,
): RatingEntry {
  return {
    id: `r-${productId}`,
    score: taste,
    taste,
    comment: null,
    createdAt: '2026-07-29T00:00:00.000Z',
    product: { id: productId, kind: 'PACKAGED', name: `Product ${productId}`, brand: null, image: null },
    category,
  };
}

function queued(
  productId: string,
  taste: number,
  overrides: Partial<Pick<QueuedRatingIntent, 'comment' | 'categoryId' | 'seedSlug'>> = {},
): QueuedRatingIntent {
  return { productId, taste, comment: null, ...overrides };
}

describe('offline caches', () => {
  beforeEach(() => {
    files.clear();
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
  });

  describe('product cache', () => {
    it('round-trips a product by id', async () => {
      await productCache('111').write(product('111'));
      expect(await productCache('111').read()).toEqual(product('111'));
      expect(await productCache('222').read()).toBeNull();
    });

    it('indexes the product by its gtin so a scan can resolve offline', async () => {
      await productCache('p1').write(product('p1', '4006381333931'));

      expect(peekProductIdByGtin('4006381333931')).toBe('p1');
      expect(await readProductIdByGtin('4006381333931')).toBe('p1');
      expect(peekProductIdByGtin('0000000000000')).toBeNull();
    });

    it('caps at the LRU limit, evicting the least recently written', async () => {
      const nowSpy = jest.spyOn(Date, 'now');
      for (let i = 0; i < PRODUCT_CACHE_LIMIT + 5; i += 1) {
        nowSpy.mockReturnValue(1_000 + i);
        await productCache(`id-${i}`).write(product(`id-${i}`, `gtin-${i}`));
      }
      nowSpy.mockRestore();

      // The five oldest are gone; the newest survive.
      expect(await productCache('id-0').read()).toBeNull();
      expect(await productCache('id-4').read()).toBeNull();
      expect(await productCache('id-5').read()).not.toBeNull();
      expect(await productCache(`id-${PRODUCT_CACHE_LIMIT + 4}`).read()).not.toBeNull();

      // Evicted ids' gtin-index entries go with them — a stale index entry
      // would resolve to a product no longer on disk.
      expect(peekProductIdByGtin('gtin-0')).toBeNull();
      expect(peekProductIdByGtin(`gtin-${PRODUCT_CACHE_LIMIT + 4}`)).toBe(
        `id-${PRODUCT_CACHE_LIMIT + 4}`,
      );
    });

    // TICKET-P6-007: a CUSTOM product has no GTIN — writing one must not
    // crash and must leave the gtin index untouched.
    it('stores a CUSTOM product (no packaged/gtin) without adding a gtin-index entry', async () => {
      await productCache('p1').write(product('p1', '4006381333931'));
      await productCache('custom-1').write(product('custom-1', undefined, 'CUSTOM'));

      expect(await productCache('custom-1').read()).toMatchObject({ id: 'custom-1', kind: 'CUSTOM', packaged: null });
      expect(peekProductIdByGtin('4006381333931')).toBe('p1');
      // Nothing crashed, and no stray index entry was created for the custom product.
      expect(await readProductIdByGtin('undefined')).toBeNull();
    });

    it('keeps a product alive when it is re-written after others', async () => {
      const nowSpy = jest.spyOn(Date, 'now');
      nowSpy.mockReturnValue(1);
      await productCache('keep-me').write(product('keep-me'));
      for (let i = 0; i < PRODUCT_CACHE_LIMIT; i += 1) {
        nowSpy.mockReturnValue(10 + i);
        await productCache(`filler-${i}`).write(product(`filler-${i}`));
      }
      nowSpy.mockReturnValue(10_000);
      await productCache('keep-me').write(product('keep-me'));
      nowSpy.mockRestore();

      expect(await productCache('keep-me').read()).not.toBeNull();
    });
  });

  describe('ratings cache', () => {
    it('finds the caller’s rating for a product id', () => {
      const list = [rating('111', 7), rating('222', 3)];
      expect(findCachedRating(list, '222')?.taste).toBe(3);
      expect(findCachedRating(list, '333')).toBeNull();
      expect(findCachedRating(null, '111')).toBeNull();
    });

    it('upserts a rating to the front of the list without duplicating', async () => {
      await ratingsCache.write([rating('111', 7), rating('222', 3)]);
      await upsertCachedRating(rating('222', 9));

      const stored = await ratingsCache.read();
      expect(stored).toHaveLength(2);
      expect(stored?.[0].product.id).toBe('222');
      expect(stored?.[0].taste).toBe(9);
    });

    it('adds a rating when the cache is empty', async () => {
      await upsertCachedRating(rating('111', 5));
      expect(await ratingsCache.read()).toHaveLength(1);
    });
  });

  describe('reconcileRatingsWithOutbox', () => {
    it('keeps a still-queued product’s previous cached entry when the server list lacks it', async () => {
      const previousCached = [rating('111', 8), rating('222', 3)];
      const merged = await reconcileRatingsWithOutbox([rating('222', 3)], [queued('111', 8)], previousCached);

      expect(merged.map((entry) => entry.product.id)).toEqual(['111', '222']);
      expect(merged.find((entry) => entry.product.id === '111')?.taste).toBe(8);
    });

    // A product rated 5 and changed to 8 offline: as long as the change is
    // still queued, 8 must win even though the server still answers with 5.
    it('lets the queued change win over a stale server entry', async () => {
      const previousCached = [rating('111', 8)];
      const merged = await reconcileRatingsWithOutbox([rating('111', 5)], [queued('111', 8)], previousCached);

      expect(merged).toHaveLength(1);
      expect(merged[0].taste).toBe(8);
    });

    it('overlays a comment-only change and leaves the taste alone', async () => {
      const merged = await reconcileRatingsWithOutbox(
        [rating('111', 8)],
        [queued('111', 8, { comment: 'still great' })],
        [rating('111', 8)],
      );
      expect(merged[0]).toMatchObject({ taste: 8, comment: 'still great' });
    });

    it('shows an explicit category clear made offline even though the server still has one', async () => {
      const merged = await reconcileRatingsWithOutbox(
        [rating('111', 8, { id: 'cat-1', name: 'Wine' })],
        [queued('111', 8, { categoryId: null })],
        [rating('111', 8, { id: 'cat-1', name: 'Wine' })],
      );
      expect(merged[0].category).toBeNull();
    });

    it('leaves the category untouched when the queued item never decided one', async () => {
      const merged = await reconcileRatingsWithOutbox(
        [rating('111', 9, { id: 'cat-1', name: 'Wine' })],
        [queued('111', 9)],
        [rating('111', 8, { id: 'cat-1', name: 'Wine' })],
      );
      expect(merged[0]).toMatchObject({ taste: 9, category: { id: 'cat-1', name: 'Wine' } });
    });

    it('shows a seed chosen offline as uncategorised until the flush materialises it', async () => {
      const merged = await reconcileRatingsWithOutbox(
        [rating('111', 7, { id: 'cat-beer', name: 'Beer' })],
        [queued('111', 9, { seedSlug: 'wine' })],
        null,
      );
      expect(merged[0].category).toBeNull();
    });

    // A queued categoryId with no name anywhere on this device (neither the
    // cached entry nor the base) must not fall back to showing whatever
    // category the base entry happens to have — that would misrepresent the
    // queued choice as something the user never made.
    it('shows a queued categoryId nobody can name as uncategorised, not the old category', async () => {
      const base = rating('111', 5, { id: 'old', name: 'Beer' });
      const merged = await reconcileRatingsWithOutbox(
        [base],
        [queued('111', 5, { categoryId: 'cat-wine' })],
        [base],
      );
      expect(merged[0].category).toBeNull();
    });

    it('falls back to the products cache when a queued rating has no entry anywhere else', async () => {
      await productCache('new').write({
        id: 'new',
        kind: 'PACKAGED',
        name: 'Negroni',
        brand: 'Artisan',
        image: null,
        description: null,
        packaged: null,
      });

      const merged = await reconcileRatingsWithOutbox([rating('other', 4)], [queued('new', 9)], null);

      expect(merged.map((entry) => entry.product.id)).toEqual(['new', 'other']);
      const recovered = merged.find((entry) => entry.product.id === 'new');
      expect(recovered).toMatchObject({ taste: 9, product: { name: 'Negroni', brand: 'Artisan' } });
    });

    it('still drops a queued rating this device has never cached anywhere, including the products cache', async () => {
      const merged = await reconcileRatingsWithOutbox([rating('other', 4)], [queued('new', 9)], null);
      expect(merged.map((entry) => entry.product.id)).toEqual(['other']);
    });

    it('returns the server list unchanged when nothing is queued', async () => {
      const server = [rating('111', 8)];
      expect(await reconcileRatingsWithOutbox(server, [], [rating('111', 8)])).toBe(server);
    });

    it('does not inject anything for a queued product this device never cached', async () => {
      // Defensive: a queued id with nothing in `previousCached` (should not
      // happen in practice — the optimistic write always precedes the
      // enqueue — but must not crash or inject a hole).
      const merged = await reconcileRatingsWithOutbox([rating('222', 3)], [queued('999', 4)], [rating('222', 3)]);
      expect(merged.map((entry) => entry.product.id)).toEqual(['222']);
    });
  });

  describe('groups (TICKET-P6-002 Slice B)', () => {
    function summary(id: string, overrides: Partial<GroupSummary> = {}): GroupSummary {
      return {
        id,
        name: `Group ${id}`,
        createdAt: '2026-12-24T00:00:00.000Z',
        memberCount: 2,
        myRole: 'MEMBER',
        ...overrides,
      };
    }

    function detail(id: string, overrides: Partial<GroupDetail> = {}): GroupDetail {
      return {
        ...summary(id),
        members: [{ userId: 'u1', username: 'Jano', role: 'ADMIN', joinedAt: '2026-12-24T00:00:00.000Z' }],
        ...overrides,
      };
    }

    it('round-trips the groups list', async () => {
      await groupsCache.write([summary('g1'), summary('g2')]);
      expect(await groupsCache.read()).toEqual([summary('g1'), summary('g2')]);
    });

    it('round-trips one group detail by id, independent of another', async () => {
      await groupDetailCache('g1').write(detail('g1', { code: 'ABCD2345', myRole: 'ADMIN' }));
      await groupDetailCache('g2').write(detail('g2'));

      expect(await groupDetailCache('g1').read()).toEqual(detail('g1', { code: 'ABCD2345', myRole: 'ADMIN' }));
      expect(await groupDetailCache('g2').read()).toEqual(detail('g2'));
      expect(await groupDetailCache('g3').read()).toBeNull();
    });

    // fix-cycle-1's omitted-`code`-key convention (groupController.ts#serializeDetail):
    // a demoted admin's NEXT successful read has no `code` field at all, and the
    // whole cached entry must be replaced, not merged, so the stale code does not
    // survive under the new (member) read.
    it('drops a stale invite code once a demoted admin writes a fresh (member) read', async () => {
      await groupDetailCache('g1').write(detail('g1', { code: 'ABCD2345', myRole: 'ADMIN' }));
      expect((await groupDetailCache('g1').read())?.code).toBe('ABCD2345');

      await groupDetailCache('g1').write(detail('g1', { myRole: 'MEMBER' }));
      const after = await groupDetailCache('g1').read();
      expect(after?.code).toBeUndefined();
      expect(after?.myRole).toBe('MEMBER');
    });

    it('caps the detail document at GROUP_DETAIL_CACHE_LIMIT, evicting the least recently written', async () => {
      const nowSpy = jest.spyOn(Date, 'now');
      for (let i = 0; i < GROUP_DETAIL_CACHE_LIMIT + 3; i += 1) {
        nowSpy.mockReturnValue(1_000 + i);
        await groupDetailCache(`g-${i}`).write(detail(`g-${i}`));
      }
      nowSpy.mockRestore();

      expect(await groupDetailCache('g-0').read()).toBeNull();
      expect(await groupDetailCache('g-2').read()).toBeNull();
      expect(await groupDetailCache(`g-${GROUP_DETAIL_CACHE_LIMIT + 2}`).read()).not.toBeNull();
    });

    it('dropGroupFromCaches removes the group from both the list and the detail document', async () => {
      await groupsCache.write([summary('g1'), summary('g2')]);
      await groupDetailCache('g1').write(detail('g1'));
      await groupDetailCache('g2').write(detail('g2'));

      await dropGroupFromCaches('g1');

      expect(await groupsCache.read()).toEqual([summary('g2')]);
      expect(await groupDetailCache('g1').read()).toBeNull();
      expect(await groupDetailCache('g2').read()).not.toBeNull();
    });

    it('dropGroupFromCaches is a harmless no-op when nothing is cached for that id', async () => {
      await expect(dropGroupFromCaches('ghost')).resolves.toBeUndefined();
    });
  });
});
