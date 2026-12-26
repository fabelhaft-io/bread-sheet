import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import {
  BASE_BACKOFF_MS,
  type FlushResult,
  type OutboxFailure,
  type OutboxRating,
  backoffFor,
  clearOutboxBackoff,
  enqueueRating,
  flushOutbox,
  peekOutbox,
  probeConnectivity,
  readOutbox,
} from '@/lib/offline/outbox';

import { upsertCachedRating } from '@/lib/offline/caches';
import type { RatingEntry } from '@/features/ratings/types';

import { refreshGroupProducts } from '@/lib/offline/group-products';
import { useSession } from './use-session';

/**
 * App-wide view of the offline rating queue (P8-004).
 *
 * Holds two things screens care about: which products are still waiting to
 * reach the server (so a rating can be marked "not yet synced"), and which ones
 * the server refused outright (so the user is told rather than left believing a
 * rating landed). Flushes on mount and on every foreground — without a
 * connectivity library, "the app came back to the front" is the cheapest
 * reliable signal that a retry is worth attempting.
 *
 * ## Self-healing while the app stays open (P9-013)
 *
 * The above was never enough on its own: a device that regains connectivity
 * while the app is simply sitting on a screen (no background/foreground
 * cycle, no pull-to-refresh) saw a queued rating stay "not synced" and a
 * "you're offline" banner stay up for however long the user kept the app in
 * the foreground — there was nothing that noticed on its own. A screen
 * registers its own "I'm currently showing offline" state via
 * `reportOffline(id, isOffline)`; while the app is active and either
 * something is queued or some screen has reported offline, a self-rescheduling
 * `setTimeout` loop (never a bare `setInterval` — that can overlap a slow
 * request with the next tick, which `pollRunningRef` guards against as a second
 * line of defence) calls `flush()` every tick and, only when a screen is
 * reporting offline, also calls `probeConnectivity()` — `flushOutbox()` alone
 * is a no-op against an empty queue, so a screen with nothing queued but
 * still showing stale cached data would otherwise never be told connectivity
 * came back. The loop stops rescheduling itself the moment neither condition
 * holds, so a fully-synced, fully-online app makes zero requests here —
 * frugal, since the server allows only 100 requests/15 min per IP.
 *
 * The cadence distinguishes *why* a probe failed (`isProbeBackoffError`): a
 * plain `NetworkError` (still offline, or a `fetch` that never reached the
 * server) keeps the fixed `BASE_BACKOFF_MS` cadence, since growing a
 * half-hour-capped backoff on top of "no signal" would make the exact moment
 * connectivity returns (coming out of a tunnel) invisible for up to 30
 * minutes — the opposite of this ticket's goal. A `429`/`5xx` (the server
 * itself is struggling, not the user's connection) grows the same
 * `backoffFor` curve the per-item outbox retry already uses, so a struggling
 * backend is not hammered every 30 s.
 *
 * A successful probe additionally calls `clearOutboxBackoff()` before its
 * extra `flush()` — a rating that grew a backoff from an earlier `5xx`/`429`
 * retry must not sit out the rest of that now-stale delay just because
 * reconnection happened to land mid-backoff; confirmed connectivity means
 * "retry everything now", not "retry everything whenever each item's own
 * clock says to".
 *
 * `mountedRef` exists for one specific race: a consumer's `reportOffline(id,
 * false)` cleanup can run *after* this provider's own unmount cleanup rather
 * than before it (observed when a screen and this provider unmount together,
 * e.g. the whole tree tearing down) — without this flag, that late call's
 * `maybeSchedulePoll()` would schedule a brand new real timer with nothing
 * left mounted to ever clear it, leaking it for as long as the process runs.
 *
 * ## Per-screen resources beyond the ratings list (P9-013 follow-up)
 *
 * `ratingsVersion` only ever tells a consumer "the *ratings* cache was
 * rewritten" — exactly right for the Home tab, but useless to the product
 * screen (its own `useCachedResource<Product>` call) or the gtin resolver
 * (not a cached resource at all, just a one-shot lookup): re-reading the
 * ratings cache would never refresh either of those. `reportOffline` therefore
 * takes an optional `onReconnect` callback alongside the id; a successful
 * probe invokes every registered id's callback (if it supplied one) in the
 * same tick as the extra flush above, so each screen refreshes *its own*
 * resource the same ~30 s after connectivity returns, without a second
 * polling mechanism or any extra requests when nothing is actually offline —
 * only the ids currently registered (i.e. currently reporting offline) ever
 * get called.
 */

