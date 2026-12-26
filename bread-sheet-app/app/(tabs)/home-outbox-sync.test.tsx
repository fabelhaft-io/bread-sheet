import React from 'react';
import { act, render, waitFor } from '@testing-library/react-native';

import { ApiError, NetworkError } from '@/lib/api';
import { ratingsCache } from '@/lib/offline/caches';
import { __resetOutboxFlushForTests, enqueueRating, flushOutbox, peekOutbox } from '@/lib/offline/outbox';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';
import { OutboxProvider } from '@/hooks/use-outbox';
import type { RatingEntry } from '@/features/ratings/types';

import HomeScreen from './index';

/**
 * Unlike `home-screen.test.tsx`, this suite uses the *real* `OutboxProvider`
 * (and the real `lib/offline/outbox` module) rather than mocking `useOutbox`
 * — these are wiring-level regressions, so the wiring has to be real for a
 * test here to mean anything.
 */

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };

jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({}),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('@/hooks/use-recent-products', () => {
  const value = { addRecentProduct: jest.fn(), recentProducts: [] as unknown[] };
  return { useRecentProducts: () => value };
});

jest.mock('@/hooks/use-session', () => ({
  useSession: () => ({
    session: { user: { id: 'u1', is_anonymous: false } },
    isAnonymous: false,
    isLoading: false,
  }),
}));

jest.mock('@/lib/api');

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
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { api } = require('@/lib/api');
const mockApiGet = api.get as jest.Mock;
const mockApiPost = api.post as jest.Mock;

function rating(id: string, name: string, taste: number): RatingEntry {
  return {
    id: `r-${id}`,
    score: taste,
    taste,
    comment: null,
    createdAt: new Date().toISOString(),
    product: { id, kind: 'PACKAGED', name, brand: 'Artisan', image: null },
    category: null,
  };
}

function renderHome() {
  return render(
    <OutboxProvider>
      <HomeScreen />
    </OutboxProvider>,
  );
}

