import type { RatingEntry } from '@/features/ratings/types';
import { ApiError, NetworkError, api } from '@/lib/api';

import { PRODUCTS_DOC, RATINGS_DOC, ratingsCache, reconcileRatingsWithOutbox } from './caches';
import {
  BASE_BACKOFF_MS,
  OUTBOX_DOC,
  __resetOutboxFlushForTests,
  clearOutboxBackoff,
  enqueueRating,
  flushOutbox,
  isProbeBackoffError,
  peekOutbox,
  probeConnectivity,
  readOutbox,
} from './outbox';
import * as store from './store';
const { __resetOfflineStoreForTests, getActiveCacheUser, setActiveCacheUser } = store;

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

const mockPost = api.post as jest.Mock;
const mockGet = api.get as jest.Mock;

/** Waits for a condition driven by a microtask queue outside this test's control. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  if (!condition()) throw new Error('condition never became true');
}

function savedRating(
  productId: string,
  taste: number,
  kind: 'PACKAGED' | 'CUSTOM' = 'PACKAGED',
  category: RatingEntry['category'] = null,
): RatingEntry {
  return {
    id: `r-${productId}`,
    score: taste,
    taste,
    comment: null,
    createdAt: '2026-07-29T00:00:00.000Z',
    product: { id: productId, kind, name: kind === 'CUSTOM' ? 'Negroni' : 'Bread', brand: null, image: null },
    category,
  };
}

describe('rating outbox', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    files.clear();
    __resetOfflineStoreForTests();
    __resetOutboxFlushForTests();
    setActiveCacheUser('u1');
    // Default: the post-flush revalidation GET (see `revalidateRatingsAfterFlush`
    // in outbox.ts) mirrors whatever is already cached, i.e. "nothing changed
    // server-side beyond what this flush itself just did" — the realistic
    // default for tests that aren't specifically exercising that race.
    mockGet.mockImplementation(async () => (await ratingsCache.read()) ?? []);
  });

  it('queues a rating and exposes it synchronously', async () => {
    await enqueueRating({ productId: '111', taste: 7, comment: 'nice' });
    expect(peekOutbox()).toHaveLength(1);
    expect(peekOutbox()[0]).toMatchObject({ productId: '111', taste: 7, comment: 'nice' });
  });

  it('collapses repeated offline edits of the same product to the latest value', async () => {
    await enqueueRating({ productId: '111', taste: 3, comment: null });
    await enqueueRating({ productId: '111', taste: 6, comment: null });
    await enqueueRating({ productId: '111', taste: 9, comment: 'final' });

    const queue = await readOutbox();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ taste: 9, comment: 'final' });
  });

  // TICKET-P6-003: categorising offline carries through the whole queue,
  // whether the user picked an existing own category (`categoryId`) or a
  // seed this device could not materialise while offline (`seedSlug`).
  it('carries categoryId through the queue', async () => {
    await enqueueRating({ productId: '111', taste: 7, comment: null, categoryId: 'cat-1' });
    expect(peekOutbox()[0]).toMatchObject({ productId: '111', categoryId: 'cat-1' });
  });

  it('carries seedSlug through the queue', async () => {
    await enqueueRating({ productId: '111', taste: 7, comment: null, seedSlug: 'wine' });
    expect(peekOutbox()[0]).toMatchObject({ productId: '111', seedSlug: 'wine' });
  });

  it('carries an explicit categoryId: null (clearing) through the queue', async () => {
    await enqueueRating({ productId: '111', taste: 7, comment: null, categoryId: null });
    expect(peekOutbox()[0].categoryId).toBeNull();
  });

  // Each enqueue call carries the *complete* current intent (not a partial
  // patch), so the collapse-to-latest behaviour above already keeps category
  // changes correct with no extra merge logic.
  it('collapsing repeated offline edits keeps the latest category intent, not the first', async () => {
    await enqueueRating({ productId: '111', taste: 3, comment: null, categoryId: 'cat-1' });
    await enqueueRating({ productId: '111', taste: 6, comment: null, seedSlug: 'wine' });
    await enqueueRating({ productId: '111', taste: 9, comment: null, categoryId: null });

    const queue = await readOutbox();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ taste: 9, categoryId: null });
    expect(queue[0].seedSlug).toBeUndefined();
  });

  it.each([[['household']], [[]]])('retains an explicit sharing choice when a queued edit omits it', async (groupIds) => {
    await enqueueRating({ productId: '111', taste: 4, comment: null, shareGroupIds: groupIds });
    await enqueueRating({ productId: '111', taste: 8, comment: 'edited' });
    mockPost.mockResolvedValue(savedRating('111', 8));
    await flushOutbox();
    expect(mockPost).toHaveBeenCalledWith('/api/ratings', expect.objectContaining({
      taste: 8, comment: 'edited', shareGroupIds: groupIds,
    }), { expectedUserId: 'u1' });
    expect(await readOutbox()).toEqual([]);
  });

  it('includes categoryId/seedSlug on the POST when flushed', async () => {
    mockPost.mockImplementation((_path: string, body: { productId: string; taste: number }) =>
      Promise.resolve(savedRating(body.productId, body.taste)),
    );
    await enqueueRating({ productId: '111', taste: 7, comment: null, seedSlug: 'wine' });

    await flushOutbox();

    expect(mockPost).toHaveBeenCalledWith('/api/ratings', {
      productId: '111',
      taste: 7,
      comment: undefined,
      categoryId: undefined,
      seedSlug: 'wine',
    }, { expectedUserId: 'u1' });
  });

  it('keeps the original queue time when an item is replaced', async () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    await enqueueRating({ productId: '111', taste: 3, comment: null });
    nowSpy.mockReturnValue(5_000);
    await enqueueRating({ productId: '111', taste: 8, comment: null });
    nowSpy.mockRestore();

    expect((await readOutbox())[0].queuedAt).toBe(1_000);
  });

  it('posts every due item and empties the queue on success', async () => {
    mockPost.mockImplementation((_path: string, body: { productId: string; taste: number }) =>
      Promise.resolve(savedRating(body.productId, body.taste)),
    );
    await enqueueRating({ productId: '111', taste: 7, comment: null });
    await enqueueRating({ productId: '222', taste: 4, comment: null });

    const result = await flushOutbox();

    expect(result.synced).toEqual(['111', '222']);
    expect(result.remaining).toHaveLength(0);
    expect(mockPost).toHaveBeenCalledWith('/api/ratings', {
      productId: '111',
      taste: 7,
      comment: undefined,
    }, { expectedUserId: 'u1' });
  });

  it('writes the server’s version of a synced rating into the ratings cache', async () => {
    mockPost.mockResolvedValue(savedRating('111', 7));
    await enqueueRating({ productId: '111', taste: 7, comment: null });

    await flushOutbox();

    expect((await ratingsCache.read())?.[0]).toMatchObject({ id: 'r-111', taste: 7 });
  });

  it('keeps the item queued and backs off on a transient failure', async () => {
    mockPost.mockRejectedValue(new ApiError(503, 'Service unavailable', {}));
    jest.spyOn(Date, 'now').mockReturnValue(1_000);
    await enqueueRating({ productId: '111', taste: 7, comment: null });

    const result = await flushOutbox();

    expect(result.dropped).toHaveLength(0);
    expect(result.remaining).toHaveLength(1);
    expect(result.remaining[0].attempts).toBe(1);
    expect(result.remaining[0].nextAttemptAt).toBe(1_000 + BASE_BACKOFF_MS);
    (Date.now as jest.Mock).mockRestore();
  });

  it('skips an item whose back-off has not elapsed', async () => {
    mockPost.mockRejectedValue(new ApiError(500, 'boom', {}));
    await enqueueRating({ productId: '111', taste: 7, comment: null });
    await flushOutbox();
    __resetOutboxFlushForTests();
    mockPost.mockClear();

    const result = await flushOutbox();

    expect(mockPost).not.toHaveBeenCalled();
    expect(result.remaining).toHaveLength(1);
  });

  it('drops an item on a permanent 4xx and reports it', async () => {
    mockPost.mockRejectedValue(new ApiError(400, 'taste must be between 0 and 10', {}));
    await enqueueRating({ productId: '111', taste: 7, comment: null });

    const result = await flushOutbox();

    expect(result.dropped).toEqual([
      { productId: '111', message: 'taste must be between 0 and 10' },
    ]);
    expect(result.remaining).toHaveLength(0);
  });

  // Neither status says the *request* is wrong: 401 clears once the token
  // refreshes, 429 once the window rolls over. Dropping would lose a rating.
  it.each([401, 429])('retries rather than drops on %i', async (status) => {
    mockPost.mockRejectedValue(new ApiError(status, 'nope', {}));
    await enqueueRating({ productId: '111', taste: 7, comment: null });

    const result = await flushOutbox();

    expect(result.dropped).toHaveLength(0);
    expect(result.remaining).toHaveLength(1);
  });

  it('stops at the first network failure and keeps the rest of the queue intact', async () => {
    mockPost.mockRejectedValue(new NetworkError());
    await enqueueRating({ productId: '111', taste: 7, comment: null });
    await enqueueRating({ productId: '222', taste: 4, comment: null });

    const result = await flushOutbox();

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(result.synced).toHaveLength(0);
    expect(result.remaining.map((item) => item.productId)).toEqual(['111', '222']);
  });

  // TICKET-P6-007: the outbox is keyed by productId alone and knows nothing
  // about `kind` — a CUSTOM product's rating must queue and sync exactly
  // like a PACKAGED one's.
  it('queues and syncs a rating for a CUSTOM product the same as a PACKAGED one', async () => {
    mockPost.mockImplementation((_path: string, body: { productId: string; taste: number }) =>
      Promise.resolve(savedRating(body.productId, body.taste, 'CUSTOM')),
    );
    await enqueueRating({ productId: 'custom-1', taste: 9, comment: 'great cocktail' });
    expect(peekOutbox()).toMatchObject([{ productId: 'custom-1', taste: 9 }]);

    const result = await flushOutbox();

    expect(result.synced).toEqual(['custom-1']);
    expect(result.remaining).toHaveLength(0);
    expect((await ratingsCache.read())?.[0]).toMatchObject({
      id: 'r-custom-1',
      product: { id: 'custom-1', kind: 'CUSTOM' },
    });
  });

  it('survives a restart — the queue is read back from disk', async () => {
    await enqueueRating({ productId: '111', taste: 7, comment: 'kept' });
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');

    expect(await readOutbox()).toMatchObject([{ productId: '111', taste: 7, comment: 'kept' }]);
  });

  // A queued *change* to a rating the server already has: as long as it's
  // still queued, it must win over whatever a concurrent GET reports, in
  // every ordering.
  describe('queued changes to an already-synced rating', () => {
    it('keeps the queued change visible after a 503 on the flush, not the stale GET value', async () => {
      await ratingsCache.write([savedRating('111', 5)]); // the server's existing rating
      mockPost.mockRejectedValue(new ApiError(503, 'Service unavailable', {}));
      await enqueueRating({ productId: '111', taste: 8, comment: null });

      const result = await flushOutbox();

      expect(result.remaining).toHaveLength(1);
      // A concurrent GET answering with the server's still-old value must
      // not win over what's still queued.
      const merged = await reconcileRatingsWithOutbox([savedRating('111', 5)], peekOutbox(), ratingsCache.peek());
      expect(merged[0].taste).toBe(8);
    });

    it('wins regardless of whether the GET or the POST lands first', async () => {
      await ratingsCache.write([savedRating('111', 5)]);
      await enqueueRating({ productId: '111', taste: 8, comment: null });

      // GET before the POST has even been sent.
      const beforePost = await reconcileRatingsWithOutbox([savedRating('111', 5)], peekOutbox(), ratingsCache.peek());
      expect(beforePost[0].taste).toBe(8);

      mockPost.mockResolvedValue(savedRating('111', 8));
      await flushOutbox();

      // POST before the next GET — the server itself now agrees, and
      // nothing is queued any more.
      const afterPost = await reconcileRatingsWithOutbox([savedRating('111', 8)], peekOutbox(), ratingsCache.peek());
      expect(afterPost[0].taste).toBe(8);
    });

    it('keeps a newer edit made while its predecessor’s request is still in flight', async () => {
      let resolvePost!: (value: RatingEntry) => void;
      mockPost.mockImplementation(() => new Promise((resolve) => { resolvePost = resolve; }));
      await enqueueRating({ productId: '111', taste: 5, comment: null });

      const flushPromise = flushOutbox();
      // The user changes the rating again before that in-flight POST resolves.
      await enqueueRating({ productId: '111', taste: 8, comment: null });
      resolvePost(savedRating('111', 5));
      await flushPromise;

      // The attempted request was for taste 5; the newer edit must survive
      // both the queue and the display, not be wiped by the stale request's
      // own "it synced" outcome.
      expect((await readOutbox())[0]).toMatchObject({ productId: '111', taste: 8 });
      expect((await ratingsCache.read())?.[0]).toMatchObject({ taste: 8 });
    });
  });

  // A flush that actually changed server state (synced or dropped) must
  // revalidate the ratings list once, from inside the flush itself.
  describe('post-flush ratings revalidation', () => {
    it('revalidates the ratings list exactly once after a successful sync', async () => {
      mockPost.mockResolvedValue(savedRating('111', 7));
      await enqueueRating({ productId: '111', taste: 7, comment: null });

      await flushOutbox();

      expect(mockGet).toHaveBeenCalledTimes(1);
      expect(mockGet).toHaveBeenCalledWith('/api/users/me/ratings', { expectedUserId: 'u1' });
    });

    it('reverts the cache to the server’s state when a rating is permanently dropped, instead of leaving it looking saved', async () => {
      // What the product screen wrote optimistically on submit — the server
      // never actually accepted it.
      await ratingsCache.write([savedRating('111', 99)]);
      mockPost.mockRejectedValue(new ApiError(400, 'taste must be between 0 and 10', {}));
      mockGet.mockResolvedValue([]); // the server has nothing for this product
      await enqueueRating({ productId: '111', taste: 99, comment: null });

      const result = await flushOutbox();

      expect(result.dropped).toEqual([
        { productId: '111', message: 'taste must be between 0 and 10' },
      ]);
      expect(mockGet).toHaveBeenCalledTimes(1);
      expect(await ratingsCache.read()).toEqual([]);
    });

    it('keeps a *different* product still sitting in the queue through the revalidation', async () => {
      mockPost.mockImplementation((_path: string, body: { productId: string; taste: number }) =>
        body.productId === '111'
          ? Promise.resolve(savedRating('111', 7))
          : Promise.reject(new NetworkError()),
      );
      await ratingsCache.write([savedRating('222', 4)]);
      await enqueueRating({ productId: '111', taste: 7, comment: null });
      await enqueueRating({ productId: '222', taste: 4, comment: null });
      // The revalidation GET reflects the server having just accepted 111 —
      // 222 never got attempted this flush (the loop broke on its
      // NetworkError), so the server still has nothing for it.
      mockGet.mockResolvedValue([savedRating('111', 7)]);

      const result = await flushOutbox();

      expect(result.synced).toEqual(['111']);
      expect(result.remaining.map((item) => item.productId)).toEqual(['222']);
      const cached = await ratingsCache.read();
      // 111 came back from the server itself; 222 is still queued, so its
      // last-known entry must survive the revalidation rather than being
      // wiped by a GET that (correctly) doesn't mention it yet.
      expect(cached?.find((entry) => entry.product.id === '111')).toBeTruthy();
      expect(cached?.find((entry) => entry.product.id === '222')).toMatchObject({ taste: 4 });
    });

    it('does not revalidate when a flush only backs off a transient failure', async () => {
      mockPost.mockRejectedValue(new ApiError(503, 'Service unavailable', {}));
      await enqueueRating({ productId: '111', taste: 7, comment: null });

      await flushOutbox();

      expect(mockGet).not.toHaveBeenCalled();
    });

    it('makes no request at all when the queue is empty', async () => {
      const result = await flushOutbox();

      expect(result).toEqual({ aborted: false, synced: [], dropped: [], remaining: [] });
      expect(mockPost).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('leaves the ratings cache alone when the revalidating GET itself fails', async () => {
      mockPost.mockResolvedValue(savedRating('111', 8));
      mockGet.mockRejectedValue(new NetworkError());
      await enqueueRating({ productId: '111', taste: 8, comment: null });

      await flushOutbox();

      // The per-item write made during the loop itself already landed; a
      // failed revalidation GET must not wipe or otherwise touch it.
      expect((await ratingsCache.read())?.[0]).toMatchObject({ id: 'r-111', taste: 8 });
    });

    it('survives a cold memory mirror by reading the previous list from disk, not peek()', async () => {
      await ratingsCache.write([savedRating('bad', 99), savedRating('good', 7)]);
      await enqueueRating({ productId: 'bad', taste: 99, comment: null });
      await enqueueRating({ productId: 'good', taste: 7, comment: null });

      // A process restart: the queue and the ratings doc are still on disk,
      // but nothing has read either into memory yet — the exact state a
      // flush triggered on mount or app foreground can run in, ahead of any
      // screen that would normally warm the memory mirror first.
      __resetOfflineStoreForTests();
      setActiveCacheUser('u1');
      expect(ratingsCache.peek()).toBeNull();

      mockPost.mockImplementation((_path: string, body: { productId: string }) =>
        body.productId === 'bad'
          ? Promise.reject(new ApiError(400, 'taste must be between 0 and 10', {}))
          : Promise.reject(new ApiError(503, 'Service unavailable', {})),
      );
      mockGet.mockResolvedValue([]); // the server has neither yet

      await flushOutbox();

      // 'bad' was dropped, 'good' is still queued — and must still be
      // listed, which only works if the previous cache was read from disk.
      expect((await readOutbox()).map((item) => item.productId)).toEqual(['good']);
      expect((await ratingsCache.read())?.map((entry) => entry.product.id)).toEqual(['good']);
    });
  });

  describe('user switch mid-flush', () => {
    it('does not write user A’s synced rating into user B’s ratings cache', async () => {
      await enqueueRating({ productId: 'p', taste: 5, comment: null });
      let release: (value: RatingEntry) => void = () => {};
      mockPost.mockImplementation(() => new Promise<RatingEntry>((resolve) => { release = resolve; }));
      mockGet.mockResolvedValue([savedRating('p', 5)]);

      const flushing = flushOutbox();
      await until(() => mockPost.mock.calls.length > 0);
      // The session changes while A's POST is still in flight.
      const read = jest.spyOn(store, 'readCache');
      try {
        setActiveCacheUser('B');
        release(savedRating('p', 5));
        await expect(flushing).resolves.toMatchObject({ aborted: true });
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }

      expect(getActiveCacheUser()).toBe('B');
      expect(ratingsCache.peek()).toBeNull();
      expect(await ratingsCache.read()).toBeNull();
    });

    it('does not write user A’s leftover queue into user B’s namespace on a network failure mid-flight', async () => {
      await enqueueRating({ productId: 'p', taste: 5, comment: null });
      await enqueueRating({ productId: 'q', taste: 6, comment: null });
      let reject: (err: unknown) => void = () => {};
      mockPost.mockImplementationOnce(() => new Promise((_resolve, rej) => { reject = rej; }));

      const flushing = flushOutbox();
      await until(() => mockPost.mock.calls.length > 0);
      setActiveCacheUser('B');
      reject(new NetworkError());
      await flushing;

      expect(getActiveCacheUser()).toBe('B');
      expect(await readOutbox()).toEqual([]);
    });

    it('shares a pass only for the same user and lets B flush while A is still waiting', async () => {
      await enqueueRating({ productId: 'a', taste: 5, comment: null });
      let release!: (entry: RatingEntry) => void;
      mockPost.mockImplementationOnce(() => new Promise<RatingEntry>((resolve) => { release = resolve; }));
      const a = flushOutbox();
      expect(flushOutbox()).toBe(a);
      await until(() => !!release);

      setActiveCacheUser('B');
      await enqueueRating({ productId: 'b', taste: 7, comment: null });
      mockPost.mockResolvedValueOnce(savedRating('b', 7));
      const b = flushOutbox();
      expect(b).not.toBe(a);
      expect(flushOutbox()).toBe(b);
      await expect(b).resolves.toMatchObject({ aborted: false, synced: ['b'], remaining: [] });
      release(savedRating('a', 5));
      await expect(a).resolves.toMatchObject({ aborted: true });
      expect(await ratingsCache.read()).toEqual([savedRating('b', 7)]);
      expect(await readOutbox()).toEqual([]);
      setActiveCacheUser('u1');
      expect(await ratingsCache.read()).toBeNull();
      expect(await readOutbox()).toMatchObject([{ productId: 'a' }]);
    });

    it.each([
      ['initial queue read', 'read', OUTBOX_DOC, 1, false],
      ['synced rating cache read', 'read', RATINGS_DOC, 1, false],
      ['latest queue read', 'read', OUTBOX_DOC, 2, false],
      ['queue disk write', 'write', OUTBOX_DOC, 1, true],
      ['revalidation GET', 'get', '', 1, true],
      ['revalidation cache read', 'read', RATINGS_DOC, 1, true],
      ['revalidation product read', 'read', PRODUCTS_DOC, 1, true],
      ['revalidation disk write', 'write', RATINGS_DOC, 1, true],
    ] as const)('isolates both accounts during %s', async (_label, operation, doc, nth, committed) => {
      // Set up both namespaces before arming the pause. Use an overlapping
      // product id so an accidental A queue commit can really delete B's edit.
      setActiveCacheUser('B');
      const bQueue = await enqueueRating({ productId: 'a', taste: 9, comment: null });
      const bRatings = [savedRating('b', 8)];
      await ratingsCache.write(bRatings);
      setActiveCacheUser('u1');
      const aQueue = await enqueueRating({ productId: 'a', taste: 5, comment: null });
      const read = store.readCache;
      const write = store.writeCache;
      let seen = 0;
      let release!: () => void;
      const pause = (name: string) => name === doc && ++seen === nth
        ? new Promise<void>((resolve) => { release = resolve; })
        : Promise.resolve();
      const readSpy = jest.spyOn(store, 'readCache').mockImplementation(async <T,>(name: string) => {
        const value = await read<T>(name);
        if (operation === 'read') await pause(name);
        return value;
      });
      const writeSpy = jest.spyOn(store, 'writeCache').mockImplementation(async (name, value) => {
        await write(name, value);
        if (operation === 'write') await pause(name);
      });
      // Revalidation needs a permanent failure (no cache upsert) and a
      // second, still-queued product to make falling back to products observable.
      const revalidating = _label.startsWith('revalidation');
      if (revalidating) {
        await enqueueRating({ productId: 'missing', taste: 6, comment: null });
        mockPost.mockRejectedValueOnce(new ApiError(400, 'rejected', {}))
          .mockRejectedValueOnce(new NetworkError());
      } else {
        mockPost.mockResolvedValue(savedRating('a', 5));
      }
      seen = 0;
      mockGet.mockImplementation(async () => {
        if (operation === 'get') await pause('');
        return [savedRating('server', 3)];
      });
      try {
        const flushing = flushOutbox();
        await until(() => !!release);
        setActiveCacheUser('B');
        const readsAtSwitch = readSpy.mock.calls.length;
        release();
        await expect(flushing).resolves.toMatchObject({ aborted: true });
        if (_label === 'initial queue read') expect(mockPost).not.toHaveBeenCalled();
        if (_label === 'synced rating cache read' || _label === 'revalidation GET' || _label === 'revalidation cache read') {
          expect(readSpy).toHaveBeenCalledTimes(readsAtSwitch);
        }
        if (!revalidating) expect(mockGet).not.toHaveBeenCalled();
        expect(await readOutbox()).toEqual(bQueue);
        expect(await ratingsCache.read()).toEqual(bRatings);
        setActiveCacheUser('u1');
        const actualQueue = await readOutbox();
        if (revalidating) expect(actualQueue.map((item) => item.productId)).toEqual(['missing']);
        else expect(actualQueue).toEqual(committed ? [] : aQueue);
        expect(await ratingsCache.read()).toEqual(
          _label === 'revalidation disk write' ? [savedRating('server', 3)]
            : revalidating || _label === 'initial queue read' || _label === 'synced rating cache read' ? null
            : [savedRating('a', 5)],
        );
      } finally {
        readSpy.mockRestore();
        writeSpy.mockRestore();
      }
    });

    it('does not start a stale A caller against B’s active queue', async () => {
      setActiveCacheUser('B');
      const queued = await enqueueRating({ productId: 'b', taste: 8, comment: null });
      const read = jest.spyOn(store, 'readCache');
      try {
        await expect(flushOutbox('u1')).resolves.toMatchObject({ aborted: true });
        expect(read).not.toHaveBeenCalled();
        expect(mockPost).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
      expect(await readOutbox()).toEqual(queued);
    });

    it('does not POST A’s queue once the session is gone before the flush starts', async () => {
      await enqueueRating({ productId: 'p', taste: 5, comment: null });
      setActiveCacheUser(null);

      const result = await flushOutbox();

      expect(mockPost).not.toHaveBeenCalled();
      expect(result.aborted).toBe(true);
    });
  });

  describe('isProbeBackoffError (P9-013)', () => {
    it('treats 429 and 5xx as worth backing off from', () => {
      expect(isProbeBackoffError(new ApiError(429, 'Too many requests', {}))).toBe(true);
      expect(isProbeBackoffError(new ApiError(500, 'Internal error', {}))).toBe(true);
      expect(isProbeBackoffError(new ApiError(503, 'Service unavailable', {}))).toBe(true);
    });

    it('does not back off from a plain connectivity loss or any other error', () => {
      expect(isProbeBackoffError(new NetworkError(undefined, new TypeError('Failed to fetch')))).toBe(false);
      expect(isProbeBackoffError(new ApiError(404, 'Not found', {}))).toBe(false);
      expect(isProbeBackoffError(new Error('unexpected'))).toBe(false);
    });
  });

  describe('probeConnectivity (P9-013)', () => {
    it('is a no-op success with no signed-in user', async () => {
      const result = await probeConnectivity(null);
      expect(result).toEqual({ ok: true, backoff: false });
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('reports ok on a successful revalidation GET', async () => {
      mockGet.mockResolvedValue([]);
      const result = await probeConnectivity('u1');
      expect(result).toEqual({ ok: true, backoff: false });
    });

    it('reports a non-backoff failure for a plain NetworkError', async () => {
      mockGet.mockRejectedValue(new NetworkError());
      const result = await probeConnectivity('u1');
      expect(result).toEqual({ ok: false, backoff: false });
    });

    it('reports a backoff-worthy failure for a 503', async () => {
      mockGet.mockRejectedValue(new ApiError(503, 'Service unavailable', {}));
      const result = await probeConnectivity('u1');
      expect(result).toEqual({ ok: false, backoff: true });
    });
  });

  describe('clearOutboxBackoff (P9-013 — extra check)', () => {
    it('resets a backed-off item’s nextAttemptAt to due-now, leaving attempts untouched', async () => {
      // Simulate two prior 5xx retries having grown this item's backoff —
      // the exact state a queued rating is left in after the per-item outbox
      // retry (`runFlush`) backs it off, well before the next due time. Each
      // flush only attempts the item once `Date.now()` reaches its current
      // `nextAttemptAt`, so the mocked clock is advanced between the two.
      mockPost.mockRejectedValue(new ApiError(503, 'Service unavailable', {}));
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000);
      await enqueueRating({ productId: '111', taste: 7, comment: null });
      await flushOutbox(); // attempts 0 -> 1, nextAttemptAt = 1_000 + BASE_BACKOFF_MS
      __resetOutboxFlushForTests();
      nowSpy.mockReturnValue(1_000 + BASE_BACKOFF_MS);
      await flushOutbox(); // attempts 1 -> 2, nextAttemptAt = that + BASE_BACKOFF_MS * 2
      __resetOutboxFlushForTests();

      const backedOff = (await readOutbox())[0];
      expect(backedOff.attempts).toBe(2);
      expect(backedOff.nextAttemptAt).toBe(1_000 + BASE_BACKOFF_MS + BASE_BACKOFF_MS * 2);

      const cleared = await clearOutboxBackoff();

      expect(cleared[0]).toMatchObject({ attempts: 2, nextAttemptAt: 0 });
      expect((await readOutbox())[0]).toMatchObject({ attempts: 2, nextAttemptAt: 0 });
      nowSpy.mockRestore();
    });

    it('lets a flush immediately retry an item that was still well within its backoff window', async () => {
      mockPost.mockRejectedValueOnce(new ApiError(503, 'Service unavailable', {}));
      jest.spyOn(Date, 'now').mockReturnValue(1_000);
      await enqueueRating({ productId: '111', taste: 7, comment: null });
      await flushOutbox();
      __resetOutboxFlushForTests();
      expect((await readOutbox())[0].nextAttemptAt).toBe(1_000 + BASE_BACKOFF_MS);
      (Date.now as jest.Mock).mockRestore();

      // Without this, the item would sit untouched for the next ~30s — the
      // exact "defeats the point of the P9-013 poll" scenario the coordinator
      // flagged: a reconnection confirmed by a successful probe must not
      // leave an already-backed-off rating waiting out a stale delay.
      await clearOutboxBackoff();
      mockPost.mockResolvedValue(savedRating('111', 7));

      const result = await flushOutbox();

      expect(result.synced).toEqual(['111']);
      expect(mockPost).toHaveBeenCalledTimes(2);
    });

    it('is a no-op against an empty queue', async () => {
      expect(await clearOutboxBackoff()).toEqual([]);
    });
  });
});
