import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';

import { OutboxProvider, useOutbox } from './use-outbox';

const mockUseSession = jest.fn();
jest.mock('./use-session', () => ({ useSession: () => mockUseSession() }));

jest.mock('@/lib/offline/outbox', () => ({
  BASE_BACKOFF_MS: 30_000,
  backoffFor: jest.fn((attemptsSoFar: number) => 30_000 * 2 ** attemptsSoFar),
  enqueueRating: jest.fn(),
  flushOutbox: jest.fn(),
  peekOutbox: jest.fn(() => []),
  probeConnectivity: jest.fn(),
  readOutbox: jest.fn(async () => []),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const outbox = require('@/lib/offline/outbox');
const mockFlushOutbox = outbox.flushOutbox as jest.Mock;
const mockReadOutbox = outbox.readOutbox as jest.Mock;
const mockProbeConnectivity = outbox.probeConnectivity as jest.Mock;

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
    mockFlushOutbox.mockResolvedValue({ synced: [], dropped: [], remaining: [] });
    mockProbeConnectivity.mockResolvedValue({ ok: true, backoff: false });
  });

  it('does not apply a flush’s result once the signed-in user has changed while it was in flight', async () => {
    mockUseSession.mockReturnValue(session('A'));
    let resolveFlush: (value: { synced: string[]; dropped: never[]; remaining: never[] }) => void = () => {};
    mockFlushOutbox.mockImplementation(
      () => new Promise((resolve) => { resolveFlush = resolve; }),
    );

    const { result, rerender } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });

    let flushPromise!: Promise<void>;
    await act(async () => {
      flushPromise = result.current.flush();
    });

    // The session changes to a different user while that flush is still
    // pending — a sign-out/sign-in, or an anonymous→registered upgrade.
    mockUseSession.mockReturnValue(session('B'));
    await act(async () => {
      rerender({});
    });

    await act(async () => {
      resolveFlush({ synced: ['111'], dropped: [], remaining: [] });
      await flushPromise;
    });

    // The result belonged to A's flush; it must not bump B's ratingsVersion
    // or otherwise touch state now that B is signed in.
    expect(result.current.ratingsVersion).toBe(0);
    expect(result.current.failures).toEqual([]);
  });
});

describe('OutboxProvider — connectivity self-healing (P9-013)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadOutbox.mockResolvedValue([]);
    mockFlushOutbox.mockResolvedValue({ synced: [], dropped: [], remaining: [] });
    mockProbeConnectivity.mockResolvedValue({ ok: true, backoff: false });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('makes no requests at all while nothing is queued and no screen reports offline', async () => {
    mockUseSession.mockReturnValue(session('A'));
    await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    jest.useFakeTimers();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });

    expect(mockFlushOutbox).not.toHaveBeenCalled();
    expect(mockProbeConnectivity).not.toHaveBeenCalled();
  });

  it('probes connectivity on a timer once a screen reports offline, and stops once it clears', async () => {
    mockUseSession.mockReturnValue(session('A'));
    const { result } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    jest.useFakeTimers();

    act(() => {
      result.current.reportOffline('home-ratings', true);
    });

    expect(mockProbeConnectivity).not.toHaveBeenCalled();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockFlushOutbox).toHaveBeenCalledTimes(1);
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(1);
    expect(mockProbeConnectivity).toHaveBeenCalledWith('A');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(2);

    // The screen stops reporting offline — the loop must stop rescheduling,
    // not merely skip one tick, so a long idle period makes no more requests.
    act(() => {
      result.current.reportOffline('home-ratings', false);
    });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(2);
  });

  it('never starts a tick while the previous one is still in flight', async () => {
    mockUseSession.mockReturnValue(session('A'));
    let resolveFlush: (value: { synced: string[]; dropped: never[]; remaining: never[] }) => void =
      () => {};
    mockFlushOutbox.mockImplementation(
      () => new Promise((resolve) => { resolveFlush = resolve; }),
    );

    const { result } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    jest.useFakeTimers();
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
      resolveFlush({ synced: [], dropped: [], remaining: [] });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only now does the loop resume on its own cadence.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockFlushOutbox).toHaveBeenCalledTimes(2);
  });

  it('keeps the base cadence after a plain connectivity failure, but backs off after repeated 429/5xx failures, and resets on recovery', async () => {
    mockUseSession.mockReturnValue(session('A'));
    mockProbeConnectivity
      .mockResolvedValueOnce({ ok: false, backoff: false }) // tick 1: still offline
      .mockResolvedValueOnce({ ok: false, backoff: true }) // tick 2: server struggling (1st time)
      .mockResolvedValueOnce({ ok: false, backoff: true }) // tick 3: server struggling (2nd time — now backs off)
      .mockResolvedValueOnce({ ok: true, backoff: false }); // tick 4: recovered

    const { result } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    jest.useFakeTimers();
    act(() => {
      result.current.reportOffline('home-ratings', true);
    });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(1);

    // A plain failure does not grow the delay — "coming out of a tunnel"
    // must stay visible within one base interval, not a backed-off one.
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
    // only half of that elapsing must not fire a 4th probe yet.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(3);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(4);

    // That 4th probe recovered — the next tick is back on the base cadence,
    // not a further-grown one.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(5);
  });

  it('stops polling while backgrounded and resumes immediately on foreground', async () => {
    mockUseSession.mockReturnValue(session('A'));
    const { result } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    const onAppStateChange = latestAppStateChangeHandler();
    jest.useFakeTimers();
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
    // Foregrounding flushes immediately, same as before this ticket.
    expect(mockFlushOutbox.mock.calls.length).toBeGreaterThan(flushCallsBeforeForeground);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockProbeConnectivity).toHaveBeenCalledTimes(2);
  });

  it('stops polling once the signed-in user disappears, even with a screen still reporting offline', async () => {
    mockUseSession.mockReturnValue(session('A'));
    const { result, rerender } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });
    jest.useFakeTimers();
    act(() => {
      result.current.reportOffline('home-ratings', true);
    });

    mockUseSession.mockReturnValue({ session: null, isAnonymous: false, isLoading: false });
    await act(async () => {
      rerender({});
    });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(mockProbeConnectivity).not.toHaveBeenCalled();
  });
});
