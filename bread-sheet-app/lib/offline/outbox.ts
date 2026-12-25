import type { RatingEntry } from '@/features/ratings/types';
import { ApiError, NetworkError, api } from '@/lib/api';

import { ratingsCache, reconcileRatingsWithOutbox, upsertCachedRating } from './caches';
import { getActiveCacheUser, peekCache, readCache, writeCache } from './store';

/**
 * Persisted write queue for ratings (P8-004).
 *
 * Only ratings are queued, and that is a deliberate limit. A rating is owned by
 * exactly one user and `POST /api/ratings` upserts on `(userId, productId)`, so
 * replaying one is idempotent and last-write-wins is *correct* — the queued
 * value is the user's latest intent, and there is no server state that could
 * disagree. Product submissions, edits and peer votes have no such property:
 * they hinge on state that is invisible offline (the image plausibility gate,
 * the one-pending-edit `409`, the self-vote `403`), so those flows stay
 * online-only and simply report that the user is offline.
 */

export const OUTBOX_DOC = 'outbox';

/** First retry delay; doubles per attempt up to {@link MAX_BACKOFF_MS}. */
export const BASE_BACKOFF_MS = 30_000;
export const MAX_BACKOFF_MS = 30 * 60_000;

export interface OutboxRating {
  productId: string;
  taste: number;
  comment: string | null;
  /**
   * TICKET-P6-003: the rating-screen category selection at the moment this
   * item was queued, in the same shape `POST /api/ratings` accepts —
   * `categoryId` (an existing own category, or explicit `null` to clear),
   * `seedSlug` (a seed the user picked that this device could not
   * materialise while offline; the server's find-or-create on replay is
   * idempotent, so this is safe), or neither (the user never touched
   * category — leave whatever the rating already had unchanged). Both
   * fields are always written together as the *complete* current intent, so
   * collapsing repeated offline edits of the same product (below) already
   * keeps the latest one for free — there is no partial state to merge.
   */
  categoryId?: string | null;
  seedSlug?: string;
  /** Epoch millis the user submitted; preserved across collapses. */
  queuedAt: number;
  attempts: number;
  /** Epoch millis before which a flush skips this item. */
  nextAttemptAt: number;
}

/** An item the server rejected for good — reported once, then forgotten. */
export interface OutboxFailure {
  productId: string;
  message: string;
}

export interface FlushResult {
  /** Product ids accepted by the server during this flush. */
  synced: string[];
  /** Items dropped because retrying could not help. */
  dropped: OutboxFailure[];
  /** The queue as it stands afterwards. */
  remaining: OutboxRating[];
}

/** Delay before retry number `attemptsSoFar + 1`: 30s, 1m, 2m … capped. */
export function backoffFor(attemptsSoFar: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** attemptsSoFar, MAX_BACKOFF_MS);
}

/**
 * A 4xx that is not about authentication or throttling means the request is
 * wrong, not early — replaying it forever would just hide the problem.
 */
function isPermanent(err: unknown): err is ApiError {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 401 || err.status === 408 || err.status === 429) return false;
  return err.status >= 400 && err.status < 500;
}

/** Whether two queued items represent the same user intent. */
function sameIntent(a: OutboxRating, b: OutboxRating): boolean {
  return (
    a.taste === b.taste &&
    a.comment === b.comment &&
    a.categoryId === b.categoryId &&
    a.seedSlug === b.seedSlug
  );
}

type FlushOutcome =
  | { kind: 'synced' }
  | { kind: 'dropped' }
  | { kind: 'retry'; attempts: number; nextAttemptAt: number };

/** Synchronous view of the queue, for first-frame "not yet synced" markers. */
export function peekOutbox(): OutboxRating[] {
  return peekCache<OutboxRating[]>(OUTBOX_DOC) ?? [];
}

export async function readOutbox(): Promise<OutboxRating[]> {
  return (await readCache<OutboxRating[]>(OUTBOX_DOC)) ?? [];
}

export async function clearOutbox(): Promise<void> {
  await writeCache<OutboxRating[]>(OUTBOX_DOC, []);
}

/**
 * Queue a rating, replacing any earlier queued rating for the same product.
 * Collapsing is what makes "the user fiddled with the slider five times while
 * offline" cost one request instead of five, and the last value is the one they
 * meant.
 */