interface OutboxContextValue {
  queued: OutboxRating[];
  failures: OutboxFailure[];
  /** Product ids with a rating still in the queue. */
  isQueued: (productId: string) => boolean;
  enqueue: (input: {
    productId: string;
    taste: number;
    comment: string | null;
    categoryId?: string | null;
    seedSlug?: string;
    shareGroupIds?: string[];
  }, optimistic?: RatingEntry) => Promise<void>;
  flush: () => Promise<void>;
  dismissFailures: () => void;
  /** Notifies Home and useMyRating of optimistic writes and flush outcomes. */
  ratingsVersion: number;
  /**
   * A screen registers (and, on cleanup or once it stops being offline,
   * unregisters) its own "I'm currently showing offline" state under a
   * stable id. While any id is registered, the self-healing poll (above)
   * also probes connectivity, not just flushes the queue. Safe to call with
   * the same id repeatedly; calling with `isOffline: false` unregisters it.
   * `onReconnect`, when supplied, is called once a probe actually confirms
   * connectivity is back — the hook to refresh whatever resource that
   * specific screen owns (the ratings list is covered for free via
   * `ratingsVersion` instead; this is for everything else).
   */
  reportOffline: (id: string, isOffline: boolean, onReconnect?: () => void) => void;
}

const EMPTY_QUEUE: OutboxRating[] = [];

const OutboxContext = createContext<OutboxContextValue>({
  queued: [],
  failures: [],
  isQueued: () => false,
  enqueue: async () => {},
  flush: async () => {},
  dismissFailures: () => {},
  ratingsVersion: 0,
  reportOffline: () => {},
});

export function useOutbox() {
  return useContext(OutboxContext);
}

