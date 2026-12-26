import type { HomeSort } from '@/features/home/rated-products';
import type { RatingEntry, RatingsSummary } from '@/features/ratings/types';
import type { ProductDetail } from '@/features/products/types';
import type { RatingCategory, UserCategory } from '@/features/categories/types';
import type { CategoryFilterSelection } from '@/features/categories/filter';
import type { GroupActivity, GroupDetail, GroupProducts, GroupSummary } from '@/features/groups/types';

import { getActiveCacheUser, peekCache, readCache, removeCache, writeCache } from './store';

/**
 * The three read caches Phase 8 keeps on disk (P8-002), expressed as
 * {@link ResourceCache} descriptors so `useCachedResource` does not need to
 * know how any of them are laid out.
 *
 * Document names (one JSON file each, per user):
 *   - `products` — `Product.id` → product, LRU-capped at
 *     {@link PRODUCT_CACHE_LIMIT}, plus a `gtin → id` index (TICKET-P6-009)
 *     so an offline scan of a cached product still resolves without a
 *     network round trip.
 *   - `ratings`  — the `/api/users/me/ratings` payload verbatim
 *   - `recents`  — the "Recently Opened" list
 *
 * Products live in a single map document rather than one file per id:
 * ~200 small records is trivial to read in one go, and it makes LRU eviction a
 * sort instead of a directory walk.
 */

export const PRODUCTS_DOC = 'products';
export const RATINGS_DOC = 'ratings';
export const RECENTS_DOC = 'recents';
export const CATEGORIES_DOC = 'categories';
export const CATEGORY_FILTER_DOC = 'category-filter';
export const GROUPS_DOC = 'groups';
export const GROUP_DETAIL_DOC = 'group-detail';

/** Matches the server's `MAX_GROUPS_PER_USER` (`constants/groupConfig.ts`) — a
 * generous LRU cap for the detail document, since a user can never belong to
 * more groups than that anyway. */
export const GROUP_DETAIL_CACHE_LIMIT = 20;

/** Maximum number of products retained on disk; least-recently-seen evicted. */
export const PRODUCT_CACHE_LIMIT = 200;

/**
 * A cache a screen can paint from. `peek` is synchronous and only hits values
 * this process has already touched — that is what allows a first-frame render
 * without a spinner; `read` covers the cold-start case.
 */
export interface ResourceCache<T> {
  peek(): T | null;
  read(): Promise<T | null>;
  write(value: T): Promise<void>;
}

// ─── Products ─────────────────────────────────────────────────────────────────

interface ProductCacheEntry {
  data: ProductDetail;
  /** Epoch millis of the last read-through; drives LRU eviction. */
  touchedAt: number;
}

/**
 * On-disk shape of the `products` document (TICKET-P6-009). `byId` is the
 * LRU-capped map keyed by `Product.id`; `gtinIndex` is a reverse lookup so a
 * scanned or typed GTIN can resolve to an id without a network request — the
 * resolver screen checks it before calling the server.
 */
interface ProductsDoc {
  byId: Record<string, ProductCacheEntry>;
  gtinIndex: Record<string, string>;
}

const EMPTY_DOC: ProductsDoc = { byId: {}, gtinIndex: {} };

function evict(doc: ProductsDoc): ProductsDoc {
  const entries = Object.entries(doc.byId);
  if (entries.length <= PRODUCT_CACHE_LIMIT) return doc;
  entries.sort((a, b) => b[1].touchedAt - a[1].touchedAt);
  const kept = entries.slice(0, PRODUCT_CACHE_LIMIT);
  const keptIds = new Set(kept.map(([id]) => id));
  const gtinIndex = Object.fromEntries(
    Object.entries(doc.gtinIndex).filter(([, id]) => keptIds.has(id)),
  );
  return { byId: Object.fromEntries(kept), gtinIndex };
}