describe('Home tab × offline outbox — ratings list sync (bug fix)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    files.clear();
    __resetOfflineStoreForTests();
    __resetOutboxFlushForTests();
    setActiveCacheUser('u1');
  });

  it('keeps a queued rating visible through the mount race (GET lands before the queued POST), then settles on the synced value', async () => {
    // What the product screen already wrote on submit, before the device
    // went offline.
    await ratingsCache.write([rating('111', 'Sourdough Loaf', 8)]);
    await enqueueRating({ productId: '111', taste: 8, comment: null });

    // The server hasn't received the queued rating yet when Home's own
    // mount-time GET answers — the exact race from the bug report.
    mockApiGet.mockResolvedValue([]);
    let resolvePost: (value: RatingEntry) => void = () => {};
    mockApiPost.mockImplementation(
      () => new Promise<RatingEntry>((resolve) => { resolvePost = resolve; }),
    );

    const { findByText, findByTestId, queryByTestId } = await renderHome();

    // Still there, and still flagged as unsynced — never disappeared.
    await findByText('Sourdough Loaf');
    await findByTestId('rating-pending-sync-111');

    // The queued POST now lands and the server accepts it.
    mockApiGet.mockResolvedValue([rating('111', 'Sourdough Loaf', 8)]);
    await act(async () => {
      resolvePost(rating('111', 'Sourdough Loaf', 8));
    });

    await findByText('Sourdough Loaf');
    await waitFor(() => expect(queryByTestId('rating-pending-sync-111')).toBeNull());
  });

  it('does not replace the synced score with a GET started before the send', async () => {
    const old = rating('111', 'Sourdough Loaf', 5);
    const saved = rating('111', 'Sourdough Loaf', 8);
    await ratingsCache.write([old]);

    let finishGet!: (entries: RatingEntry[]) => void;
    mockApiGet.mockImplementationOnce(() => new Promise(resolve => { finishGet = resolve; }))
      .mockResolvedValue([saved]);
    const { findByText, queryByText } = await renderHome();
    await waitFor(() => expect(finishGet).toBeDefined());

    mockApiPost.mockResolvedValue(saved);
    await act(async () => { await enqueueRating({ productId: '111', taste: 8, comment: null }); });
    await act(async () => { await flushOutbox(); });
    expect(peekOutbox()).toEqual([]);
    expect(ratingsCache.peek()).toEqual([saved]);

    await act(async () => { finishGet([old]); });
    expect(mockApiGet).toHaveBeenCalledTimes(3);
    await findByText('8.0');
    expect(queryByText('5.0')).toBeNull();
    expect(await ratingsCache.read()).toEqual([saved]);
  });

  it('shows a queued rating until it is permanently dropped, then reverts it with a failure notice', async () => {
    await ratingsCache.write([rating('111', 'Sourdough Loaf', 99)]);
    await enqueueRating({ productId: '111', taste: 99, comment: null });

    // The server has never actually had this rating, at any point.
    mockApiGet.mockResolvedValue([]);
    let rejectPost: (err: unknown) => void = () => {};
    mockApiPost.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectPost = reject; }),
    );

    const { findByText, findByTestId, queryByText } = await renderHome();

    // Still queued at this instant — the merge keeps it visible even though
    // the (stale-by-definition) GET came back with nothing.
    await findByText('Sourdough Loaf');

    // The server permanently refuses it...
    await act(async () => {
      rejectPost(new ApiError(400, 'taste must be between 0 and 10', {}));
    });

    // ...which must both revert the list and flag the failure — it must not
    // keep looking saved.
    await findByTestId('outbox-failures');
    await waitFor(() => expect(queryByText('Sourdough Loaf')).toBeNull());
  });

  it('keeps a queued change to an already-synced rating winning over a stale GET, including after a 503 on the flush', async () => {
    // The server already has this rating; the user changes it to 8 while offline.
    await ratingsCache.write([rating('111', 'Sourdough Loaf', 5)]);
    await enqueueRating({ productId: '111', taste: 8, comment: null });

    // Home's own mount-time GET answers with the server's old value before
    // the queued change has landed.
    mockApiGet.mockResolvedValue([rating('111', 'Sourdough Loaf', 5)]);
    let rejectPost: (err: unknown) => void = () => {};
    mockApiPost.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectPost = reject; }),
    );

    const { findByText, findByTestId } = await renderHome();

    // 8, not 5 — and still flagged unsynced.
    await findByText('8.0');
    await findByTestId('rating-pending-sync-111');

    // The flush's POST comes back 503 — a transient failure, not a drop.
    await act(async () => {
      rejectPost(new ApiError(503, 'Service unavailable', {}));
    });

    // Still 8: a 503 must not let the server's stale answer win.
    await findByText('8.0');
    await findByTestId('rating-pending-sync-111');
  });

  it('makes exactly one request when the outbox queue is empty', async () => {
    mockApiGet.mockResolvedValue([]);

    await renderHome();
    await waitFor(() => expect(mockApiGet).toHaveBeenCalledTimes(1));
    await act(async () => {}); // let anything else queued settle

    expect(mockApiGet).toHaveBeenCalledTimes(1);
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  // Both cases have nothing queued: the user only browsed while offline.
  describe('reconnecting with an empty outbox (P9-013)', () => {
    afterEach(() => jest.useRealTimers());

    const reconnect = async (tree: React.ReactElement) => {
      jest.useFakeTimers();
      await ratingsCache.write([rating('111', 'Sourdough Loaf', 8)]);
      mockApiGet.mockRejectedValue(new NetworkError());
      const view = await render(tree);
      await act(async () => jest.advanceTimersByTimeAsync(100));
      expect(view.queryByTestId('offline-indicator')).not.toBeNull();

      mockApiGet.mockResolvedValue([rating('111', 'Sourdough Loaf', 8)]);
      await act(async () => jest.advanceTimersByTimeAsync(35_000));
      return view;
    };

    it('clears the offline banner by itself, then stops asking the server', async () => {
      const { queryByTestId } = await reconnect(
        <OutboxProvider>
          <HomeScreen />
        </OutboxProvider>,
      );
      expect(queryByTestId('offline-indicator')).toBeNull();

      const calls = mockApiGet.mock.calls.length;
      await act(async () => jest.advanceTimersByTimeAsync(5 * 60_000));
      expect(mockApiGet).toHaveBeenCalledTimes(calls);
    });

    it('still does so under StrictMode, which mounts every effect twice', async () => {
      const { queryByTestId } = await reconnect(
        <React.StrictMode>
          <OutboxProvider>
            <HomeScreen />
          </OutboxProvider>
        </React.StrictMode>,
      );
      expect(queryByTestId('offline-indicator')).toBeNull();
    });
  });
});
