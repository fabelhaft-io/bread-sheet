import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { ApiError, NetworkError } from '@/lib/api';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';
import { searchProducts } from '@/features/search/api';

import HomeScreen from './index';

/**
 * TICKET-P6-008 Slice B — the Home tab's "All products" scope: debounced,
 * cancellable global search, pagination, the unverified badge, and the
 * offline-points-back-to-Mine affordance. Also covers the scan tab's
 * `?focusSearch=all` hand-off.
 *
 * Kept in its own file (fake timers only here) so Slice A's tests — which
 * don't need them — aren't run under a faked clock.
 */

let mockParams: Record<string, string | undefined> = {};

// `setParams` mutates the same `mockParams` object `useLocalSearchParams` reads
// back out — a mock that just recorded the call (and left `mockParams` frozen
// at `{ focusSearch: 'all' }`) would pass the hand-off test below even if the
// screen called `setParams` on every render instead of once.
const defaultSetParams = (updates: Record<string, string | undefined>) => {
  mockParams = { ...mockParams, ...updates };
};
const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  setParams: jest.fn(defaultSetParams),
};
const mockUseSession = jest.fn();
const mockUseOutbox = jest.fn();

// Normally `useRouter()` returns a stable reference, so the hand-off effect's
// `[focusSearch, router]` deps only change when `focusSearch` itself changes.
// Flip this to model a router whose identity isn't stable across renders —
// the one case where the effect genuinely re-runs with `focusSearch` still
// `'all'`, which is what the `consumedFocusSearch` guard exists to survive.
let mockRouterIdentityUnstable = false;

jest.mock('expo-router', () => ({
  useRouter: () => (mockRouterIdentityUnstable ? { ...mockRouter } : mockRouter),
  useLocalSearchParams: () => mockParams,
}));

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