/** Cache descriptor for one product, backed by the shared `products` document. */
export function productCache(id: string): ResourceCache<ProductDetail> {
  return {
    peek() {
      const doc = peekCache<ProductsDoc>(PRODUCTS_DOC);
      return doc?.byId[id]?.data ?? null;
    },
    async read() {
      const doc = await readCache<ProductsDoc>(PRODUCTS_DOC);
      return doc?.byId[id]?.data ?? null;
    },
    async write(product) {
      const doc = (await readCache<ProductsDoc>(PRODUCTS_DOC)) ?? EMPTY_DOC;
      const gtin = product.packaged?.gtin;
      const next = evict({
        byId: { ...doc.byId, [id]: { data: product, touchedAt: Date.now() } },
        gtinIndex: gtin ? { ...doc.gtinIndex, [gtin]: id } : doc.gtinIndex,
      });
      await writeCache(PRODUCTS_DOC, next);
    },
  };
}

function resolveProductId(gtin: string, opened: ProductsDoc | null,
  ratings: RatingEntry[] | null, shared: GroupProducts | null): string | null {
  return opened?.gtinIndex[gtin] ?? ratings?.find(({ product }) => product.gtin === gtin)?.product.id
    ?? shared?.products.find((product) => product.gtin === gtin)?.id ?? null;
}

export function peekProductIdByGtin(gtin: string): string | null {
  return resolveProductId(gtin, peekCache<ProductsDoc>(PRODUCTS_DOC), ratingsCache.peek(), groupProductsCache.peek());
}

/** Load all three local sources before falling through to a network lookup. */
export async function readProductIdByGtin(gtin: string): Promise<string | null> {
  const userId = getActiveCacheUser();
  const [opened, ratings, shared] = await Promise.all([
    readCache<ProductsDoc>(PRODUCTS_DOC), ratingsCache.read(), groupProductsCache.read(),
  ]);
  return getActiveCacheUser() === userId ? resolveProductId(gtin, opened, ratings, shared) : null;
}

// ─── Ratings ──────────────────────────────────────────────────────────────────

export const ratingsCache: ResourceCache<RatingEntry[]> = {
  peek: () => peekCache<RatingEntry[]>(RATINGS_DOC),
  read: () => readCache<RatingEntry[]>(RATINGS_DOC),
  write: (value) => writeCache(RATINGS_DOC, value),
};

/**
 * "My rating for this product", read out of the cached `/api/users/me/ratings`
 * payload. This is what replaces the per-product
 * `GET /api/ratings/me/:barcode` round trip on the product screen — online as
 * well as offline. Keyed by `Product.id` since TICKET-P6-009.
 */
export function findCachedRating(
  ratings: RatingEntry[] | null,
  productId: string,
): RatingEntry | null {
  return ratings?.find((entry) => entry.product.id === productId) ?? null;
}

/**
 * Fold a just-submitted rating into the cached list so the Home tab and the
 * product screen reflect it immediately — including when the write is still
 * sitting in the outbox and the server has never seen it.
 */
export async function upsertCachedRating(
  entry: RatingEntry,
  userId = getActiveCacheUser(),
): Promise<void> {
  if (getActiveCacheUser() !== userId) return;
  const current = (await ratingsCache.read()) ?? [];
  if (getActiveCacheUser() !== userId) return;
  const without = current.filter((item) => item.product.id !== entry.product.id);
  await ratingsCache.write([entry, ...without]);
}

/** The parts of a queued rating this reconciliation needs — a structural
 * subset of `OutboxRating` (`lib/offline/outbox.ts`), kept local to avoid a
 * dependency the other way. */
export interface QueuedRatingIntent {
  productId: string;
  taste: number;
  comment: string | null;
  categoryId?: string | null;
  seedSlug?: string;
  shareGroupIds?: string[];
  queuedAt?: number;
}

/**
 * Fold ratings still sitting in the offline outbox into a freshly fetched
 * server list, so a `GET` that lands before (or while) a queued `POST` is
 * still pending never overwrites the user's latest intent — whether that's
 * a rating the server has never seen, or a *change* to one it already has.
 *
 * While a product is queued, its taste/comment/category/sharing decision always
 * wins over whatever the server currently reports for it; the server only
 * supplies the fields the queued item has no opinion on (product metadata,
 * and a category it never touched). Once nothing is queued for a product,
 * the server's entry passes through untouched.
 *
 * A queued product neither the server nor `previousCached` has anything for
 * (a cold start, or a cache that was lost or overwritten) falls back to the
 * `products` cache for enough to render — id, name, brand, image — and is
 * only dropped if that device has never seen the product at all either.
 */
