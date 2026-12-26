import type { PropsWithChildren } from 'react';
import { OutboxProvider } from '@/hooks/use-outbox';
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { ApiError, NetworkError } from '@/lib/api';
import { dropGroupFromCaches, groupProductsCache, groupsCache, productCache, ratingsCache, ratingsSummaryCache } from '@/lib/offline/caches';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';

import ProductScreen from './[id]';
import { enqueueRating, flushOutbox, readOutbox } from '@/lib/offline/outbox';

function RatingWrapper({ children }: PropsWithChildren) {
  return <GestureHandlerRootView><OutboxProvider>{children}</OutboxProvider></GestureHandlerRootView>;
}

/**
 * Offline behaviour of the product screen (P8-002 / P8-004), re-keyed to
 * `Product.id` (TICKET-P6-009). The code-shaped 404/400/offline-uncached
 * states moved to the `product/gtin/[gtin]` resolver — this screen only
 * handles the offline-with-nothing-cached-for-this-id edge case (a direct
 * deep link to an id this device never cached) plus the id-404 dead end.
 */

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), navigate: jest.fn() };
const mockUseSession = jest.fn();
let mockRealOutbox = false;
const mockIsQueued = jest.fn().mockReturnValue(false);
const mockReportOffline = jest.fn();

/**
 * The most recent `onReconnect` the screen registered for `reporterId` while
 * `isOffline` — i.e. the callback the P9-013 self-healing poll (real
 * `OutboxProvider`, mocked away in this file) would invoke once a probe
 * confirms connectivity is back.
 */
function latestOnReconnect(reporterId: string): (() => void) | undefined {
  const call = [...mockReportOffline.mock.calls]
    .reverse()
    .find(([id, isOffline]) => id === reporterId && isOffline === true);
  return call?.[2];
}

jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  return {
    useLocalSearchParams: () => ({ id: 'p1' }),
    useRouter: () => mockRouter,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run-once mock
    useFocusEffect: (cb: () => unknown) => React.useEffect(() => cb(), []),
  };
});

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

jest.mock('@/hooks/use-outbox', () => ({
  ...jest.requireActual('@/hooks/use-outbox'),
  useOutbox: () => mockRealOutbox ? jest.requireActual('@/hooks/use-outbox').useOutbox() : ({
    queued: [],
    failures: [],
    isQueued: (productId: string) => mockIsQueued(productId),
    enqueue: jest.fn(),
    flush: jest.fn(),
    dismissFailures: jest.fn(),
    ratingsVersion: 0,
    reportOffline: mockReportOffline,
  }),
}));

jest.mock('@/hooks/use-recent-products', () => {
  const value = { addRecentProduct: jest.fn(), recentProducts: [] as unknown[] };
  return { useRecentProducts: () => value };
});