export async function enqueueRating(input: {
  productId: string;
  taste: number;
  comment: string | null;
  categoryId?: string | null;
  seedSlug?: string;
}): Promise<OutboxRating[]> {
  const queue = await readOutbox();
  const previous = queue.find((item) => item.productId === input.productId);
  const item: OutboxRating = {
    productId: input.productId,
    taste: input.taste,
    comment: input.comment,
    categoryId: input.categoryId,
    seedSlug: input.seedSlug,
    queuedAt: previous?.queuedAt ?? Date.now(),
    attempts: 0,
    nextAttemptAt: 0,
  };
  const next = [...queue.filter((entry) => entry.productId !== input.productId), item];
  await writeCache(OUTBOX_DOC, next);
  return next;
}

let inFlight: Promise<FlushResult> | null = null;

/**
 * Send everything that is due. Concurrent callers (foreground event and screen
 * mount often coincide) share one pass rather than racing each other.
 */
export function flushOutbox(): Promise<FlushResult> {
  inFlight ??= runFlush().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runFlush(): Promise<FlushResult> {
  // Captured once: every write this pass makes must be checked against it,
  // and attempting further items must stop the moment it no longer matches
  // — a session change mid-flush must never let one user's rating land in
  // another's cache or outbox.
  const flushUserId = getActiveCacheUser();
  const queue = await readOutbox();
  if (queue.length === 0) return { synced: [], dropped: [], remaining: [] };

  const now = Date.now();
  const synced: string[] = [];
  const dropped: OutboxFailure[] = [];
  // Keyed by productId, applied onto a fresh re-read of the queue below —
  // never onto this snapshot directly, so a re-enqueue that lands while this
  // item's own request is still in flight is never discarded.
  const outcomes = new Map<string, FlushOutcome>();

  for (const item of queue) {
    if (getActiveCacheUser() !== flushUserId) break;
    if (item.nextAttemptAt > now) continue;
    try {
      const saved = await api.post<RatingEntry>('/api/ratings', {
        productId: item.productId,
        taste: item.taste,
        comment: item.comment ?? undefined,
        categoryId: item.categoryId,
        seedSlug: item.seedSlug,
      });
      if (getActiveCacheUser() !== flushUserId) break;
      synced.push(item.productId);
      outcomes.set(item.productId, { kind: 'synced' });
      // Replace the optimistic local entry with what the server stored, so ids
      // and timestamps stop being made up.
      if (saved?.product?.id) await upsertCachedRating(saved);
    } catch (err) {
      if (getActiveCacheUser() !== flushUserId) break;
      if (err instanceof NetworkError) {
        // Still offline — stop early, the rest of the queue would fail too.
        break;
      }
      if (isPermanent(err)) {
        dropped.push({ productId: item.productId, message: err.message });
        outcomes.set(item.productId, { kind: 'dropped' });
        continue;
      }
      outcomes.set(item.productId, {
        kind: 'retry',
        attempts: item.attempts + 1,
        nextAttemptAt: Date.now() + backoffFor(item.attempts),
      });
    }
  }

  if (getActiveCacheUser() !== flushUserId) {
    // The session moved on mid-flush. This pass's bookkeeping belongs to the
    // user it started for; leave their on-disk queue exactly as it was
    // (a synced item simply gets re-sent next time, which the server's
    // upsert makes harmless) rather than writing a mix of the two users'
    // state into either one's namespace.
    return { synced, dropped, remaining: [] };
  }

  const attempted = new Map(queue.map((item) => [item.productId, item]));
  const latest = await readOutbox();
  const remaining = latest.flatMap((current) => {
    const attemptedItem = attempted.get(current.productId);
    const outcome =
      attemptedItem && sameIntent(attemptedItem, current) ? outcomes.get(current.productId) : undefined;
    if (!outcome) return [current];
    if (outcome.kind === 'retry') {
      return [{ ...current, attempts: outcome.attempts, nextAttemptAt: outcome.nextAttemptAt }];
    }
    return [];
  });

  await writeCache(OUTBOX_DOC, remaining);

  // A sync or a drop is the only time server state actually changed, so it's
  // the only time an extra request is worth it. Doing this here — inside the
  // flush — keeps the ratings cache authoritative regardless of which
  // screen, if any, is mounted.
  if (synced.length > 0 || dropped.length > 0) {
    await revalidateRatingsAfterFlush(remaining, flushUserId);
  }

  return { synced, dropped, remaining };
}

/**
 * Re-fetches the ratings list once and reconciles it against whatever is
 * still queued — replacing a synced rating's made-up local id with the
 * server's real one, and reverting a dropped rating to the server's actual
 * state (no longer queued, so nothing re-injects it). Throws on failure; see
 * the two callers below for why each handles that differently.
 */
async function fetchAndReconcileRatings(
  remaining: OutboxRating[],
  flushUserId: string,
): Promise<void> {
  const fresh = await api.get<RatingEntry[]>('/api/users/me/ratings');
  // The active user may have changed while the request was in flight — never
  // let one user's ratings land in another's cache.
  if (getActiveCacheUser() !== flushUserId) return;
  // Disk, not the memory mirror: this can run before any screen has ever
  // read the ratings cache this process (a flush on mount or app foreground,
  // ahead of the screen that would normally warm it), and an empty mirror
  // read as "nothing was cached" would erase a still-queued rating that is
  // in fact sitting on disk.
  const previousCached = await ratingsCache.read();
  const merged = reconcileRatingsWithOutbox(fresh, remaining, previousCached);
  await ratingsCache.write(merged);
}

async function revalidateRatingsAfterFlush(
  remaining: OutboxRating[],
  flushUserId: string | null,
): Promise<void> {
  if (!flushUserId) return;
  try {
    await fetchAndReconcileRatings(remaining, flushUserId);
  } catch {
    // The next natural revalidation (a mount, a foreground, a pull-to-refresh,
    // or the P9-013 connectivity poll below) will retry this; must not throw,
    // or it would take down a flush that already succeeded.
  }
}

/**
 * Whether a probe failure should back off (the server itself is unwell —
 * respect the same 5xx/429 caution the per-item outbox retry already does)
 * or should not (plain `NetworkError`/anything else — this is exactly the
 * "regained a signal" moment the probe exists for, and a 30-minute cap would
 * make that invisible for half an hour after a tunnel ride).
 */
export function isProbeBackoffError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 429 || err.status >= 500);
}