export async function reconcileRatingsWithOutbox(
  serverRatings: RatingEntry[],
  queuedItems: readonly QueuedRatingIntent[],
  previousCached: RatingEntry[] | null,
): Promise<RatingEntry[]> {
  if (queuedItems.length === 0) return serverRatings;

  const queuedByProduct = new Map(queuedItems.map((item) => [item.productId, item]));
  const previousByProduct = new Map((previousCached ?? []).map((entry) => [entry.product.id, entry]));

  const merged = serverRatings.map((entry) => {
    const queued = queuedByProduct.get(entry.product.id);
    if (!queued) return entry;
    return overlayQueuedIntent(entry, queued, previousByProduct.get(entry.product.id));
  });

  const serverIds = new Set(serverRatings.map((entry) => entry.product.id));
  const missing = queuedItems.filter((item) => !serverIds.has(item.productId));
  const products = missing.some((item) => !previousByProduct.has(item.productId))
    ? await readCache<ProductsDoc>(PRODUCTS_DOC)
    : null;
  const newlyQueued = missing
    .map((item) => {
      const base = previousByProduct.get(item.productId) ?? fallbackRatingBase(products?.byId[item.productId]?.data);
      return base ? overlayQueuedIntent(base, item, base) : null;
    })
    .filter((entry): entry is RatingEntry => entry != null);

  return newlyQueued.length ? [...newlyQueued, ...merged] : merged;
}

/**
 * A minimal, unsynced-looking rating entry built purely from the `products`
 * cache — the last resort when a queued product has no entry anywhere else.
 * `null` when this device has never cached the product either, at which
 * point there is nothing left to render it with.
 */
function fallbackRatingBase(product?: ProductDetail): RatingEntry | null {
  if (!product) return null;
  return {
    id: `local:${product.id}`,
    score: 0,
    taste: 0,
    comment: null,
    createdAt: new Date().toISOString(),
    product: {
      id: product.id,
      kind: product.kind,
      name: product.name,
      brand: product.brand,
      image: product.image,
      gtin: product.packaged?.gtin,
    },
    category: null,
  };
}

/** Applies the queued intent onto a base entry. */
function overlayQueuedIntent(
  base: RatingEntry,
  queued: QueuedRatingIntent,
  cached?: RatingEntry,
): RatingEntry {
  return {
    ...base,
    score: queued.taste,
    taste: queued.taste,
    comment: queued.comment,
    updatedAt: cached?.updatedAt ?? (queued.queuedAt !== undefined ? new Date(queued.queuedAt).toISOString() : base.updatedAt),
    sharedGroupIds: queued.shareGroupIds ?? base.sharedGroupIds,
    category: resolveQueuedCategory(queued, base.category, cached?.category ?? null),
  };
}

/**
 * A seed not yet materialised has no id to display (shown as uncategorised
 * until the flush resolves it); an explicit `categoryId: null` clears it;
 * omitting both fields means the category was never touched this session,
 * so whatever the base entry already has stands. An existing-category id
 * has no name on the outbox item itself — the cached entry written
 * alongside the same enqueue usually carries the matching name; if neither
 * that nor the base entry can name it, showing the base's (different,
 * possibly stale) category would misrepresent the queued choice, so this
 * reads as uncategorised instead.
 */
function resolveQueuedCategory(
  queued: QueuedRatingIntent,
  baseCategory: RatingCategory | null,
  cachedCategory: RatingCategory | null,
): RatingCategory | null {
  if (queued.seedSlug !== undefined) return null;
  if (queued.categoryId === undefined) return baseCategory;
  if (queued.categoryId === null) return null;
  if (cachedCategory?.id === queued.categoryId) return cachedCategory;
  if (baseCategory?.id === queued.categoryId) return baseCategory;
  return null;
}

// ─── Recently opened ──────────────────────────────────────────────────────────

/** On-disk form of a recent product — `viewedAt` as an ISO string. */
export interface StoredRecentProduct {
  id: string;
  name: string;
  brand: string | null;
  image: string | null;
  viewedAt: string;
}