export function OutboxProvider({ children }: { children: ReactNode }) {
  const { session, isAnonymous } = useSession();
  const userId = session?.user.id ?? null;

  const [queueSnapshot, setQueueSnapshot] = useState(() => ({ userId, items: peekOutbox() }));
  // Never expose the previous user's badges while the new queue loads from disk.
  const queued = queueSnapshot.userId === userId ? queueSnapshot.items : EMPTY_QUEUE;
  const [failures, setFailures] = useState<OutboxFailure[]>([]);
  const [ratingsVersion, setRatingsVersion] = useState(0);

  // Always the latest `userId`, independent of which render's `flush`
  // closure is still awaiting its own `flushOutbox()` call.
  const userIdRef = useRef(userId);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  // Mirrors `queued` for the poll loop below, which reads it from a
  // `setTimeout` callback rather than a render — a dependency array can't
  // "see" a ref, which is exactly why this needs to exist alongside the state.
  const queuedRef = useRef(queued);
  useEffect(() => {
    queuedRef.current = queued;
  }, [queued]);

  // Screens currently reporting "I'm showing offline" (see `reportOffline`),
  // each with the callback (if any) to run once a probe confirms reconnection.
  const offlineReportersRef = useRef<Map<string, (() => void) | undefined>>(new Map());

  // The app is assumed active at mount — nothing in this tree would be
  // rendering if it weren't — and only flips on an explicit background
  // transition below. This matches the existing mount-time flush, which has
  // never waited for an `AppState` event either.
  const appActiveRef = useRef(true);

  // Flips false exactly once, in this provider's own unmount cleanup below.
  // Needed because a consumer's `reportOffline(id, false)` cleanup (a screen
  // unmounting alongside this provider, e.g. in a test that renders both and
  // tears the whole tree down together) is not guaranteed to run *before*
  // this provider's own effects finish cleaning up — observed in practice to
  // run after, which would otherwise let that late call's `maybeSchedulePoll()`
  // schedule a fresh real timer with nothing left mounted to ever clear it.
  const mountedRef = useRef(true);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollRunningRef = useRef(false);
  // Grows only on a `429`/`5xx` probe failure; a plain `NetworkError` (or a
  // successful probe) resets it to 0 — see the module doc comment above.
  const probeBackoffAttemptsRef = useRef(0);
  // Indirection so `maybeSchedulePoll` never has to depend on `runPollTick`
  // (which itself depends on `maybeSchedulePoll`) — breaks what would
  // otherwise be a `useCallback` dependency cycle.
  const runPollTickRef = useRef<() => Promise<void>>(async () => {});
  // Same indirection for `flush`, which is declared below (it needs
  // `userIdRef`/state setters already in scope) but is called from the poll
  // tick above it.
  const flushRef = useRef<() => Promise<void>>(async () => {});

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const shouldPoll = useCallback(() => {
    return (
      mountedRef.current &&
      appActiveRef.current &&
      !!userIdRef.current &&
      (queuedRef.current.length > 0 || offlineReportersRef.current.size > 0)
    );
  }, []);

  const maybeSchedulePoll = useCallback(() => {
    if (!shouldPoll() || pollTimerRef.current || pollRunningRef.current) return;
    const delay =
      probeBackoffAttemptsRef.current > 0
        ? backoffFor(probeBackoffAttemptsRef.current - 1)
        : BASE_BACKOFF_MS;
    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      void runPollTickRef.current();
    }, delay);
  }, [shouldPoll]);

  const runPollTick = useCallback(async () => {
    // Overlap guard: belt-and-braces alongside the single `pollTimerRef`
    // slot above — this is what keeps a tick that is still awaiting a slow
    // request from ever running concurrently with another.
    if (pollRunningRef.current || !shouldPoll()) return;
    pollRunningRef.current = true;
    try {
      await flushRef.current();
      if (userIdRef.current && offlineReportersRef.current.size > 0) {
        const result = await probeConnectivity(userIdRef.current);
        if (result.ok) {
          probeBackoffAttemptsRef.current = 0;
          // Connectivity is confirmed — a queued item that grew a backoff
          // from an earlier 5xx/429 must not wait out the rest of a now-stale
          // delay; unstick it and flush again immediately, within this same
          // tick, rather than on whatever its own backoff happens to allow.
          await clearOutboxBackoff();
          await flushRef.current();
          // Tell every currently-offline screen its own resource is worth
          // refreshing now — the ratings list is covered for free by the
          // `ratingsVersion` bump the flush above may have just caused, but a
          // screen with no queued item of its own (the product screen, the
          // gtin resolver) only ever hears about reconnection through this.
          for (const onReconnect of offlineReportersRef.current.values()) {
            onReconnect?.();
          }
        } else if (!result.backoff) {
          probeBackoffAttemptsRef.current = 0;
        } else {
          probeBackoffAttemptsRef.current += 1;
        }
      }
    } finally {
      pollRunningRef.current = false;
    }
    maybeSchedulePoll();
  }, [maybeSchedulePoll, shouldPoll]);

  useEffect(() => {
    runPollTickRef.current = runPollTick;
  }, [runPollTick]);

  const reportOffline = useCallback(
    (id: string, isOffline: boolean, onReconnect?: () => void) => {
      if (isOffline) {
        offlineReportersRef.current.set(id, onReconnect);
      } else {
        offlineReportersRef.current.delete(id);
      }
      maybeSchedulePoll();
    },
    [maybeSchedulePoll],
  );

  const published = useRef(new WeakSet<FlushResult>());
  const flush = useCallback(async () => {
    if (!userId) return;
    const publish = (result: FlushResult) => {
      if (result.aborted || userIdRef.current !== userId || published.current.has(result)) return;
      published.current.add(result);
      setQueueSnapshot({ userId, items: result.remaining });
      if (result.dropped.length) setFailures(prev => [...prev, ...result.dropped]);
      if (result.synced.length && !isAnonymous) void refreshGroupProducts(userId);
      if (result.synced.length || result.dropped.length) setRatingsVersion(prev => prev + 1);
    };
    publish(await flushOutbox(userId, publish));
  }, [userId, isAnonymous]);

  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  const enqueue = useCallback(
    async (input: {
      productId: string;
      taste: number;
      comment: string | null;
      categoryId?: string | null;
      seedSlug?: string;
      shareGroupIds?: string[];
    }, optimistic?: RatingEntry) => {
      const next = await enqueueRating(input);
      if (optimistic) await upsertCachedRating(optimistic, userId);
      // A stale completion would replace the incoming user's hydrated snapshot,
      // hiding their badges even though the old user's badges are scoped out.
      if (userIdRef.current === userId) {
        setQueueSnapshot({ userId, items: next });
        if (optimistic) setRatingsVersion(prev => prev + 1);
      }
    },
    [userId],
  );

  const dismissFailures = useCallback(() => setFailures([]), []);

  const isQueued = useCallback(
    (productId: string) => queued.some((item) => item.productId === productId),
    [queued],
  );

  // Hydrate for the signed-in user, then try to drain what is already waiting.
  // The queue lives on disk, so reading it into state is the "subscribe to an
  // external system" case rather than a derived-state mistake.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!userId) {
      setQueueSnapshot({ userId, items: EMPTY_QUEUE });
      setFailures([]);
      setRatingsVersion(0);
      return;
    }
    let cancelled = false;
    (async () => {
      const stored = await readOutbox();
      if (cancelled) return;
      setQueueSnapshot({ userId, items: stored });
      if (stored.length) await flush();
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, flush]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    const onChange = (state: AppStateStatus) => {
      appActiveRef.current = state === 'active';
      if (state === 'active') {
        void flush();
        maybeSchedulePoll();
      } else {
        // Backgrounded: stop rescheduling. A still-running tick (its request
        // already in flight) is left to finish on its own rather than
        // aborted — it will simply not reschedule itself afterwards, since
        // `shouldPoll()` now reads `appActiveRef.current === false`.
        clearPollTimer();
      }
    };
    const subscription = AppState.addEventListener('change', onChange);
    return () => subscription.remove();
  }, [clearPollTimer, flush, maybeSchedulePoll]);

  // Re-evaluate whenever something that `shouldPoll()` reads via state
  // (rather than a ref) changes — the queue draining to empty, a sign-out, or
  // a sign-in. `reportOffline` and the `AppState` listener above cover the
  // ref-only inputs by calling `maybeSchedulePoll()` directly.
  useEffect(() => {
    maybeSchedulePoll();
  }, [queued, userId, maybeSchedulePoll]);

  useEffect(() => {
    // Re-armed on every setup: refs survive StrictMode's mount → cleanup → mount.
    mountedRef.current = true;
    maybeSchedulePoll();
    return () => {
      mountedRef.current = false;
      clearPollTimer();
    };
  }, [clearPollTimer, maybeSchedulePoll]);

  return (
    <OutboxContext.Provider
      value={{
        queued,
        failures,
        isQueued,
        enqueue,
        flush,
        dismissFailures,
        ratingsVersion,
        reportOffline,
      }}
    >
      {children}
    </OutboxContext.Provider>
  );
}
