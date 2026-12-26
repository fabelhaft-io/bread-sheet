import React from 'react';
import { act, render, fireEvent, waitFor } from '@testing-library/react-native';

import { dropGroupFromCaches, groupProductsCache, productCache, ratingsCache } from '@/lib/offline/caches';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';

import ProductGtinResolverScreen from './[gtin]';

/**
 * TICKET-P6-009 — the GTIN resolver. These tests cover exactly the states
 * that moved off the product screen when it was re-keyed from `barcode` to
 * `Product.id`: invalid code (400), not-found (404), offline-with-nothing-
 * cached, and the cache-hit / network-hit paths into `/(app)/product/<id>`.
 */

const mockRouter = {
  push: jest.fn(),
  dismissTo: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
};
const mockUseLocalSearchParams = jest.fn(() => ({ gtin: '0000000000001' }));
const mockUseSession = jest.fn();

// TICKET-P9-014 / R2 (reviewer): a bare `Stack: { Screen: () => null }` mock
// discards whatever `options` the screen passes, so deleting the title-swap
// logic entirely would still leave this suite green. `mockStackScreen`
// records every call's `options` instead, so the title tests below actually
// exercise the screen's `title` computation.
const mockStackScreen = jest.fn();
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockUseLocalSearchParams(),
  useRouter: () => mockRouter,
  Stack: {
    Screen: (props: { options?: { title?: string } }) => {
      mockStackScreen(props.options);
      return null;
    },
  },
}));

function latestScreenTitle(): string | undefined {
  return mockStackScreen.mock.calls.at(-1)?.[0]?.title;
}

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

const mockReportOffline = jest.fn();
jest.mock('@/hooks/use-outbox', () => ({
  useOutbox: () => ({ reportOffline: mockReportOffline }),
}));

/**
 * The most recent `onReconnect` the screen registered for `reporterId` while
 * offline — the callback the P9-013 self-healing poll (real `OutboxProvider`,
 * mocked away in this file) would invoke once a probe confirms connectivity
 * is back.
 */
function latestOnReconnect(reporterId: string): (() => void) | undefined {
  const call = [...mockReportOffline.mock.calls]
    .reverse()
    .find(([id, isOffline]) => id === reporterId && isOffline === true);
  return call?.[2];
}

jest.mock('@/features/products/api', () => ({
  lookupProductByGtin: jest.fn(),
}));

jest.mock('@/lib/supabase', () => ({
  supabase: { auth: { getSession: jest.fn().mockResolvedValue({ data: { session: null } }) } },
}));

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
const { ApiError, NetworkError } = require('@/lib/api');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const productsApi = require('@/features/products/api');
const mockLookup = productsApi.lookupProductByGtin as jest.Mock;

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

