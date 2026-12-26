import type { RatingEntry } from '@/features/ratings/types';
import { ApiError, NetworkError, api } from '@/lib/api';

import { type ResourceCache, ratingsCache, reconcileRatingsWithOutbox, upsertCachedRating } from './caches';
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
  shareGroupIds?: string[];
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
  /** An account switch interrupted this pass; do not publish its snapshot. */
  aborted: boolean;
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
    a.seedSlug === b.seedSlug &&
    JSON.stringify(a.shareGroupIds) === JSON.stringify(b.shareGroupIds)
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
  shareGroupIds?: string[];
}): Promise<OutboxRating[]> {
  const userId = getActiveCacheUser();
  const queue = await readOutbox();
  if (!userId || getActiveCacheUser() !== userId) throw new Error('The active account changed.');
  const previous = queue.find((item) => item.productId === input.productId);
  const item: OutboxRating = {
    productId: input.productId,
    taste: input.taste,
    comment: input.comment,
    categoryId: input.categoryId,
    seedSlug: input.seedSlug,
    shareGroupIds: input.shareGroupIds ?? previous?.shareGroupIds,
    queuedAt: previous?.queuedAt ?? Date.now(),
    attempts: 0,
    nextAttemptAt: 0,
  };
  const next = [...queue.filter((entry) => entry.productId !== input.productId), item];
  await writeCache(OUTBOX_DOC, next);
  return next;
}

const ratingsRevision = new Map<string, number>();

function invalidateRatingsRequests(userId: string): void {
  ratingsRevision.set(userId, (ratingsRevision.get(userId) ?? 0) + 1);
}

const inFlight = new Map<string, Promise<FlushResult>>();
const abortedFlush: FlushResult = { aborted: true, synced: [], dropped: [], remaining: [] };

/** Concurrent callers for the same user share a pass, never another user's. */
export function flushOutbox(flushUserId = getActiveCacheUser(), onSynced?: (result: FlushResult) => void): Promise<FlushResult> {
  if (!flushUserId || getActiveCacheUser() !== flushUserId) return Promise.resolve(abortedFlush);
  const existing = inFlight.get(flushUserId);
  if (existing) return existing;
  const pass = runFlush(flushUserId, onSynced).finally(() => inFlight.delete(flushUserId));
  inFlight.set(flushUserId, pass);
  return pass;
}

async function runFlush(flushUserId: string, onSynced?: (result: FlushResult) => void): Promise<FlushResult> {
  const queue = await readOutbox();

  const now = Date.now();
  const synced: string[] = [];
  const dropped: OutboxFailure[] = [];
  // Keyed by productId, applied onto a fresh re-read of the queue below —
  // never onto this snapshot directly, so a re-enqueue that lands while this
  // item's own request is still in flight is never discarded.
  const outcomes = new Map<string, FlushOutcome>();

  for (const item of queue) {
    if (getActiveCacheUser() !== flushUserId) return abortedFlush;
    if (item.nextAttemptAt > now) continue;
    try {
      const saved = await api.post<RatingEntry>('/api/ratings', {
        productId: item.productId,
        taste: item.taste,
        comment: item.comment ?? undefined,
        ...(item.categoryId !== undefined && { categoryId: item.categoryId }),
        ...(item.seedSlug !== undefined && { seedSlug: item.seedSlug }),
        ...(item.shareGroupIds !== undefined && { shareGroupIds: item.shareGroupIds }),
      }, { expectedUserId: flushUserId });
      invalidateRatingsRequests(flushUserId);
      synced.push(item.productId);
      outcomes.set(item.productId, { kind: 'synced' });
      // Replace the optimistic local entry with what the server stored, so ids
      // and timestamps stop being made up.
      if (saved?.product?.id) await upsertCachedRating(saved, flushUserId);
    } catch (err) {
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

  // In particular, the last item may have yielded after the last loop guard.
  if (getActiveCacheUser() !== flushUserId) return abortedFlush;
  if (queue.length === 0) return { aborted: false, synced, dropped, remaining: [] };

  const attempted = new Map(queue.map((item) => [item.productId, item]));
  const latest = await readOutbox();
  if (getActiveCacheUser() !== flushUserId) return abortedFlush;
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

  // The overlay changes as completed intents leave the queue.
  if (synced.length || dropped.length) invalidateRatingsRequests(flushUserId);
  await writeCache(OUTBOX_DOC, remaining);
  if (getActiveCacheUser() !== flushUserId) return abortedFlush;

  const result = { aborted: false, synced, dropped, remaining };
  // Successful POSTs already supplied authoritative entries. Publish those
  // before the secondary list request, which might hang after the write worked.
  if (synced.length && !dropped.length) onSynced?.(result);
  if (synced.length || dropped.length) {
    await revalidateRatingsAfterFlush(flushUserId);
    if (getActiveCacheUser() !== flushUserId) return abortedFlush;
  }
  return result;
}

function assertRatingsUser(userId: string | null): asserts userId is string {
  if (!userId || getActiveCacheUser() !== userId) {
    throw new ApiError(401, 'The active account changed', null);
  }
}

/** Fetch, overlay pending edits, and publish only a still-current snapshot. */
export async function fetchAndReconcileRatings(userId: string | null): Promise<RatingEntry[]> {
  assertRatingsUser(userId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const revision = ratingsRevision.get(userId);
    const fresh = await api.get<RatingEntry[]>('/api/users/me/ratings', { expectedUserId: userId });
    assertRatingsUser(userId);
    const merged = (await readRatingsWithOutbox(fresh, userId)) ?? fresh;
    assertRatingsUser(userId);
    if (revision !== ratingsRevision.get(userId)) continue;
    await ratingsCache.write(merged);
    assertRatingsUser(userId);
    if (revision === ratingsRevision.get(userId)) return merged;
  }
  throw new Error('Ratings changed while refreshing. Please try again.');
}

async function revalidateRatingsAfterFlush(
  flushUserId: string,
): Promise<void> {
  try {
    await fetchAndReconcileRatings(flushUserId);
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
    await fetchAndReconcileRatings(userId);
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

/** Ratings as seen by the UI, including queued rows recoverable only from disk. */
export async function readRatingsWithOutbox(
  fresh?: RatingEntry[], expectedUserId?: string,
): Promise<RatingEntry[] | null> {
  const [cached, queued] = await Promise.all([ratingsCache.read(), readOutbox()]);
  if (expectedUserId !== undefined) assertRatingsUser(expectedUserId);
  const base = fresh ?? cached;
  if (!queued.length) return base;
  const merged = await reconcileRatingsWithOutbox(base ?? [], queued, cached);
  return base || merged.length ? merged : null;
}

export const visibleRatingsCache: ResourceCache<RatingEntry[]> = {
  ...ratingsCache,
  read: readRatingsWithOutbox,
};

/** Reset the shared flush guard. Tests only. */
export function __resetOutboxFlushForTests(): void {
  inFlight.clear();
}