export const recentsCache: ResourceCache<StoredRecentProduct[]> = {
  peek: () => peekCache<StoredRecentProduct[]>(RECENTS_DOC),
  read: () => readCache<StoredRecentProduct[]>(RECENTS_DOC),
  write: (value) => writeCache(RECENTS_DOC, value),
};

// ─── Categories (TICKET-P6-003) ───────────────────────────────────────────────

/**
 * The caller's own `GET /api/users/me/categories` payload — what lets the
 * rating screen's picker and the Manage Categories screen paint from cache
 * (and, for the picker, pre-select a suggestion) before any network request
 * completes, same stale-while-revalidate pattern as `ratingsCache`.
 */
export const categoriesCache: ResourceCache<UserCategory[]> = {
  peek: () => peekCache<UserCategory[]>(CATEGORIES_DOC),
  read: () => readCache<UserCategory[]>(CATEGORIES_DOC),
  write: (value) => writeCache(CATEGORIES_DOC, value),
};

/**
 * The Home tab's selected category chip. Not a server resource — a view
 * preference — but persisted the same way (user-namespaced, on disk) so it
 * survives a restart, per the ticket's AC.
 */
export const categoryFilterCache: ResourceCache<CategoryFilterSelection> = {
  peek: () => peekCache<CategoryFilterSelection>(CATEGORY_FILTER_DOC),
  read: () => readCache<CategoryFilterSelection>(CATEGORY_FILTER_DOC),
  write: (value) => writeCache(CATEGORY_FILTER_DOC, value),
};

export const homeSortCache: ResourceCache<HomeSort> = sharingCache<HomeSort>('home-sort');

// ─── Groups (TICKET-P6-002 Slice B) ───────────────────────────────────────────

/**
 * `GET /api/groups` — my groups, with member count and role. Reads render
 * this from cache with the standard offline indicator; every write (create,
 * join, rename, leave, kick, role change, regenerate, delete) is online-only
 * and reports being offline rather than queueing (ticket: "group writes are
 * online-only").
 */
export const groupsCache: ResourceCache<GroupSummary[]> = {
  peek: () => peekCache<GroupSummary[]>(GROUPS_DOC),
  async read() {
    const groups = await readCache<GroupSummary[]>(GROUPS_DOC);
    notifyGroupProducts();
    return groups;
  },
  write(value) {
    const write = writeCache(GROUPS_DOC, value);
    notifyGroupProducts();
    return write;
  },
};

interface GroupDetailCacheEntry {
  data: GroupDetail;
  touchedAt: number;
}

interface GroupDetailDoc {
  byId: Record<string, GroupDetailCacheEntry>;
}

const EMPTY_GROUP_DETAIL_DOC: GroupDetailDoc = { byId: {} };

function evictGroupDetail(doc: GroupDetailDoc): GroupDetailDoc {
  const entries = Object.entries(doc.byId);
  if (entries.length <= GROUP_DETAIL_CACHE_LIMIT) return doc;
  entries.sort((a, b) => b[1].touchedAt - a[1].touchedAt);
  return { byId: Object.fromEntries(entries.slice(0, GROUP_DETAIL_CACHE_LIMIT)) };
}

/**
 * Cache descriptor for one group's detail, backed by a shared `group-detail`
 * document — same LRU-over-one-document shape as `productCache`.
 *
 * `write` stores exactly what the server returned this time, replacing the
 * whole entry rather than merging onto the previous one — this is what makes
 * a demoted admin's cached invite `code` disappear on the very next
 * successful read: the server omits the `code` key entirely for a non-admin
 * (`groupController.ts#serializeDetail`), so the new object simply has no
 * `code` field to carry forward.
 */
export function groupDetailCache(id: string): ResourceCache<GroupDetail> {
  return {
    peek() {
      const doc = peekCache<GroupDetailDoc>(GROUP_DETAIL_DOC);
      return doc?.byId[id]?.data ?? null;
    },
    async read() {
      const doc = await readCache<GroupDetailDoc>(GROUP_DETAIL_DOC);
      return doc?.byId[id]?.data ?? null;
    },
    async write(detail) {
      const doc = (await readCache<GroupDetailDoc>(GROUP_DETAIL_DOC)) ?? EMPTY_GROUP_DETAIL_DOC;
      const next = evictGroupDetail({
        byId: { ...doc.byId, [id]: { data: detail, touchedAt: Date.now() } },
      });
      await writeCache(GROUP_DETAIL_DOC, next);
    },
  };
}