describe('ProductGtinResolverScreen', () => {
  beforeEach(() => {
    mockLookup.mockReset();
    jest.clearAllMocks();
    files.clear();
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockUseLocalSearchParams.mockReturnValue({ gtin: '0000000000001' });
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
  });

  it.each(['own', 'group'])('resolves a %s rating GTIN on a cold device that never opened the product', async (source) => {
    const product = { id: PRODUCT.id, kind: PRODUCT.kind, name: PRODUCT.name,
      brand: PRODUCT.brand, image: PRODUCT.image, gtin: PRODUCT.packaged.gtin };
    if (source === 'own') {
      await ratingsCache.write([{ id: 'r1', taste: 8, score: 8, comment: null,
        category: null, createdAt: '2026-12-01', product }]);
    } else {
      await groupProductsCache.write({ products: [{ ...product, sharedAt: '2026-12-01', suggestedCategory: null,
        groups: [{ id: 'g1', name: 'Household', average: 8, count: 1 }] }] });
    }
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockLookup.mockRejectedValue(new NetworkError());
    const screen = await render(<ProductGtinResolverScreen />);
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/(app)/product/p1'));
    expect(mockLookup).not.toHaveBeenCalled();
    if (source === 'group') {
      await screen.unmount();
      mockRouter.replace.mockClear();
      await dropGroupFromCaches('g1');
      __resetOfflineStoreForTests();
      setActiveCacheUser('u1');
      const reopened = await render(<ProductGtinResolverScreen />);
      await reopened.findByTestId('product-offline');
      expect(mockRouter.replace).not.toHaveBeenCalled();
    }
  });

  it('resolves a cached gtin without ever calling the network', async () => {
    await productCache('p1').write(PRODUCT);
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockLookup.mockImplementation(() => new Promise(() => {}));

    await render(<ProductGtinResolverScreen />);

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/(app)/product/p1'));
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it('looks up over the network, caches the result (with its gtin index), and redirects', async () => {
    mockLookup.mockResolvedValue(PRODUCT);

    await render(<ProductGtinResolverScreen />);

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/(app)/product/p1'));
    expect(await productCache('p1').read()).toEqual(PRODUCT);
  });

  it('shows the invalid-code state on a 400 and pre-fills the manual sheet', async () => {
    mockUseLocalSearchParams.mockReturnValue({ gtin: '14006381333931' });
    mockLookup.mockRejectedValue(new ApiError(400, 'Invalid barcode format', {}));

    const { findByTestId, getByTestId } = await render(<ProductGtinResolverScreen />);

    await findByTestId('product-invalid-barcode');
    expect(getByTestId('manual-barcode-input').props.value).toBe('1400638133393');
  });

  it('shows the not-found state on a 404, with an "add this product" CTA for registered users', async () => {
    mockLookup.mockRejectedValue(new ApiError(404, 'Product not found', {}));

    const { findByTestId, queryByTestId } = await render(<ProductGtinResolverScreen />);

    const btn = await findByTestId('product-not-found-add');
    expect(queryByTestId('product-not-found-signup')).toBeNull();
    // TICKET-P9-014 / R2: the route's static "Looking up…" title must not
    // still be showing once the lookup has concluded (not-found is terminal).
    expect(latestScreenTitle()).toBe('Product');
    await fireEvent.press(btn);
    expect(mockRouter.replace).toHaveBeenCalledWith({
      pathname: '/(app)/add-product',
      params: { gtin: '0000000000001' },
    });
  });

  it('shows the signup CTA with a gtin returnTo for anonymous users on a 404', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'guest', is_anonymous: true } },
      isAnonymous: true,
      isLoading: false,
    });
    mockLookup.mockRejectedValue(new ApiError(404, 'Product not found', {}));

    const { findByTestId } = await render(<ProductGtinResolverScreen />);
    const btn = await findByTestId('product-not-found-signup');
    await fireEvent.press(btn);
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/(auth)/signup',
      params: { returnTo: '/product/gtin/0000000000001' },
    });
  });

  it('shows the offline state — not not-found — when nothing is cached for this gtin', async () => {
    mockLookup.mockRejectedValue(new NetworkError());

    const { findByTestId, queryByTestId } = await render(<ProductGtinResolverScreen />);

    await findByTestId('product-offline');
    expect(queryByTestId('product-not-found')).toBeNull();
    // TICKET-P9-014 / R2
    expect(latestScreenTitle()).toBe('Product');
  });

  it('shows progress and a way back, then the offline message at the real lookup deadline', async () => {
    jest.useFakeTimers();
    const fetch = jest.spyOn(global, 'fetch').mockImplementation(() => new Promise(() => {}));
    mockLookup.mockImplementation(jest.requireActual('@/features/products/api').lookupProductByGtin);
    try {
      const view = await render(<ProductGtinResolverScreen />);
      await fireEvent.press(view.getByText('Back to Scan'));
      expect(mockRouter.dismissTo).toHaveBeenCalledWith('/(tabs)/scan');
      await act(() => jest.advanceTimersByTimeAsync(9_999));
      expect(view.getByText('Looking up…')).toBeVisible();
      await act(() => jest.advanceTimersByTimeAsync(1));
      expect(view.getByTestId('product-offline')).toBeVisible();
    } finally {
      fetch.mockRestore();
      jest.useRealTimers();
    }
  });

  it('retries the lookup from the offline state', async () => {
    mockLookup.mockRejectedValueOnce(new NetworkError()).mockResolvedValueOnce(PRODUCT);

    const { findByTestId } = await render(<ProductGtinResolverScreen />);
    await fireEvent.press(await findByTestId('product-offline-retry'));

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/(app)/product/p1'));
  });

  it('registers for the P9-013 self-healing poll and actually retries the lookup once its reconnect callback fires', async () => {
    mockLookup.mockRejectedValue(new NetworkError());

    const { findByTestId } = await render(<ProductGtinResolverScreen />);
    await findByTestId('product-offline');

    const onReconnect = latestOnReconnect('gtin-0000000000001');
    expect(onReconnect).toBeDefined();

    // A banner-clear alone would be wrong here — there is no stale value to
    // reveal, only a lookup that never ran. This must re-run it for real.
    mockLookup.mockResolvedValue(PRODUCT);
    await act(async () => {
      onReconnect?.();
    });

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/(app)/product/p1'));
    expect(mockLookup).toHaveBeenCalledTimes(2);
  });

  it('unregisters once it leaves the offline state', async () => {
    mockLookup.mockRejectedValue(new NetworkError());

    const { findByTestId } = await render(<ProductGtinResolverScreen />);
    await findByTestId('product-offline');
    expect(mockReportOffline).toHaveBeenCalledWith('gtin-0000000000001', true, expect.any(Function));

    mockReportOffline.mockClear();
    mockLookup.mockResolvedValue(PRODUCT);
    await fireEvent.press(await findByTestId('product-offline-retry'));

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/(app)/product/p1'));
    // The resolver unmounts via `router.replace` landing on another screen in
    // the real app; what this component controls is reporting `false` the
    // moment `state` stops being `'offline'`.
    expect(mockReportOffline).toHaveBeenCalledWith('gtin-0000000000001', false);
  });

  it('shows a generic error state (with retry) on a non-400/404/offline failure', async () => {
    mockLookup.mockRejectedValue(new ApiError(500, 'boom', {}));

    const { findByTestId } = await render(<ProductGtinResolverScreen />);
    await findByTestId('product-error');
  });

  // TICKET-P9-014: a 503 `upstream_unavailable` from the server (OFF
  // unreachable after its retry) must read as plain, specific copy — never
  // the raw server message, per `lib/format-error.ts`'s 5xx rule.
  it('shows the "database isn\'t answering" copy, not the raw server message, on a 503 upstream_unavailable', async () => {
    mockLookup.mockRejectedValue(
      new ApiError(503, 'Something went wrong on our end. Please try again.', {
        code: 'upstream_unavailable',
      }),
    );

    const { findByTestId, getByText, queryByText } = await render(
      <ProductGtinResolverScreen />,
    );

    await findByTestId('product-error');
    expect(
      getByText("The product database isn't answering right now. Please try again in a moment."),
    ).toBeTruthy();
    expect(queryByText('Something went wrong on our end. Please try again.')).toBeNull();
    // TICKET-P9-014 / R2
    expect(latestScreenTitle()).toBe('Product');
  });

  // TICKET-P9-014 / R2 (reviewer): nothing previously asserted on the title
  // at all, so the title-swap logic could be deleted with the suite staying
  // green. This exercises the `resolving` state directly: the lookup promise
  // is left unresolved, so the screen is still on its first render.
  it('keeps the "Looking up…" title while the lookup is in flight', async () => {
    let resolveLookup: (value: typeof PRODUCT) => void = () => {};
    mockLookup.mockReturnValue(
      new Promise((resolve) => {
        resolveLookup = resolve;
      }),
    );

    await render(<ProductGtinResolverScreen />);
    // No `testID` identifies the resolving view itself, so wait on the first
    // Stack.Screen call instead — it's rendered unconditionally.
    await waitFor(() => expect(mockStackScreen).toHaveBeenCalled());
    expect(latestScreenTitle()).toBe('Looking up…');

    // Clean up: let the in-flight promise resolve so the effect doesn't warn
    // about a state update after the test's teardown.
    resolveLookup(PRODUCT);
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalled());
  });
});