jest.mock('@/features/products/api', () => ({
  getPendingEdit: jest.fn().mockResolvedValue({ edit: null }),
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

const PRODUCT = {
  id: 'p1',
  kind: 'PACKAGED' as const,
  name: 'Sourdough Loaf',
  brand: 'Artisan',
  image: null,
  description: null,
  status: 'VERIFIED' as const,
  packaged: {
    gtin: '0000000000001',
    genericName: null,
    energyKcal: null,
    fat: null,
    saturatedFat: null,
    carbohydrates: null,
    sugars: null,
    protein: null,
    salt: null,
    servingSize: null,
    ingredients: null,
  },
};

describe('ProductScreen — offline (P8-002)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsQueued.mockReturnValue(false);
    files.clear();
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
  });

  it('renders a previously viewed product from cache with an offline strip', async () => {
    await productCache(PRODUCT.id).write(PRODUCT);
    await ratingsCache.write([]);
    mockApiGet.mockRejectedValue(new NetworkError());

    const { findByText, findByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: GestureHandlerRootView });

    await findByText('Sourdough Loaf');
    await findByTestId('product-offline-indicator');
    expect(queryByTestId('product-id-not-found')).toBeNull();
  });

  it('shows the offline state — not "not found" — for an uncached id', async () => {
    mockApiGet.mockRejectedValue(new NetworkError());

    const { findByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: GestureHandlerRootView });

    await findByTestId('product-offline');
    expect(queryByTestId('product-id-not-found')).toBeNull();
  });

  it('registers for the P9-013 self-healing poll and clears the offline strip once its reconnect callback fires (cached product)', async () => {
    await productCache(PRODUCT.id).write(PRODUCT);
    await ratingsCache.write([]);
    mockApiGet.mockRejectedValue(new NetworkError());

    const { findByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: GestureHandlerRootView });
    await findByTestId('product-offline-indicator');

    const onReconnect = latestOnReconnect('product-p1');
    expect(onReconnect).toBeDefined();

    // This is what the self-healing poll (hooks/use-outbox.tsx) calls once a
    // probe confirms connectivity is back — unlike a ratings reseed, this
    // must actually re-run the product's own fetch.
    mockApiGet.mockImplementation(async (path: string) => {
      if (path === '/api/groups' || path.startsWith('/api/users/me/')) return [];
      if (path.endsWith('/ratings/summary')) return { mine: null, global: null, groups: [] };
      return PRODUCT;
    });
    await act(async () => {
      onReconnect?.();
    });

    await waitFor(() => expect(queryByTestId('product-offline-indicator')).toBeNull());
  });

  it('registers for the P9-013 self-healing poll and resolves the uncached-offline state once its reconnect callback fires', async () => {
    mockApiGet.mockRejectedValue(new NetworkError());

    const { findByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: GestureHandlerRootView });
    await findByTestId('product-offline');

    const onReconnect = latestOnReconnect('product-p1');
    expect(onReconnect).toBeDefined();

    mockApiGet.mockImplementation(async (path: string) => {
      if (path === '/api/groups' || path.startsWith('/api/users/me/')) return [];
      if (path.endsWith('/ratings/summary')) return { mine: null, global: null, groups: [] };
      return PRODUCT;
    });
    await act(async () => {
      onReconnect?.();
    });

    await waitFor(() => expect(queryByTestId('product-offline')).toBeNull());
  });

  it('shows the plain id-not-found state when the server genuinely answers 404', async () => {
    mockApiGet.mockRejectedValue(new ApiError(404, 'Product not found', {}));

    const { findByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: GestureHandlerRootView });

    await findByTestId('product-id-not-found');
    expect(queryByTestId('product-offline')).toBeNull();
  });

  it('pre-fills the rating from the cached ratings list with no network at all', async () => {
    await productCache(PRODUCT.id).write(PRODUCT);
    await ratingsCache.write([
      {
        id: 'r1',
        score: 9,
        taste: 9,
        comment: 'Great crust',
        createdAt: '2026-07-01T00:00:00.000Z',
        product: { id: 'p1', kind: 'PACKAGED', name: PRODUCT.name, brand: null, image: null },
        category: null,
      },
    ]);
    mockApiGet.mockRejectedValue(new NetworkError());

    const { findByText } = await render(<ProductScreen />, { wrapper: GestureHandlerRootView });

    await findByText('Update my rating');
    await findByText('9.0');
    expect(mockApiGet).not.toHaveBeenCalledWith(expect.stringContaining('/api/users/me/ratings'));
  });
});

