import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';
import type { OutboxRating } from '@/lib/offline/outbox';

import { OutboxProvider, useOutbox } from './use-outbox';

const mockUseSession = jest.fn();
jest.mock('./use-session', () => ({ useSession: () => mockUseSession() }));

jest.mock('@/lib/offline/outbox', () => ({
  BASE_BACKOFF_MS: 30_000,
  backoffFor: jest.fn((attemptsSoFar: number) => 30_000 * 2 ** attemptsSoFar),
  clearOutboxBackoff: jest.fn(async () => []),
  enqueueRating: jest.fn(),
  flushOutbox: jest.fn(),
  peekOutbox: jest.fn(() => []),
  probeConnectivity: jest.fn(),
  readOutbox: jest.fn(async () => []),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const outbox = require('@/lib/offline/outbox');
const mockEnqueueRating = outbox.enqueueRating as jest.Mock;
const mockFlushOutbox = outbox.flushOutbox as jest.Mock;
const mockReadOutbox = outbox.readOutbox as jest.Mock;
const mockProbeConnectivity = outbox.probeConnectivity as jest.Mock;
const mockClearOutboxBackoff = outbox.clearOutboxBackoff as jest.Mock;

function session(userId: string) {
  return { session: { user: { id: userId, is_anonymous: false } }, isAnonymous: false, isLoading: false };
}

/** The handler `OutboxProvider` most recently registered for `'change'`. */
function latestAppStateChangeHandler(): (state: string) => void {
  const mock = AppState.addEventListener as jest.Mock;
  const call = [...mock.mock.calls].reverse().find(([type]) => type === 'change');
  if (!call) throw new Error('AppState.addEventListener was never called with "change"');
  return call[1];
}

describe('OutboxProvider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadOutbox.mockResolvedValue([]);
    mockFlushOutbox.mockResolvedValue({ aborted: false, synced: [], dropped: [], remaining: [] });
    mockProbeConnectivity.mockResolvedValue({ ok: true, backoff: false });
  });

  it('keeps hydrated badges when the flush reports an abandoned pass', async () => {
    mockUseSession.mockReturnValue(session('A'));
    mockReadOutbox.mockResolvedValue([{ productId: 'a' }]);
    mockFlushOutbox.mockResolvedValue({ aborted: true, synced: [], dropped: [], remaining: [] });

    const { result } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });

    expect(mockFlushOutbox).toHaveBeenCalledWith('A', expect.any(Function));
    expect(result.current.isQueued('a')).toBe(true);
  });

  it('hides A’s badges while B hydrates and preserves B’s badges when A finishes', async () => {
    mockUseSession.mockReturnValue(session('A'));
    mockReadOutbox.mockResolvedValueOnce([{ productId: 'a' }]);
    let resolveB!: (items: Pick<OutboxRating, 'productId'>[]) => void;
    mockReadOutbox.mockImplementationOnce(() => new Promise((resolve) => { resolveB = resolve; }));
    let resolveA!: () => void;
    mockFlushOutbox.mockImplementationOnce(() => new Promise((resolve) => {
      resolveA = () => resolve({ aborted: false, synced: ['a'], dropped: [], remaining: [] });
    })).mockResolvedValueOnce({ aborted: false, synced: [], dropped: [], remaining: [{ productId: 'b' }] });
    const { result, rerender } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    expect(result.current.isQueued('a')).toBe(true);

    mockUseSession.mockReturnValue(session('B'));
    await rerender({});
    expect(result.current.isQueued('a')).toBe(false);
    await act(async () => { resolveB([{ productId: 'b' }]); });
    expect(result.current.isQueued('b')).toBe(true);
    await act(async () => { resolveA(); });
    expect(result.current.isQueued('b')).toBe(true);
    expect(result.current.ratingsVersion).toBe(0);
  });

  it('keeps B’s hydrated badges when A’s enqueue finishes after the switch', async () => {
    const input = { productId: 'a', taste: 8, comment: null };
    const a = { ...input, queuedAt: 1, attempts: 0, nextAttemptAt: 0 };
    const b = { ...a, productId: 'b' };
    const queues: Record<string, OutboxRating[]> = { A: [], B: [b] };
    let activeUser = 'A';
    mockUseSession.mockImplementation(() => session(activeUser));
    mockReadOutbox.mockImplementation(async () => queues[activeUser]);
    mockFlushOutbox.mockResolvedValueOnce({ aborted: false, synced: [], dropped: [], remaining: queues.B });
    let finishEnqueue!: () => void;
    mockEnqueueRating.mockImplementationOnce(() => {
      const owner = activeUser;
      queues[owner] = [a];
      return new Promise((resolve) => { finishEnqueue = () => resolve(queues[owner]); });
    });

    const { result, rerender } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    const pending = result.current.enqueue(input);
    expect(mockEnqueueRating).toHaveBeenCalledWith(input);

    activeUser = 'B';
    await rerender({});
    expect(result.current.isQueued('b')).toBe(true);
    await act(async () => {
      finishEnqueue();
      await pending;
    });

    expect(result.current.isQueued('a')).toBe(false);
    expect(result.current.isQueued('b')).toBe(true);
  });
});

