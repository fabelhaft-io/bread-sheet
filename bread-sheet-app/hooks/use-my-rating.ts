import { useCallback, useEffect, useRef, useState } from 'react';

import type { RatingEntry } from '@/features/ratings/types';
import { findCachedRating, ratingsCache } from '@/lib/offline/caches';
import { fetchAndReconcileRatings, readRatingsWithOutbox } from '@/lib/offline/outbox';

import { refreshGroupProducts } from '@/lib/offline/group-products';

import { useOutbox } from './use-outbox';

/**
 * The caller's own rating for one product, read out of the cached
 * `/api/users/me/ratings` payload (P8-002). Keyed by `Product.id` since
 * TICKET-P6-009.
 *
 * This replaces the `GET /api/ratings/me/:barcode` round trip the product
 * screen used to make — one fewer request per product open, online as well as
 * off. The list is only fetched when this device has never cached it (a cold
 * install, or a deep link straight into a product): that is still a single
 * request, and it primes the Home tab at the same time.
 */
export function useMyRating(userId: string | null, productId: string, registered = false) {
  const { ratingsVersion } = useOutbox();
  const [rating, setRating] = useState<RatingEntry | null>(() =>
    findCachedRating(ratingsCache.peek(), productId),
  );
  const [isResolved, setIsResolved] = useState(() => ratingsCache.peek() !== null);

  // Reads the on-disk cache — an external system React cannot consult during
  // render — so the synchronous clear-on-sign-out is the intended pattern here.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!userId) {
      setRating(null);
      setIsResolved(true);
      return;
    }
    let cancelled = false;
    (async () => {
      const cached = await readRatingsWithOutbox();
      if (cancelled) return;
      if (cached) {
        setRating(findCachedRating(cached, productId));
        setIsResolved(true);
        return;
      }
      try {
        if (registered) void refreshGroupProducts(userId);
        const merged = await fetchAndReconcileRatings(userId);
        if (!cancelled) setRating(findCachedRating(merged, productId));
      } catch {
        // Offline or an API failure — the user simply gets no pre-filled score.
      } finally {
        if (!cancelled) setIsResolved(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, productId, registered]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /** Reflect a just-submitted (or just-queued) rating without a refetch. */
  const applyLocalRating = useCallback((entry: RatingEntry) => {
    setRating(entry);
  }, []);

  const reseedRating = useCallback(() => {
    if (!userId) return;
    const cached = ratingsCache.peek();
    if (cached) setRating(findCachedRating(cached, productId));
  }, [userId, productId]);

  // Resync with no network request once the outbox rewrites the cache (a
  // sync or a reverted drop) — mirrors the Home tab's `reseed` pattern. The
  // ref skips the very first render, since a version already nonzero at
  // mount time was already reflected by the mount effect above.
  const seenRatingsVersion = useRef(ratingsVersion);
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (seenRatingsVersion.current === ratingsVersion) return;
    seenRatingsVersion.current = ratingsVersion;
    reseedRating();
  }, [ratingsVersion, reseedRating]);
  /* eslint-enable react-hooks/set-state-in-effect */

  return { rating, isResolved, applyLocalRating, reseedRating };
}
