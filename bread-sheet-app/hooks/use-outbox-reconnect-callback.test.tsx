import { act, renderHook } from '@testing-library/react-native';

/**
 * Split out from `use-outbox.test.tsx` deliberately (P9-013 follow-up), same
 * reason as `use-outbox-signout-polling.test.tsx`: a second `renderHook`
 * against the real `OutboxProvider` in a file that already has one is
 * unreliable under fake timers in this environment (see that file's doc
 * comment). One render, one test.
 *
 * Covers `reportOffline`'s optional third argument — a callback invoked once
 * a probe actually confirms connectivity is back, which is how a screen
 * whose own resource is not the ratings list (the product screen's product,
 * the gtin resolver's lookup) ever hears that it is worth refreshing.
 */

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
const mockFlushOutbox = outbox.flushOutbox as jest.Mock;
const mockReadOutbox = outbox.readOutbox as jest.Mock;
const mockProbeConnectivity = outbox.probeConnectivity as jest.Mock;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { OutboxProvider, useOutbox } = require('./use-outbox');

function session(userId: string) {
  return { session: { user: { id: userId, is_anonymous: false } }, isAnonymous: false, isLoading: false };
}

describe('OutboxProvider — per-screen reconnect callback (P9-013 follow-up)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('calls a registered onReconnect only once a probe confirms connectivity, never on a failed or backed-off one, and never again once unregistered', async () => {
    jest.useFakeTimers();
    mockReadOutbox.mockResolvedValue([]);
    mockFlushOutbox.mockResolvedValue({ aborted: false, synced: [], dropped: [], remaining: [] });
    mockProbeConnectivity.mockResolvedValue({ ok: false, backoff: false });
    mockUseSession.mockReturnValue(session('A'));

    const { result } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });

    const onReconnectProduct = jest.fn();
    const onReconnectResolver = jest.fn();

    // Two independent screens reporting offline at once — each must only
    // ever hear about its own reconnection, and only once per confirmed tick.
    act(() => {
      result.current.reportOffline('product-p1', true, onReconnectProduct);
      result.current.reportOffline('gtin-resolver', true, onReconnectResolver);
    });

    // Tick 1: still offline — neither callback fires.
    mockProbeConnectivity.mockResolvedValueOnce({ ok: false, backoff: false });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(onReconnectProduct).not.toHaveBeenCalled();
    expect(onReconnectResolver).not.toHaveBeenCalled();

    // Tick 2: the server itself is struggling (429/5xx) — still not a
    // confirmed reconnection, so still no callback.
    mockProbeConnectivity.mockResolvedValueOnce({ ok: false, backoff: true });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(onReconnectProduct).not.toHaveBeenCalled();
    expect(onReconnectResolver).not.toHaveBeenCalled();

    // Tick 3: confirmed reconnection — both currently-registered callbacks
    // fire, exactly once each.
    mockProbeConnectivity.mockResolvedValueOnce({ ok: true, backoff: false });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(onReconnectProduct).toHaveBeenCalledTimes(1);
    expect(onReconnectResolver).toHaveBeenCalledTimes(1);

    // The product screen clears its own offline state (its refresh — driven
    // by the callback above — succeeded); the resolver's did not and keeps
    // reporting offline.
    act(() => {
      result.current.reportOffline('product-p1', false);
    });

    mockProbeConnectivity.mockResolvedValueOnce({ ok: true, backoff: false });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    // Unregistered — never called again, even though this tick recovered too.
    expect(onReconnectProduct).toHaveBeenCalledTimes(1);
    // Still registered — gets this reconnection as well.
    expect(onReconnectResolver).toHaveBeenCalledTimes(2);
  });
});

jest.mock('@/lib/offline/group-products', () => ({ refreshGroupProducts: jest.fn() }));