describe('OutboxProvider — connectivity self-healing (P9-013)', () => {
  // A single test, a single render. `renderHook({ wrapper })` combined with
  // `jest.useFakeTimers()` was observed, empirically, to leave a *second*
  // render in the same file's `result` ref stuck at its initial `null`
  // forever (reproduced with a trivial wrapper and no mocks at all — not
  // specific to this hook) once more than one such render had happened in
  // the process. Exercising every scenario as sequential phases against one
  // render sidesteps it entirely, and is also a more faithful model of the
  // real bug: the app mounts `OutboxProvider` exactly once per session and
  // lives through all of these transitions without ever remounting.
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadOutbox.mockResolvedValue([]);
    mockFlushOutbox.mockResolvedValue({ aborted: false, synced: [], dropped: [], remaining: [] });
    mockProbeConnectivity.mockResolvedValue({ ok: true, backoff: false });
    mockClearOutboxBackoff.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('polls connectivity and flushes while the app stays open, honouring the back-off rules, and stops when it should (P9-013)', async () => {
    jest.useFakeTimers();
    mockUseSession.mockReturnValue(session('A'));
    const { result } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    const onAppStateChange = latestAppStateChangeHandler();

    // Phase 1 — nothing queued, nothing reporting offline: zero requests,
    // however long the app sits there. This is what keeps a fully-synced,
    // fully-online app from polling at all.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(mockFlushOutbox).not.toHaveBeenCalled();
    expect(mockProbeConnectivity).not.toHaveBeenCalled();

    // Phase 2 — a screen reports offline: probes on the base cadence, and
    // stops rescheduling (not just skips one tick) once it clears.
    act(() => {
      result.current.reportOffline('home-ratings', true);
    });
    expect(mockProbeConnectivity).not.toHaveBeenCalled();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    // Two flush calls: the tick's own, plus the P9-013 extra-check recovery
    // flush that follows a confirmed-online probe (the default mock result).
    expect(mockFlushOutbox).toHaveBeenCalledTimes(2);
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(1);
    expect(mockProbeConnectivity).toHaveBeenCalledWith('A');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.reportOffline('home-ratings', false);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(2); // unchanged — stopped

    act(() => {
      result.current.reportOffline('home-ratings', true);
    });

    // Phase 3 — a plain connectivity failure keeps the base cadence (coming
    // out of a tunnel must stay visible within ~30s, not a backed-off
    // half-hour), but repeated 429/5xx failures grow the delay, and a
    // recovery resets it.
    mockFlushOutbox.mockClear();
    mockProbeConnectivity.mockClear();
    mockClearOutboxBackoff.mockClear();
    mockProbeConnectivity
      .mockResolvedValueOnce({ ok: false, backoff: false }) // tick 1: still offline
      .mockResolvedValueOnce({ ok: false, backoff: true }) // tick 2: server struggling (1st)
      .mockResolvedValueOnce({ ok: false, backoff: true }) // tick 3: server struggling (2nd — now backs off)
      .mockResolvedValueOnce({ ok: true, backoff: false }); // tick 4: recovered

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(1);
    // Tick 1 (still offline, a plain failure): no recovery flush, and
    // nothing to unstick since connectivity was never confirmed.
    expect(mockClearOutboxBackoff).not.toHaveBeenCalled();
    expect(mockFlushOutbox).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(2);

    // First 429/5xx: backoffFor(0) === BASE_BACKOFF_MS, so this tick still
    // fires on the base cadence too.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(3);

    // Second consecutive 429/5xx grows the delay to backoffFor(1) = 60s —
    // only half elapsing must not fire a 4th probe yet.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(3);

    const flushCallsBeforeRecoveryTick = mockFlushOutbox.mock.calls.length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(4);
    // Tick 4 recovered (P9-013 extra check): a queued rating backed off by
    // the prior 5xx/429s must not wait out the rest of that stale delay —
    // the confirmed-online tick unsticks it (`clearOutboxBackoff`) and
    // flushes a second time in the same tick, rather than only the one flush
    // every other tick gets.
    expect(mockClearOutboxBackoff).toHaveBeenCalledTimes(1);
    expect(mockFlushOutbox.mock.calls.length).toBe(flushCallsBeforeRecoveryTick + 2);

    // That 4th probe recovered — the next tick is back on the base cadence,
    // not a further-grown one.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(5);

    mockProbeConnectivity.mockResolvedValue({ ok: true, backoff: false });
    act(() => {
      result.current.reportOffline('home-ratings', false);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });

    // Phase 4 — backgrounding stops polling outright; foregrounding flushes
    // immediately (unchanged pre-ticket behaviour) and resumes the loop.
    mockFlushOutbox.mockClear();
    mockProbeConnectivity.mockClear();
    act(() => {
      result.current.reportOffline('home-ratings', true);
    });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(1);

    act(() => {
      onAppStateChange('background');
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(1);

    const flushCallsBeforeForeground = mockFlushOutbox.mock.calls.length;
    await act(async () => {
      onAppStateChange('active');
      await Promise.resolve();
    });
    expect(mockFlushOutbox.mock.calls.length).toBeGreaterThan(flushCallsBeforeForeground);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.reportOffline('home-ratings', false);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });

    // Phase 5 — overlap guard, last: a slow flush delays the next tick until
    // it resolves, however long real time moves on in the meantime. The
    // probe is deliberately kept non-recovering here (plain still-offline),
    // so this phase isolates the overlap guard from the P9-013 recovery-flush
    // behaviour exercised above — a confirmed-online probe triggering its own
    // extra `flush()` against this same never-auto-resolving mock would hang
    // the poll loop, which is not what this phase is testing.
    mockFlushOutbox.mockClear();
    mockProbeConnectivity.mockClear();
    mockProbeConnectivity.mockResolvedValue({ ok: false, backoff: false });
    let resolveFlush: (value: { aborted: boolean; synced: string[]; dropped: never[]; remaining: never[] }) => void =
      () => {};
    mockFlushOutbox.mockImplementation(
      () => new Promise((resolve) => { resolveFlush = resolve; }),
    );
    act(() => {
      result.current.reportOffline('home-ratings', true);
    });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockFlushOutbox).toHaveBeenCalledTimes(1);

    // The tick's own flush is still pending — advancing well past another
    // interval must not start a second tick (and must not probe either,
    // since the probe only runs after the flush resolves).
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(mockFlushOutbox).toHaveBeenCalledTimes(1);
    expect(mockProbeConnectivity).not.toHaveBeenCalled();

    await act(async () => {
      resolveFlush({ aborted: false, synced: [], dropped: [], remaining: [] });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only now does the loop resume on its own cadence.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockFlushOutbox).toHaveBeenCalledTimes(2);
  });
});

jest.mock('@/lib/offline/group-products', () => ({ refreshGroupProducts: jest.fn() }));