jest.mock('@/hooks/use-outbox', () => ({
  useOutbox: () => mockUseOutbox(),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('@/hooks/use-recent-products', () => {
  const value = { addRecentProduct: jest.fn(), recentProducts: [] as unknown[] };
  return { useRecentProducts: () => value };
});

jest.mock('@/lib/api');

jest.mock('@/features/search/api', () => {
  const actual = jest.requireActual('@/features/search/api');
  return { ...actual, searchProducts: jest.fn() };
});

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
const mockSearch = searchProducts as jest.Mock;

function outbox() {
  return {
    queued: [],
    failures: [],
    isQueued: () => false,
    enqueue: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    dismissFailures: jest.fn(),
    ratingsVersion: 0,
    reportOffline: jest.fn(),
  };
}

function searchResult(id: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id,
    kind: 'PACKAGED',
    name: `Product ${id}`,
    brand: null,
    image: null,
    unverified: false,
    similarity: 0.9,
    ...overrides,
  };
}

describe('HomeScreen — All products scope search (TICKET-P6-008 Slice B)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    files.clear();
    mockParams = {};
    mockRouterIdentityUnstable = false;
    mockRouter.setParams.mockImplementation(defaultSetParams);
    __resetOfflineStoreForTests();
    setActiveCacheUser('u1');
    mockUseOutbox.mockReturnValue(outbox());
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockApiGet.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('makes no request below 2 characters, and debounces 300ms before searching at 2+', async () => {
    const { getByTestId } = await render(<HomeScreen />);
    await fireEvent.press(getByTestId('home-search-scope-all'));
    await fireEvent.changeText(getByTestId('home-search-input'), 'c');

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockSearch).not.toHaveBeenCalled();

    mockSearch.mockResolvedValue({ results: [searchResult('x1')], nextCursor: null });
    await fireEvent.changeText(getByTestId('home-search-input'), 'co');

    await act(async () => {
      jest.advanceTimersByTime(299);
    });
    expect(mockSearch).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it('renders results, flagging unverified ones as "Needs review"', async () => {
    mockSearch.mockResolvedValue({
      results: [
        searchResult('x1', { name: 'Pepsi' }),
        searchResult('x2', { name: 'Homebrew Cola', unverified: true }),
      ],
      nextCursor: null,
    });
    const { getByTestId, findByText } = await render(<HomeScreen />);
    await fireEvent.press(getByTestId('home-search-scope-all'));
    await fireEvent.changeText(getByTestId('home-search-input'), 'cola');

    await act(async () => {
      jest.advanceTimersByTime(300);
    });

    await findByText('Pepsi');
    await findByText('Homebrew Cola');
    expect(getByTestId('search-result-unverified-x2')).toBeTruthy();
    expect(() => getByTestId('search-result-unverified-x1')).toThrow();
  });

  it('tapping a result navigates to the product screen', async () => {
    mockSearch.mockResolvedValue({ results: [searchResult('x1', { name: 'Pepsi' })], nextCursor: null });
    const { getByTestId, findByText } = await render(<HomeScreen />);
    await fireEvent.press(getByTestId('home-search-scope-all'));
    await fireEvent.changeText(getByTestId('home-search-input'), 'pepsi');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await findByText('Pepsi');

    await fireEvent.press(getByTestId('search-result-x1'));
    expect(mockRouter.push).toHaveBeenCalledWith('/(app)/product/x1');
  });

  it('loads the next page (cursor pagination) when the end is reached', async () => {
    mockSearch.mockResolvedValueOnce({ results: [searchResult('x1')], nextCursor: 'cursor-1' });
    const { getByTestId, findByText } = await render(<HomeScreen />);
    await fireEvent.press(getByTestId('home-search-scope-all'));
    await fireEvent.changeText(getByTestId('home-search-input'), 'cola');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await findByText('Product x1');

    mockSearch.mockResolvedValueOnce({ results: [searchResult('x2')], nextCursor: null });
    await act(async () => {
      fireEvent.scroll(getByTestId('home-screen'), {
        nativeEvent: {
          contentOffset: { y: 1000 },
          contentSize: { height: 1200, width: 0 },
          layoutMeasurement: { height: 300, width: 0 },
        },
      });
    });

    await findByText('Product x2');
    expect(mockSearch).toHaveBeenLastCalledWith('cola', 'cursor-1', expect.anything());
  });

  it('reports being offline and offers switching back to Mine', async () => {
    mockSearch.mockRejectedValue(new NetworkError());
    const { getByTestId, findByTestId } = await render(<HomeScreen />);
    await fireEvent.press(getByTestId('home-search-scope-all'));
    await fireEvent.changeText(getByTestId('home-search-input'), 'cola');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });

    await findByTestId('home-search-offline');
    await fireEvent.press(getByTestId('home-search-switch-to-mine'));
    expect(getByTestId('home-search-scope-mine').props.accessibilityState?.selected).toBe(true);
  });

  it('surfaces a non-network failure through formatApiError, never the raw server message', async () => {
    mockSearch.mockRejectedValue(new ApiError(500, 'Prisma P2002 unique_violation on product_name', {}));
    const { getByTestId, findByTestId, queryByText } = await render(<HomeScreen />);
    await fireEvent.press(getByTestId('home-search-scope-all'));
    await fireEvent.changeText(getByTestId('home-search-input'), 'cola');
    await act(async () => {
      jest.advanceTimersByTime(300);
    });

    await findByTestId('home-search-error');
    expect(queryByText(/Prisma/)).toBeNull();
  });

  describe('no-results next steps (TICKET-P9-015)', () => {
    it('offers "Add" and "Scan or enter a barcode" once the search has settled with no results', async () => {
      mockSearch.mockResolvedValue({ results: [], nextCursor: null });
      const { getByTestId, findByTestId } = await render(<HomeScreen />);
      await fireEvent.press(getByTestId('home-search-scope-all'));
      await fireEvent.changeText(getByTestId('home-search-input'), 'negroni');
      await act(async () => {
        jest.advanceTimersByTime(300);
      });

      await findByTestId('home-search-empty');
      const addButton = await findByTestId('home-search-add-custom');
      expect(addButton).toHaveTextContent(/negroni/);
      await findByTestId('home-search-scan-barcode');

      await fireEvent.press(addButton);
      expect(mockRouter.push).toHaveBeenCalledWith({
        pathname: '/(app)/add-custom-product',
        params: { query: 'negroni' },
      });
    });

    it('opens the manual barcode sheet from "Scan or enter a barcode"', async () => {
      mockSearch.mockResolvedValue({ results: [], nextCursor: null });
      const { getByTestId, findByTestId } = await render(<HomeScreen />);
      await fireEvent.press(getByTestId('home-search-scope-all'));
      await fireEvent.changeText(getByTestId('home-search-input'), 'negroni');
      await act(async () => {
        jest.advanceTimersByTime(300);
      });

      await fireEvent.press(await findByTestId('home-search-scan-barcode'));
      // `manual-barcode-sheet` (the RN `Modal`) is present in the tree
      // regardless of `visible` — `manual-barcode-input` only mounts once
      // the sheet is actually open, so it's the real signal here.
      await findByTestId('manual-barcode-input');
    });

    // F1-style gate (TICKET-P9-015): `isLoading` goes back to `false` for the
    // whole debounce window before the request for a NEW query has even been
    // sent — without the `hasSettled` gate, the CTA (and "no results" itself)
    // would flash against the PREVIOUS query's stale empty results.
    it('does not show the CTA (or "no results") for a not-yet-settled query', async () => {
      mockSearch.mockResolvedValueOnce({ results: [], nextCursor: null });
      const { getByTestId, findByTestId, queryByTestId } = await render(<HomeScreen />);
      await fireEvent.press(getByTestId('home-search-scope-all'));
      await fireEvent.changeText(getByTestId('home-search-input'), 'negroni');
      await act(async () => {
        jest.advanceTimersByTime(300);
      });
      await findByTestId('home-search-empty');

      // New keystroke: still "no results" in the DOM a moment ago, but the
      // query has changed and the new request hasn't even been dispatched.
      await fireEvent.changeText(getByTestId('home-search-input'), 'negroni sbagliato');
      expect(queryByTestId('home-search-empty')).toBeNull();
      expect(queryByTestId('home-search-add-custom')).toBeNull();
    });

    it('never offers the CTA while offline, even with zero results', async () => {
      mockSearch.mockRejectedValue(new NetworkError());
      const { getByTestId, findByTestId, queryByTestId } = await render(<HomeScreen />);
      await fireEvent.press(getByTestId('home-search-scope-all'));
      await fireEvent.changeText(getByTestId('home-search-input'), 'negroni');
      await act(async () => {
        jest.advanceTimersByTime(300);
      });

      await findByTestId('home-search-offline');
      expect(queryByTestId('home-search-add-custom')).toBeNull();
    });
  });

  describe('scan tab hand-off', () => {
    it('switches to the All-products scope when arriving with ?focusSearch=all, consuming the param exactly once', async () => {
      mockParams = { focusSearch: 'all' };
      const { getByTestId, rerender } = await render(<HomeScreen />);

      await waitFor(() =>
        expect(getByTestId('home-search-scope-all').props.accessibilityState?.selected).toBe(true),
      );
      expect(mockRouter.setParams).toHaveBeenCalledTimes(1);
      expect(mockRouter.setParams).toHaveBeenCalledWith({ focusSearch: undefined });
      // The mock actually mutated `mockParams` — a real router would have, too.
      expect(mockParams.focusSearch).toBeUndefined();

      // Re-render (e.g. the tab regaining focus) with the param now cleared:
      // the hand-off must not fire again, or `setParams` would be called a
      // second time.
      await rerender(<HomeScreen />);
      expect(mockRouter.setParams).toHaveBeenCalledTimes(1);
    });

    it('does not re-apply the hand-off when the effect re-runs with the param still "all" (consumedFocusSearch guard)', async () => {
      // Model a router that (a) hasn't cleared `focusSearch` yet when the next
      // render happens, and (b) hands back a new object identity each render —
      // both real possibilities with expo-router, and together they make the
      // hand-off effect's `[focusSearch, router]` deps change on every render
      // while `focusSearch` itself is still `'all'`. Without the
      // `consumedFocusSearch` guard this would silently flip the scope back to
      // "All" even after the user deliberately switched back to "Mine".
      mockParams = { focusSearch: 'all' };
      mockRouterIdentityUnstable = true;
      mockRouter.setParams.mockImplementation(() => {}); // no-op: the param never clears

      const { getByTestId, rerender } = await render(<HomeScreen />);
      await waitFor(() =>
        expect(getByTestId('home-search-scope-all').props.accessibilityState?.selected).toBe(true),
      );
      expect(mockRouter.setParams).toHaveBeenCalledTimes(1);

      await fireEvent.press(getByTestId('home-search-scope-mine'));
      await rerender(<HomeScreen />);

      expect(getByTestId('home-search-scope-mine').props.accessibilityState?.selected).toBe(true);
      expect(mockRouter.setParams).toHaveBeenCalledTimes(1);
    });
  });
});
