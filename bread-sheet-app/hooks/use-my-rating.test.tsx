import { act, renderHook, waitFor } from '@testing-library/react-native';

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
    expect(result.current.rating?.taste).toBe(8);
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

  it('ignores a ratingsVersion that was already nonzero at mount (no redundant resync)', async () => {
    await ratingsCache.write([rating('111', 7)]);
    mockUseOutbox.mockReturnValue({ ratingsVersion: 5 });
    const { result, rerender } = await renderHook(
      ({ version }: { version: number }) => {
        mockUseOutbox.mockReturnValue({ ratingsVersion: version });
        return useMyRating('u1', '111');
      },
      { initialProps: { version: 5 } },
    );

    await waitFor(() => expect(result.current.rating?.taste).toBe(7));

    // Rerendering with the *same* version must not re-trigger anything.
    await rerender({ version: 5 });
    expect(result.current.rating?.taste).toBe(7);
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
