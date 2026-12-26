import { setNetworkOffline } from '@/lib/network-status';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { ApiError, NetworkError } from '@/lib/api';
import type { ResourceCache } from '@/lib/offline/caches';

import { useCachedResource } from './use-cached-resource';

jest.mock('@/lib/api');

/** Minimal in-memory ResourceCache, with `peek` under the test's control. */
function makeCache<T>(initial: { memory?: T; disk?: T } = {}) {
  let memory: T | null = initial.memory ?? null;
  let disk: T | null = initial.disk ?? null;
  return {
    cache: {
      peek: () => memory,
      read: async () => disk,
      write: async (value: T) => {
        memory = value;
        disk = value;
      },
    } as ResourceCache<T>,
    get written() {
      return disk;
    },
  };
}

describe('useCachedResource', () => {
  it('paints a memory-cached value in the very first render — no loading state', async () => {
    const { cache } = makeCache<string[]>({ memory: ['cached'] });
    const { result } = await renderHook(() =>
      useCachedResource({ key: 'k', cache, fetcher: () => new Promise<string[]>(() => {}) }),
    );

    expect(result.current.data).toEqual(['cached']);
    expect(result.current.isLoading).toBe(false);
  });

  it('falls back to the disk copy when memory is cold', async () => {
    // The disk read is held open: RNTL 14's awaited renderHook flushes
    // settled promises, so an instantly-resolving read would hide the loading state.
    let resolveDisk!: (value: string[]) => void;
    const cache = {
      peek: () => null,
      read: () => new Promise<string[] | null>((resolve) => (resolveDisk = resolve)),
      write: async () => {},
    } as ResourceCache<string[]>;
    const { result } = await renderHook(() =>
      useCachedResource({ key: 'k', cache, fetcher: () => new Promise<string[]>(() => {}) }),
    );

    expect(result.current.isLoading).toBe(true);
    await act(async () => resolveDisk(['from disk']));
    expect(result.current.data).toEqual(['from disk']);
    expect(result.current.isLoading).toBe(false);
  });

  it('swaps in fresh data and writes it back to the cache', async () => {
    const holder = makeCache<string[]>({ memory: ['stale'] });
    const { result } = await renderHook(() =>
      useCachedResource({
        key: 'k',
        cache: holder.cache,
        fetcher: async () => ['fresh'],
      }),
    );

    await waitFor(() => expect(result.current.data).toEqual(['fresh']));
    expect(holder.written).toEqual(['fresh']);
    expect(result.current.isOffline).toBe(false);
  });

  it('keeps the cached value and reports offline when revalidation cannot reach the server', async () => {
    const { cache } = makeCache<string[]>({ memory: ['cached'] });
    const { result } = await renderHook(() =>
      useCachedResource({
        key: 'k',
        cache,
        fetcher: async () => {
          throw new NetworkError();
        },
      }),
    );

    await waitFor(() => expect(result.current.isOffline).toBe(true));
    expect(result.current.data).toEqual(['cached']);
    expect(result.current.isStale).toBe(true);
    // A network failure is never an `error` — callers branch on those to show
    // "not found" and similar server-authored answers.
    expect(result.current.error).toBeNull();
  });

  it('surfaces an HTTP failure as an error, not as offline', async () => {
    const { cache } = makeCache<string[]>();
    const { result } = await renderHook(() =>
      useCachedResource({
        key: 'k',
        cache,
        fetcher: async () => {
          throw new ApiError(404, 'Product not found', {});
        },
      }),
    );

    await waitFor(() => expect(result.current.error).toBeInstanceOf(ApiError));
    expect(result.current.isOffline).toBe(false);
    expect(result.current.isLoading).toBe(false);
  });

  it('clears the offline flag once a later revalidation succeeds', async () => {
    const { cache } = makeCache<string[]>({ memory: ['cached'] });
    let online = false;
    const { result } = await renderHook(() =>
      useCachedResource({
        key: 'k',
        cache,
        fetcher: async () => {
          if (!online) throw new NetworkError();
          return ['fresh'];
        },
      }),
    );

    await waitFor(() => expect(result.current.isOffline).toBe(true));
    online = true;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.isOffline).toBe(false);
    expect(result.current.data).toEqual(['fresh']);
  });

  it('idles without fetching when the key is null (no signed-in user)', async () => {
    const { cache } = makeCache<string[]>({ memory: ['cached'] });
    const fetcher = jest.fn();
    const { result } = await renderHook(() => useCachedResource({ key: null, cache, fetcher }));

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.current.data).toBeNull();
  });

  it('paints from cache without revalidating when revalidate is false', async () => {
    const { cache } = makeCache<string[]>({ disk: ['lookup table'] });
    const fetcher = jest.fn();
    const { result } = await renderHook(() =>
      useCachedResource({ key: 'k', cache, fetcher, revalidate: false }),
    );

    await waitFor(() => expect(result.current.data).toEqual(['lookup table']));
    expect(fetcher).not.toHaveBeenCalled();
  });

  // The rating outbox's own post-flush revalidation writes straight to the
  // cache; a mounted consumer needs a way to notice that without paying for
  // a second request of its own.
  it('reseed() re-reads the cache without calling the fetcher again', async () => {
    const { cache } = makeCache<string[]>({ memory: ['first'] });
    const fetcher = jest.fn(async () => ['first']);
    const { result } = await renderHook(() => useCachedResource({ key: 'k', cache, fetcher }));

    await waitFor(() => expect(result.current.data).toEqual(['first']));
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Something else writes straight to the cache while this hook stays
    // mounted — no fetch of its own, so `data` does not pick it up yet.
    await cache.write(['updated elsewhere']);
    expect(result.current.data).toEqual(['first']);

    await act(() => {
      result.current.reseed();
    });

    expect(result.current.data).toEqual(['updated elsewhere']);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reseed() is a no-op while inactive (no key)', async () => {
    const { cache } = makeCache<string[]>({ memory: ['cached'] });
    const fetcher = jest.fn();
    const { result } = await renderHook(() => useCachedResource({ key: null, cache, fetcher }));

    await act(() => {
      result.current.reseed();
    });

    expect(result.current.data).toBeNull();
  });

  it('is no longer offline once the server answers, even with an error (P9-013)', async () => {
    const { cache } = makeCache<string[]>({ memory: ['cached'] });
    const fetcher = jest.fn().mockRejectedValueOnce(new NetworkError());
    const { result } = await renderHook(() => useCachedResource({ key: 'k', cache, fetcher }));
    await waitFor(() => expect(result.current.isOffline).toBe(true));

    const notFound = new ApiError(404, 'Not found', {});
    fetcher.mockRejectedValueOnce(notFound);
    await act(async () => result.current.refresh());
    expect(result.current.isOffline).toBe(false);
    expect(result.current.error).toBe(notFound);
  });

  it('reseed clears the offline state along with picking up the newer value (P9-013)', async () => {
    const { cache } = makeCache<string[]>({ memory: ['cached'] });
    const fetcher = jest.fn().mockRejectedValue(new NetworkError());
    const { result } = await renderHook(() => useCachedResource({ key: 'k', cache, fetcher }));
    await waitFor(() => expect(result.current.isOffline).toBe(true));

    await cache.write(['newer']);
    await act(async () => result.current.reseed());
    expect(result.current).toMatchObject({ data: ['newer'], isOffline: false, isStale: false, error: null });
  });
});

 it('shares an observed outage with a second screen while its refresh hangs', async () => {
   jest.useFakeTimers();
   try {
     const { cache } = makeCache({ disk: ['cached'] });
     const { result, unmount } = await renderHook(() => useCachedResource({
       key: 'another-screen', cache, fetcher: () => new Promise(() => {}),
     }));
     expect(result.current).toMatchObject({ data: ['cached'], isLoading: false, isOffline: false });
     await act(() => setNetworkOffline(true));
     expect(result.current).toMatchObject({ data: ['cached'], isLoading: false, isOffline: true, isRevalidating: true });
     await unmount();
   } finally {
     setNetworkOffline(false);
     jest.useRealTimers();
   }
 });