describe('ProductScreen — offline rating submission (P8-004)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockRealOutbox = true;
    mockIsQueued.mockReturnValue(false);
    files.clear();
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockApiGet.mockImplementation(async (path: string) => {
      if (path === '/api/groups' || path.startsWith('/api/users/me/')) return [];
      if (path.endsWith('/ratings/summary')) return { mine: null, global: null, groups: [] };
      return PRODUCT;
    });
    await ratingsCache.write([]);
  });

  it('queues the rating and confirms success rather than showing an error', async () => {
    mockApiPost.mockRejectedValue(new NetworkError());

    const { findByText, findByTestId, getByText, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    // TICKET-P9-015: no accidental 5.0 — choose a score first (− / + jump to
    // 5.0 from the unset state).
    await fireEvent.press(getByTestId('taste-step-plus'));
    await fireEvent.press(getByText('Submit Rating'));

    await findByTestId('rating-queued-offline');
    expect(await readOutbox()).toEqual([expect.objectContaining({
      productId: PRODUCT.id,
      taste: 5,
      comment: null,
      shareGroupIds: [],
    })]);
  });

  it('confirms locally after 1.5 s and updates after one POST even if the follow-up GET hangs', async () => {
    jest.useFakeTimers();
    try {
      let finishList!: (value: (typeof rating)[]) => void;
      let confirm!: (value: typeof rating) => void;
      mockApiPost.mockImplementation(() => new Promise(resolve => { confirm = resolve; }));
      const load = mockApiGet.getMockImplementation()!;
      mockApiGet.mockImplementation(path => path === '/api/users/me/ratings'
        ? new Promise(resolve => { finishList = resolve; }) : load(path));
      const view = await render(<ProductScreen />, { wrapper: RatingWrapper });
      await fireEvent.press(view.getByTestId('taste-step-plus'));
      const submit = fireEvent.press(view.getByText('Submit Rating'));
      await jest.advanceTimersByTimeAsync(0);
      expect(await readOutbox()).toHaveLength(1);
      // A simultaneous foreground/poll flush must share the same send.
      const inFlight = flushOutbox('u1');
      await act(() => jest.advanceTimersByTimeAsync(1_499));
      expect(view.queryByText('Saved on this device')).toBeNull();
      await act(() => jest.advanceTimersByTimeAsync(1));
      await submit;
      expect(view.getByText('Saved on this device')).toBeVisible();
      expect(mockApiPost).toHaveBeenCalledTimes(1);
      expect(await ratingsCache.read()).toMatchObject([{ id: 'local:p1', taste: 5 }]);
      await act(() => confirm(rating));
      expect(view.getByText('Rating Submitted!')).toBeVisible();
      expect(await readOutbox()).toEqual([]);
      expect(await ratingsCache.read()).toMatchObject([{ id: 'r1', taste: 5 }]);
      await act(async () => {
        finishList([rating]);
        await inFlight;
      });
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('writes the queued rating into the cache so the Home tab shows it immediately', async () => {
    mockApiPost.mockRejectedValue(new NetworkError());

    const { findByText, findByTestId, getByText, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    await fireEvent.press(getByTestId('taste-step-plus'));
    await fireEvent.press(getByText('Submit Rating'));
    await findByTestId('rating-queued-offline');

    expect(await ratingsCache.read()).toMatchObject([
      { taste: 5, product: { id: PRODUCT.id } },
    ]);
  });

  it('drains the queue when the server accepts the rating', async () => {
    mockApiPost.mockResolvedValue({
      id: 'r1',
      score: 5,
      taste: 5,
      comment: null,
      createdAt: '2026-07-29T00:00:00.000Z',
      product: { id: 'p1', kind: 'PACKAGED', name: PRODUCT.name, brand: null, image: null },
    });

    const { findByText, getByText, getByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    await fireEvent.press(getByTestId('taste-step-plus'));
    await fireEvent.press(getByText('Submit Rating'));

    await findByText(/Rating Submitted!/i);
    expect(await readOutbox()).toEqual([]);
    expect(queryByTestId('rating-queued-offline')).toBeNull();
  });

  it('reports a permanent rejection and removes the queued rating', async () => {
    mockApiPost.mockRejectedValue(new ApiError(400, 'taste must be between 0 and 10', {}));

    const { findByText, getByText, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    await fireEvent.press(getByTestId('taste-step-plus'));
    await fireEvent.press(getByText('Submit Rating'));

    await findByText(/taste must be between 0 and 10/);
    expect(await readOutbox()).toEqual([]);
  });

  it('marks the product as awaiting sync while its rating sits in the queue', async () => {
    await productCache(PRODUCT.id).write(PRODUCT);
    await enqueueRating({ productId: PRODUCT.id, taste: 5, comment: null });
    mockApiPost.mockRejectedValue(new NetworkError());

    const { findByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });

    const marker = await findByTestId('product-pending-sync');
    expect(marker.props.children).toBe('Not synced yet');
  });
});

const household = { id: 'g1', name: 'Household', memberCount: 2, myRole: 'MEMBER' as const,
  createdAt: '2026-12-01', autoShare: 'ALL' as const };
const office = { ...household, id: 'g2', name: 'Office', autoShare: 'CATEGORIES' as const, autoShareCategories: ['c1'] };
const rating = { id: 'r1', score: 5, taste: 5, comment: null, createdAt: '2026-12-01', product: PRODUCT, category: null };
const summary = {
  mine: null, global: { average: 7.5 },
  groups: [{ id: 'g1', name: 'Household', average: 8, count: 2, top: { taste: 9, username: 'Jano', userId: 'u2' } }],
};

describe('ProductScreen — sharing', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockRealOutbox = true;
    files.clear();
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockUseSession.mockReturnValue({ session: { user: { id: 'u1' } }, isAnonymous: false });
    await ratingsCache.write([]);
    const category = { id: 'c1', name: 'Bread', slug: 'bread-bakery', isSeed: true, ratingCount: 1 };
    mockApiGet.mockImplementation(async (path: string) => {
      if (path === '/api/groups') return [household, office];
      if (path.endsWith('/ratings')) return (await ratingsCache.read()) ?? [];
      if (path.endsWith('/categories')) return [category];
      if (path.endsWith('/ratings/summary')) return { ...summary, groups: [] };
      return { ...PRODUCT, suggestedCategory: 'bread-bakery' };
    });
  });

  it('submits the sharing preview for the current category', async () => {
    mockApiPost.mockResolvedValue(rating);
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await screen.findByText('Will be shared with: Household, Office');
    await fireEvent.press(screen.getByLabelText('Remove category'));
    await screen.findByText('Will be shared with: Household');
    await fireEvent.press(screen.getByTestId('taste-step-plus'));
    await fireEvent.press(screen.getByText('Submit Rating'));
    const [, body] = mockApiPost.mock.calls[0];
    expect(body.shareGroupIds).toEqual(['g1']);
    await waitFor(() => expect(mockApiGet.mock.calls.filter(([path]) => path.endsWith('/ratings/summary'))).toHaveLength(2));
  });

  it('queues an explicit empty choice rather than using policy offline', async () => {
    mockApiPost.mockRejectedValue(new NetworkError());
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await fireEvent.press(await screen.findByText('Will be shared with: Household, Office'));
    await fireEvent.press(await screen.findByLabelText('Share with Household'));
    await fireEvent.press(screen.getByLabelText('Share with Office'));
    await fireEvent.press(screen.getByText('Done'));
    await screen.findByText('Not shared with a group');
    await fireEvent.press(screen.getByTestId('taste-step-plus'));
    await fireEvent.press(screen.getByText('Submit Rating'));
    await screen.findByTestId('rating-queued-offline');
    expect(mockApiPost).toHaveBeenCalledWith('/api/ratings', expect.objectContaining({ shareGroupIds: [] }), { expectedUserId: 'u1' });
    expect(await readOutbox()).toEqual([expect.objectContaining({ shareGroupIds: [] })]);
  });

  it.each([['cached policies', [household], ['g1']], ['cached empty list', [], []], ['unknown groups', null, undefined]] as const)(
    'queues the displayed sharing choice with %s', async (_name, cachedGroups, expected) => {
      await productCache('p1').write(PRODUCT);
      if (cachedGroups) await groupsCache.write([...cachedGroups]);
      mockApiGet.mockRejectedValue(new NetworkError());
      mockApiPost.mockRejectedValue(new NetworkError());
      const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
      if (cachedGroups?.length) await screen.findByText('Will be shared with: Household');
      await fireEvent.press(await screen.findByTestId('taste-step-plus'));
      await fireEvent.press(screen.getByText('Submit Rating'));
      await screen.findByTestId('rating-queued-offline');
      const body = mockApiPost.mock.calls[0][1];
      if (expected === undefined) expect(body).not.toHaveProperty('shareGroupIds');
      else expect(body.shareGroupIds).toEqual(expected);
      expect((await readOutbox())[0].shareGroupIds).toEqual(expected);
    },
  );

  it.each([false, true])('hides unavailable global averages (has group rows: %s)', async (hasGroups) => {
    await productCache('p1').write(PRODUCT);
    await ratingsSummaryCache('p1').write({ ...summary, global: { average: null }, groups: hasGroups ? summary.groups : [] });
    mockApiGet.mockRejectedValue(new NetworkError());
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    if (hasGroups) {
      await screen.findByText('Rate this product');
      expect(screen.getByText('8.0')).toBeTruthy();
      expect(screen.queryByTestId('rating-submit-button')).toBeNull();
    } else {
      await screen.findByTestId('rating-submit-button');
      expect(screen.queryByTestId('product-ratings-summary')).toBeNull();
    }
    expect(screen.queryByText('Everyone')).toBeNull();
  });

  it('updates shares on an existing rating immediately and refreshes the summary', async () => {
    await ratingsCache.write([rating]);
    let isShared = false;
    const put = api.put as jest.Mock;
    const remove = api.delete as jest.Mock;
    put.mockImplementation(async () => { isShared = true; return { sharedCount: 1 }; });
    remove.mockRejectedValueOnce(new NetworkError()).mockImplementation(async () => { isShared = false; });
    mockApiGet.mockImplementation(async (path: string) => path === '/api/groups' ? [household]
      : path.endsWith('/ratings/summary') ? isShared ? summary : { ...summary, groups: [] }
        : path.endsWith('/categories') ? [] : PRODUCT);
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await fireEvent.press(await screen.findByText('Update my rating'));
    await fireEvent.press(await screen.findByText('Not shared with a group'));
    const toggle = () => screen.getByLabelText('Share with Household');
    await fireEvent.press(toggle());
    expect(put).toHaveBeenCalledWith('/api/groups/g1/shares', { mode: 'SELECTED', ratingIds: ['r1'] });
    await screen.findByText('Highest: 9 · Jano');
    expect((await ratingsCache.read())?.[0].sharedGroupIds).toEqual(['g1']);
    await fireEvent.press(toggle());
    await screen.findByText(/appear to be offline/);
    expect(toggle().props.accessibilityState.checked).toBe(true);
    await fireEvent.press(toggle());
    expect(remove).toHaveBeenLastCalledWith('/api/groups/g1/shares/r1');
    await waitFor(() => expect(screen.queryByText('Highest: 9 · Jano')).toBeNull());
    expect(await readOutbox()).toEqual([]);
    await fireEvent.press(screen.getByText('Done'));
    await screen.findByText('Not shared with a group');
  });

  it('reads the cached summary offline and opens its group without inventing a global count', async () => {
    await productCache('p1').write(PRODUCT);
    await ratingsSummaryCache('p1').write(summary);
    await groupsCache.write([household]);
    mockApiGet.mockRejectedValue(new NetworkError());
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await screen.findByText('Highest: 9 · Jano');
    expect(screen.getByText('Everyone')).toBeTruthy();
    expect(screen.queryByText(/7.5\/10 ·/)).toBeNull();
    await fireEvent.press(screen.getByText('Household'));
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/(app)/group/[id]', params: { id: 'g1' } });
  });

  it('paints a group-only product offline without inventing details, and removes the group locally', async () => {
    const gtin = '0000000000001';
    await groupProductsCache.write({ products: [{ ...PRODUCT, gtin, sharedAt: '2026-12-01',
      suggestedCategory: null, groups: [
        { ...summary.groups[0], average: 8.26 },
        { id: 'g2', name: 'Another group', average: 6, count: 1 },
        { id: 'g3', name: 'Empty group', average: 0, count: 0 },
      ],
    }] });
    mockApiGet.mockRejectedValue(new NetworkError());
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await screen.findByText('Rate this product');
    expect(screen.getByText(PRODUCT.name)).toBeTruthy();
    expect(screen.getByText(gtin)).toBeTruthy();
    expect(screen.getByText("Details load when you're online.")).toBeTruthy();
    expect(screen.getByText('8.5')).toBeTruthy();
    expect(screen.queryByText('Empty group')).toBeNull();
    expect(screen.queryByTestId('rating-submit-button')).toBeNull();
    await fireEvent.press(screen.getByText('Rate this product'));
    expect(screen.getByTestId('rating-submit-button')).toBeTruthy();
    expect(screen.getByText('Household')).toBeTruthy();

    await act(async () => dropGroupFromCaches('g1'));
    expect(screen.queryByText('Household')).toBeNull();
    expect(screen.getByText('Another group')).toBeTruthy();
    await act(async () => dropGroupFromCaches('g2'));
    expect(screen.queryByText('Another group')).toBeNull();
  });

  it('does not request sharing or summary data for a guest', async () => {
    mockUseSession.mockReturnValue({ session: { user: { id: 'u1' } }, isAnonymous: true });
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await screen.findByText(PRODUCT.name);
    expect(screen.queryByTestId('product-ratings-summary')).toBeNull();
    expect(screen.queryByText(/shared with/)).toBeNull();
    expect(mockApiGet.mock.calls.some(([path]) => path.endsWith('/ratings/summary') || path === '/api/groups')).toBe(false);
  });
});
