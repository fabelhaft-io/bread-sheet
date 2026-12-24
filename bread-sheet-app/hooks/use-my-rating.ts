import { useCallback, useEffect, useRef, useState } from 'react';

import type { RatingEntry } from '@/features/ratings/types';
import { api } from '@/lib/api';
import { findCachedRating, ratingsCache, reconcileRatingsWithOutbox } from '@/lib/offline/caches';
import { getActiveCacheUser } from '@/lib/offline/store';
import { peekOutbox } from '@/lib/offline/outbox';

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
export function useMyRating(userId: string | null, productId: string) {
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
      const cached = await ratingsCache.read();
      if (cancelled) return;
      if (cached) {
        setRating(findCachedRating(cached, productId));
        setIsResolved(true);
        return;
      }
      try {
        const fresh = await api.get<RatingEntry[]>('/api/users/me/ratings');
        if (cancelled) return;
        // A rating queued in the offline outbox but not yet acknowledged by
        // the server must not vanish just because this cold-start GET landed
        // first — same race the Home tab's own fetch guards against.
        const merged = reconcileRatingsWithOutbox(
          fresh,
          peekOutbox().map((item) => item.productId),
          ratingsCache.peek(),
        );
        // The account may have changed while the request was in flight; these
        // are one user's private ratings and must not land in another's cache.
        if (getActiveCacheUser() === userId) await ratingsCache.write(merged);
        setRating(findCachedRating(merged, productId));
      } catch {
        // Offline or an API failure — the user simply gets no pre-filled score.
      } finally {
        if (!cancelled) setIsResolved(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, productId]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /** Reflect a just-submitted (or just-queued) rating without a refetch. */
  const applyLocalRating = useCallback((entry: RatingEntry) => {
    setRating(entry);
  }, []);

  // Resync with no network request once the outbox has rewritten the cache
  // with authoritative server state (a sync, or a reverted drop) — mirrors
  // the Home tab's `reseed` pattern (see app/(tabs)/index.tsx and
  // `lib/offline/outbox.ts`'s post-flush revalidation). The ref skips the
  // very first render so a version already nonzero at mount time — this
  // screen opened after a flush that happened while it wasn't around — does
  // not trigger a redundant resync; the mount effect above already read the
  // (already-correct) cache.
  const seenRatingsVersion = useRef(ratingsVersion);
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (seenRatingsVersion.current === ratingsVersion) return;
    seenRatingsVersion.current = ratingsVersion;
    if (!userId) return;
    const cached = ratingsCache.peek();
    if (cached) setRating(findCachedRating(cached, productId));
  }, [ratingsVersion, userId, productId]);
  /* eslint-enable react-hooks/set-state-in-effect */

  return { rating, isResolved, applyLocalRating };
}