/**
 * Drops a group from both caches — called when a read answers
 * `403 not_a_group_member` for a group this device previously cached (the
 * caller was kicked, left on another device, or the group was deleted): the
 * detail screen shows a friendly "you're no longer a member" state instead
 * of a stale member list, and the list screen stops offering a group the
 * caller can no longer open.
 */
export async function dropGroupFromCaches(id: string): Promise<void> {
  const userId = getActiveCacheUser();
  await setGroupExcluded(id, true);
  if (getActiveCacheUser() !== userId) return;
  await removeCache(activityKey(id));
  const detailDoc = (await readCache<GroupDetailDoc>(GROUP_DETAIL_DOC)) ?? EMPTY_GROUP_DETAIL_DOC;
  if (id in detailDoc.byId) {
    const rest = { ...detailDoc.byId };
    delete rest[id];
    await writeCache(GROUP_DETAIL_DOC, { byId: rest });
  }
  const list = (await readCache<GroupSummary[]>(GROUPS_DOC)) ?? [];
  if (list.some((g) => g.id === id)) {
    await groupsCache.write(list.filter((g) => g.id !== id));
  }
}

const activityKey = (id: string) => `group-activity-${id}`;
const summaryKey = (id: string) => `ratings-summary-${id}`;

function sharingCache<T>(name: string): ResourceCache<T> {
  return { peek: () => peekCache<T>(name), read: () => readCache<T>(name),
    write: (data) => writeCache(name, data) };
}

export const groupActivityCache = (id: string) => sharingCache<GroupActivity>(activityKey(id));
export function ratingsSummaryCache(id: string): ResourceCache<RatingsSummary> {
  const cache = sharingCache<RatingsSummary>(summaryKey(id));
  return {
    ...cache,
    async read() {
      // Publish membership exclusions before a cold summary can paint.
      await excludedGroupsCache.read();
      notifyGroupProducts();
      return cache.read();
    },
  };
}
export const dropRatingsSummary = (id: string) => removeCache(summaryKey(id));

const groupProductsListeners = new Set<() => void>();
function notifyGroupProducts() {
  groupProductsListeners.forEach((listener) => listener());
}

export function subscribeGroupProducts(listener: () => void) {
  groupProductsListeners.add(listener);
  return () => { groupProductsListeners.delete(listener); };
}

export const excludedGroupsCache = sharingCache<string[]>('excludedGroups');
const groupProductsDocument = sharingCache<GroupProducts>('groupProducts');

export const groupProductsCache: ResourceCache<GroupProducts> = {
  peek: groupProductsDocument.peek,
  async read() {
    await Promise.all([groupProductsDocument.read(), excludedGroupsCache.read()]);
    notifyGroupProducts();
    return groupProductsDocument.peek();
  },
  async write(data) {
    const userId = getActiveCacheUser();
    await excludedGroupsCache.read();
    if (getActiveCacheUser() !== userId) return;
    const excluded = excludedGroupsCache.peek() ?? [];
    const write = groupProductsDocument.write({ products: data.products.flatMap((product) => {
      const groups = product.groups.filter(({ id, count }) => count > 0 && !excluded.includes(id));
      return groups.length ? [{ ...product, groups }] : [];
    }) });
    notifyGroupProducts();
    await write;
  },
};

/** Also masks stale per-product summaries, which are stored in separate documents. */
export async function setGroupExcluded(id: string, exclude: boolean, userId = getActiveCacheUser()) {
  if (getActiveCacheUser() !== userId) return;
  await Promise.all([excludedGroupsCache.read(), groupProductsDocument.read()]);
  if (getActiveCacheUser() !== userId) return;
  const excluded = (excludedGroupsCache.peek() ?? []).filter((value) => value !== id);
  const write = excludedGroupsCache.write(exclude ? [...excluded, id] : excluded);
  notifyGroupProducts();
  const data = groupProductsDocument.peek();
  if (exclude && data) await groupProductsCache.write(data);
  await write;
}