export interface ConnectivityProbeResult {
  ok: boolean;
  /** Set when `ok` is false and the failure means "wait before trying again". */
  backoff: boolean;
}

/**
 * Re-checks connectivity for a screen that is showing "offline" with nothing
 * left to flush — `flushOutbox()` alone no-ops against an empty queue, so
 * this is what lets e.g. the Home tab's ratings list notice connectivity
 * actually returning, instead of waiting for a pull-to-refresh or a
 * background/foreground cycle (P9-013). Reuses the same reconciliation as a
 * post-flush revalidation, just without a flush of its own having happened.
 */
export async function probeConnectivity(userId: string | null): Promise<ConnectivityProbeResult> {
  if (!userId) return { ok: true, backoff: false };
  try {
    const queue = await readOutbox();
    await fetchAndReconcileRatings(queue, userId);
    return { ok: true, backoff: false };
  } catch (err) {
    return { ok: false, backoff: isProbeBackoffError(err) };
  }
}

/**
 * Resets every queued item's `nextAttemptAt` to "due now", leaving `attempts`
 * untouched. Called the moment {@link probeConnectivity} confirms the server
 * is answering again: a rating that grew a backoff from earlier `5xx`/`429`
 * retries must not sit out the rest of a now-stale wait just because
 * reconnection happened to land mid-backoff — the whole point of the P9-013
 * poll is that the app notices connectivity returning within ~30s, and a
 * queued item that stays invisible for the remainder of a 30-minute-capped
 * backoff after that would defeat it just as badly as never polling at all.
 * `attempts` is left alone (it is still true that this item has already
 * failed that many times) so a subsequent genuine failure keeps backing off
 * from where it was, rather than resetting the curve on every successful
 * probe.
 */
export async function clearOutboxBackoff(): Promise<OutboxRating[]> {
  const queue = await readOutbox();
  if (queue.length === 0 || queue.every((item) => item.nextAttemptAt === 0)) return queue;
  const next = queue.map((item) => (item.nextAttemptAt > 0 ? { ...item, nextAttemptAt: 0 } : item));
  await writeCache(OUTBOX_DOC, next);
  return next;
}

/** Reset the shared flush guard. Tests only. */
export function __resetOutboxFlushForTests(): void {
  inFlight = null;
}
