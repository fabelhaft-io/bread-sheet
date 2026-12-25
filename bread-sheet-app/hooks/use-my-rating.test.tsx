import { act, renderHook, waitFor } from '@testing-library/react-native';
import { getInfoAsync } from 'expo-file-system/legacy';

import type { RatingEntry } from '@/features/ratings/types';
import { ratingsCache } from '@/lib/offline/caches';
import { enqueueRating } from '@/lib/offline/outbox';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';

import { useMyRating } from './use-my-rating';

/**
 * "Your rating" on the product screen must stay in step with the rating
 * outbox — both its post-flush revalidation (`lib/offline/outbox.ts`) and a
 * queued-but-not-yet-sent change winning over a concurrent `GET` — without
 * this hook issuing a request of its own.
 */

const mockUseOutbox = jest.fn();
jest.mock('./use-outbox', () => ({ useOutbox: () => mockUseOutbox() }));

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

function rating(productId: string, taste: number): RatingEntry {
  return {
    id: `r-${productId}`,
    score: taste,
    taste,
    comment: null,
    createdAt: '2026-07-29T00:00:00.000Z',
    product: { id: productId, kind: 'PACKAGED', name: `Product ${productId}`, brand: null, image: null },
    category: null,
  };
}

describe('useMyRating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    files.clear();
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockUseOutbox.mockReturnValue({ ratingsVersion: 0 });
  });

  it('reads the cached rating for the product', async () => {
    await ratingsCache.write([rating('111', 8)]);
    const { result } = await renderHook(() => useMyRating('u1', '111'));

    await waitFor(() => expect(result.current.isResolved).toBe(true));
    expect(result.current.rating?.taste).toBe(8);
  });

  it('does not call the network when the list is already cached', async () => {
    await ratingsCache.write([rating('111', 8)]);
    const { result } = await renderHook(() => useMyRating('u1', '111'));

    await waitFor(() => expect(result.current.isResolved).toBe(true));
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('overlays a queued change onto a cold GET response, not the server’s stale value', async () => {
    await enqueueRating({ productId: '111', taste: 8, comment: null });
    mockApiGet.mockResolvedValue([rating('111', 5)]);

    const { result } = await renderHook(() => useMyRating('u1', '111'));

    await waitFor(() => expect(result.current.isResolved).toBe(true));
    expect(mockApiGet).toHaveBeenCalledWith('/api/users/me/ratings', { expectedUserId: 'u1' });
    expect(result.current.rating?.taste).toBe(8);
  });

  it('does not cache a GET response if the account changes during outbox reconciliation', async () => {
    const otherRatings = [rating('222', 9)];
    setActiveCacheUser('u2');
    await ratingsCache.write(otherRatings);
    setActiveCacheUser('u1');
    const before = new Map(files);

    let resolveGet!: (entries: RatingEntry[]) => void;
    mockApiGet.mockImplementationOnce(() => new Promise((resolve) => { resolveGet = resolve; }));
    const { result } = await renderHook(() => useMyRating('u1', '111'));
    await waitFor(() => expect(mockApiGet).toHaveBeenCalledTimes(1));

    // The initial cache miss and GET have started. Pause a disk lookup in
    // readRatingsWithOutbox(fresh) after the GET resolves, before any write.
    let finishLookup!: () => void;
    const getInfo = jest.mocked(getInfoAsync);
    getInfo.mockImplementationOnce((uri) => new Promise((resolve) => {
      finishLookup = () => resolve({ exists: false, isDirectory: false, uri });
    }));
    await act(async () => { resolveGet([rating('111', 5)]); });
    expect(finishLookup).toBeDefined();
    expect(result.current.isResolved).toBe(false);

    // The cache namespace changes before React cleans up the old effect.
    setActiveCacheUser('u2');
    await act(async () => { finishLookup(); });
    expect(result.current.isResolved).toBe(true);
    expect(await ratingsCache.read()).toEqual(otherRatings);
    setActiveCacheUser('u1');
    expect(await ratingsCache.read()).toBeNull();
    expect(files).toEqual(before);
  });

  it('resyncs from the cache — no network call — once the outbox bumps ratingsVersion after a flush', async () => {
    await ratingsCache.write([rating('111', 99)]);
    const { result, rerender } = await renderHook(
      ({ version }: { version: number }) => {
        mockUseOutbox.mockReturnValue({ ratingsVersion: version });
        return useMyRating('u1', '111');
      },
      { initialProps: { version: 0 } },
    );

    await waitFor(() => expect(result.current.rating?.taste).toBe(99));

    // The outbox's own revalidation reverted the rejected rating.
    await ratingsCache.write([]);
    await rerender({ version: 1 });

    await waitFor(() => expect(result.current.rating).toBeNull());
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  // The hook skips treating the version already current at mount as "a
  // change" (it was already reflected by the mount-time fetch) — but a
  // *later* bump, even starting from an already-nonzero baseline, must
  // still resync. A guard that instead ignored every version once it had
  // ever been nonzero would pass the naive "same version twice" check but
  // fail this one.
  it('still resyncs on a later ratingsVersion bump, even starting from an already-nonzero baseline', async () => {
    await ratingsCache.write([rating('111', 7)]);
    const { result, rerender } = await renderHook(
      ({ version }: { version: number }) => {
        mockUseOutbox.mockReturnValue({ ratingsVersion: version });
        return useMyRating('u1', '111');
      },
      { initialProps: { version: 5 } },
    );
    await waitFor(() => expect(result.current.rating?.taste).toBe(7));

    // Something else (the outbox's post-flush revalidation) rewrites the
    // cache and bumps the version again.
    await ratingsCache.write([rating('111', 42)]);
    await rerender({ version: 6 });

    await waitFor(() => expect(result.current.rating?.taste).toBe(42));
  });

  it('applies a locally-submitted rating immediately, without waiting on the cache', async () => {
    const { result } = await renderHook(() => useMyRating('u1', '111'));
    await waitFor(() => expect(result.current.isResolved).toBe(true));

    await act(() => {
      result.current.applyLocalRating(rating('111', 6));
    });

    expect(result.current.rating?.taste).toBe(6);
  });
});
