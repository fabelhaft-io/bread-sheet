import AsyncStorage from '@react-native-async-storage/async-storage';
import { ratingsCache } from '@/lib/offline/caches';
import { enqueueRating, flushOutbox } from '@/lib/offline/outbox';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';
import type { PropsWithChildren } from 'react';
import { OutboxProvider } from '@/hooks/use-outbox';
import React from 'react';
import { act, render, waitFor, fireEvent } from '@testing-library/react-native';
import { Dimensions } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import ProductScreen from './[id]';

function RatingWrapper({ children }: PropsWithChildren) {
  return <GestureHandlerRootView><OutboxProvider>{children}</OutboxProvider></GestureHandlerRootView>;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  __resetOfflineStoreForTests();
  setActiveCacheUser('u1');
});

// ─── Mocks ────────────────────────────────────────────────────────────────────

// Mocks that live inside factory closures need to be declared BEFORE the
// factory captures them. Jest allows `mock`-prefixed variables to be referenced
// from factories, but we still have to ensure the factory's callback uses a
// live reference — that's why these are functions that hand back jest.fn()s
// on first access. The individual jest.fn() instances are memoised module-wide
// so assertions can reach them after the component has called them.

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  dismissTo: jest.fn(),
  setParams: jest.fn(),
};
const mockUseLocalSearchParams = jest.fn(() => ({ id: 'p1' }));
const mockUseSession = jest.fn();

jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  return {
    useLocalSearchParams: () => mockUseLocalSearchParams(),
    useRouter: () => mockRouter,
    // Simulate focusing on mount (no re-focus in unit tests)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run-once mock, deps intentionally empty
    useFocusEffect: (cb: () => unknown) => React.useEffect(() => cb(), []),
  };
});

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

// IMPORTANT: the returned object must be stable across renders — if
// `addRecentProduct` is a new reference on every call, the useEffect
// inside ProductScreen re-runs on every render, which triggers repeated
// state updates that clobber the state we are trying to assert. Memoise
// both the function and the wrapping object inside the factory closure.
jest.mock('@/hooks/use-recent-products', () => {
  const addRecentProduct = jest.fn();
  const value = { addRecentProduct, recentProducts: [] as unknown[] };
  return { useRecentProducts: () => value };
});

// Uses the manual mock in lib/__mocks__/api.ts, which keeps ApiError and
// NetworkError as real classes so the component's `instanceof` checks match
// errors constructed in the tests.
jest.mock('@/lib/api');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ApiError, api } = require('@/lib/api') as typeof import('@/lib/api');
const mockApiGet = api.get as jest.Mock;
const mockApiPost = api.post as jest.Mock;

/**
 * Since P8-002 the screen loads:
 *  - GET /api/products/:id
 *  - GET /api/users/me/ratings — only when this device has no cached copy of
 *    the list; "my rating" is then read out of it by product id. The
 *    per-product `GET /api/ratings/me/:barcode` round trip is gone.
 *  - GET /api/users/me/categories (TICKET-P6-003) — the picker's own-list and
 *    the suggestion-mapping source.
 *
 * Tests that don't care about the existing-rating or category paths use this
 * to stub the product and return an empty rating history and category list.
 */
function mockProductAndNoExistingRating(product: unknown) {
  mockApiGet.mockImplementation((path: string) => {
    if (path === '/api/groups') return Promise.resolve([]);
    if (path.endsWith('/ratings/summary')) return Promise.resolve({ mine: null, global: null, groups: [] });
    if (path.startsWith('/api/users/me/ratings')) return Promise.resolve([]);
    if (path.startsWith('/api/users/me/categories')) return Promise.resolve([]);
    return Promise.resolve(product);
  });
}

/** Build one `/api/users/me/ratings` entry for the given product. */
function ratingEntry(product: { id: string; kind: string; name: string; brand: string | null },
  taste: number, comment: string | null) {
  return {
    id: 'r1',
    score: taste,
    taste,
    comment,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-02T12:00:00.000Z',
    product: { ...product, image: null },
  };
}

describe('ProductScreen — id-based 404', () => {
  beforeEach(() => {
    mockRouter.push.mockClear();
    mockRouter.replace.mockClear();
    mockRouter.back.mockClear();
    mockRouter.dismissTo.mockClear();
    mockApiGet.mockReset();
    mockUseSession.mockReset();
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockUseLocalSearchParams.mockReturnValue({ id: 'p1' });
  });

  // Unlike the gtin resolver's not-found state, an id has no gtin to offer
  // "add this product" against — this is a plain dead end.
  it('renders a plain not-found screen with a "Back to Home" action, no add-product CTA', async () => {
    mockApiGet.mockRejectedValue(new ApiError(404, 'Product not found', {}));
    const { findByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByTestId('product-id-not-found');
    expect(queryByTestId('product-not-found-add')).toBeNull();
    expect(queryByTestId('product-not-found-signup')).toBeNull();

    await fireEvent.press(await findByTestId('product-not-found-home'));
    expect(mockRouter.dismissTo).toHaveBeenCalledWith('/(tabs)');
  });

  it('shows a friendly generic message (not the raw server error, not the not-found UI) on non-404 failures', async () => {
    // Server returns a verbose internal message — the screen must replace it
    // with safe, user-facing copy so we never expose internals on iOS.
    mockApiGet.mockRejectedValue(
      new ApiError(500, 'PrismaClientKnownRequestError: FK constraint Rating_userId_fkey', {}),
    );
    const { findByText, queryByText, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText(/Could not load this product/i);
    expect(queryByText(/Prisma|FK constraint|userId/i)).toBeNull();
    expect(queryByTestId('product-id-not-found')).toBeNull();
  });

  it('renders the product normally on a 2xx response — no regression for known products', async () => {
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Sourdough Loaf',
      brand: 'Artisan',
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
    });
    const { findByText, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    await waitFor(() => expect(queryByTestId('product-id-not-found')).toBeNull());
  });

  it('shows the barcode chip for a PACKAGED product', async () => {
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Sourdough Loaf',
      brand: 'Artisan',
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
    });
    const { findByText, queryByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    expect(queryByText('0000000000001')).toBeTruthy();
  });

  // TICKET-P6-007 produces CUSTOM products (no PackagedProduct row).
  it('renders no barcode chip for a CUSTOM product (no packaged row)', async () => {
    mockUseLocalSearchParams.mockReturnValue({ id: 'p2' });
    mockProductAndNoExistingRating({
      id: 'p2',
      kind: 'CUSTOM',
      name: 'Whisky Sour',
      brand: null,
      image: null,
      description: null,
      packaged: null,
    });
    const { findByText, queryByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Whisky Sour');
    expect(queryByText(/^\d{8,13}$/)).toBeNull();
  });

  it('suppresses the rubber-band bounce on the scroll host (P5-006)', async () => {
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Sourdough Loaf',
      brand: 'Artisan',
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
    });
    const { findByText, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    const scroll = getByTestId('product-screen');
    expect(scroll.props.alwaysBounceVertical).toBe(false);
    expect(scroll.props.overScrollMode).toBe('never');
  });
});

describe('ProductScreen — reviewer banner (P5-002)', () => {
  beforeEach(() => {
    mockRouter.push.mockClear();
    mockApiGet.mockReset();
    mockUseLocalSearchParams.mockReturnValue({ id: 'p1' });
  });

  it('shows the "Needs review" banner for a registered non-submitter on a PENDING_REVIEW product', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'reviewer', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Mystery bread',
      brand: 'Artisan',
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
      unverified: true,
      submittedByUserId: 'someone-else',
    });
    const { findByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    const banner = await findByTestId('review-product-banner');
    await fireEvent.press(banner);
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/(app)/review-product/[id]',
      params: { id: 'p1' },
    });
  });

  it('hides the banner for the submitter of the product', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'submitter', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'My bread',
      brand: null,
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
      unverified: true,
      submittedByUserId: 'submitter',
    });
    const { findByText, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('My bread');
    expect(queryByTestId('review-product-banner')).toBeNull();
  });

  // P5-007: anonymous users see the same banner copy, plus a note in place of
  // the tap affordance. The server omits `submittedByUserId` from their copy of
  // the product, so the "not my own submission" check passes on `undefined`.
  it('shows the banner as a non-interactive note for anonymous users', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'guest', is_anonymous: true } },
      isAnonymous: true,
      isLoading: false,
    });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Mystery bread',
      brand: null,
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
      unverified: true,
    });
    const { findByTestId, getByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    const banner = await findByTestId('review-product-banner');

    // Same title and explanation a registered reviewer reads…
    expect(getByText('Needs review')).toBeTruthy();
    expect(getByText(/added by a user — does it look correct\?/i)).toBeTruthy();
    // …plus the guest note, and no way to reach the reviewer screen.
    expect(getByText('Log in to review this product.')).toBeTruthy();
    expect(banner.props.onPress).toBeUndefined();
    await fireEvent.press(banner);
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('omits the guest note for registered users', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'reviewer', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Mystery bread',
      brand: null,
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
      unverified: true,
      submittedByUserId: 'someone-else',
    });
    const { findByTestId, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByTestId('review-product-banner');
    expect(queryByTestId('review-product-banner-guest-note')).toBeNull();
  });

  it('hides the banner for a VERIFIED product (no unverified flag)', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'reviewer', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Sourdough',
      brand: 'Artisan',
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
    });
    const { findByText, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough');
    expect(queryByTestId('review-product-banner')).toBeNull();
  });
});

describe('ProductScreen — rating submission errors', () => {
  beforeEach(() => {
    setActiveCacheUser('guest');
    mockApiGet.mockReset();
    mockApiPost.mockReset();
    mockUseSession.mockReset();
    mockUseLocalSearchParams.mockReturnValue({ id: 'p1' });
    mockUseSession.mockReturnValue({
      session: { user: { id: 'guest', is_anonymous: true } },
      isAnonymous: true,
      isLoading: false,
    });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Sourdough Loaf',
      brand: 'Artisan',
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
    });
  });

  it('shows photo and rating side by side from 720 dp and keeps the draft when the width changes', async () => {
    const { findByTestId, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    const columns = await findByTestId('product-columns');
    const input = getByTestId('rating-comment-input');
    await fireEvent.changeText(input, 'Still tasting');

    for (const [width, isRow] of [[719, false], [720, true], [412, false]] as const) {
      const window = { width, height: 900, scale: 2, fontScale: 1 };
      await act(() => Dimensions.set({ window, screen: window }));
      if (isRow) expect(columns).toHaveStyle({ flexDirection: 'row' });
      else expect(columns).not.toHaveStyle({ flexDirection: 'row' });
      expect(getByTestId('rating-comment-input')).toBe(input);
      expect(input.props.value).toBe('Still tasting');
    }
  });

  it('saves locally on a retryable 500 without showing the raw server message', async () => {
    mockApiPost.mockRejectedValue(
      new ApiError(
        500,
        'PrismaClientKnownRequestError: Foreign key constraint failed on the field: `Rating_userId_fkey`',
        {},
      ),
    );
    const { findByText, queryByText, getByText, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    // TICKET-P9-015: no accidental 5.0 — a score has to be chosen (the −/+
    // steppers jump straight to 5.0 from the unset state) before Submit is
    // even enabled.
    await fireEvent.press(getByTestId('taste-step-plus'));
    await fireEvent.press(getByText('Submit Rating'));
    await findByText(/Saved on this device/i);
    expect(queryByText(/Prisma|Rating_userId_fkey|Foreign key/i)).toBeNull();
  });

  it('forwards the validator copy on a 400 (server-controlled message is safe to show)', async () => {
    mockApiPost.mockRejectedValue(
      new ApiError(400, 'taste must be between 0 and 10 in 0.5 increments', {}),
    );
    const { findByText, getByText, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    await fireEvent.press(getByTestId('taste-step-plus'));
    await fireEvent.press(getByText('Submit Rating'));
    await findByText(/taste must be between/i);
  });

  it('submits ratings keyed by productId, not barcode', async () => {
    mockApiPost.mockResolvedValue({
      id: 'r1',
      score: 5,
      taste: 5,
      comment: null,
      createdAt: new Date().toISOString(),
      product: { id: 'p1', kind: 'PACKAGED', name: 'Sourdough Loaf', brand: 'Artisan', image: null },
    });
    const { findByText, getByText, getByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    await fireEvent.press(getByTestId('taste-step-plus'));
    await fireEvent.press(getByText('Submit Rating'));
    await findByText(/Rating Submitted!/i);
    expect(mockApiPost).toHaveBeenCalledWith('/api/ratings', {
      productId: 'p1',
      taste: 5,
      comment: undefined,
    }, { expectedUserId: 'guest' });
  });

  it('disables Submit with a visible hint until a score is chosen (TICKET-P9-015)', async () => {
    const { findByText, getByText, getByTestId, queryByText } = await render(<ProductScreen />, {
      wrapper: RatingWrapper,
    });
    await findByText('Sourdough Loaf');
    expect(getByText('–')).toBeTruthy();
    expect(getByText('Choose a score first')).toBeTruthy();
    const submit = getByTestId('rating-submit-button');
    expect(submit.props.accessibilityState?.disabled).toBe(true);

    await fireEvent.press(getByTestId('taste-step-plus'));

    expect(queryByText('Choose a score first')).toBeNull();
    expect(getByText('5.0')).toBeTruthy();
    expect(submit.props.accessibilityState?.disabled).toBeFalsy();
  });

  it('treats 0 as a chosen score, not as "not chosen" (TICKET-P9-015)', async () => {
    mockApiPost.mockResolvedValue(ratingEntry({ id: 'p1', kind: 'PACKAGED', name: 'Sourdough Loaf', brand: 'Artisan' }, 0, null));
    const { findByText, getByText, getByTestId, getByLabelText } = await render(<ProductScreen />, {
      wrapper: RatingWrapper,
    });
    await findByText('Sourdough Loaf');
    const spoken = () => getByLabelText('Taste score').props.accessibilityValue.text;
    expect(spoken()).toBe('Not chosen');

    for (let i = 0; i < 11; i++) await fireEvent.press(getByTestId('taste-step-minus'));
    expect(getByText('0.0')).toBeTruthy();
    expect(spoken()).toBe('0.0 out of 10');

    await fireEvent.press(getByText('Submit Rating'));
    await findByText('You gave it a 0.0/10 for taste.');
    expect(mockApiPost).toHaveBeenCalledWith('/api/ratings', expect.objectContaining({ taste: 0 }), { expectedUserId: 'guest' });
  });
});

describe('ProductScreen — existing rating pre-fill', () => {
  const PRODUCT = {
    id: 'p1',
    kind: 'PACKAGED' as const,
    name: 'Sourdough Loaf',
    brand: 'Artisan',
    image: null,
    description: null,
    packaged: { gtin: '0000000000001' },
  };

  beforeEach(() => {
    mockApiGet.mockReset();
    mockApiPost.mockReset();
    mockUseSession.mockReset();
    mockUseLocalSearchParams.mockReturnValue({ id: 'p1' });
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
  });

  it('pre-populates the slider and comment from the user’s existing rating and shows "Update Rating"', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/api/groups') return Promise.resolve([]);
      if (path.endsWith('/ratings/summary')) return Promise.resolve({ mine: null, global: null, groups: [] });
      if (path.startsWith('/api/users/me/ratings')) {
        return Promise.resolve([ratingEntry(PRODUCT, 8, 'Solid loaf')]);
      }
      if (path.startsWith('/api/users/me/categories')) return Promise.resolve([]);
      return Promise.resolve(PRODUCT);
    });

    const { findByText, queryByText, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });

    await findByText('Sourdough Loaf');
    // Submit-button copy reflects the update intent
    const edit = await findByText('Update my rating');
    expect(queryByTestId('rating-comment-input')).toBeNull();
    expect(await findByText('Solid loaf')).toBeTruthy();
    expect(await findByText(`Updated ${new Date('2026-07-02T12:00:00.000Z').toLocaleDateString()}`)).toBeTruthy();
    await fireEvent.press(edit);
    await findByText('Update Rating');
    expect(await findByText('Solid loaf')).toBeTruthy();
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(queryByText('Submit Rating')).toBeNull();
    // Slider badge shows the pre-filled score (one decimal place for whole numbers)
    expect(queryByText('Choose a score first')).toBeNull();
  });

  it('waits for a fast cold summary rather than flashing the editor', async () => {
    let answer: (value: unknown) => void = () => {};
    mockProductAndNoExistingRating(PRODUCT);
    const getOther = mockApiGet.getMockImplementation()!;
    mockApiGet.mockImplementation((path: string) => path.endsWith('/ratings/summary')
      ? new Promise((resolve) => (answer = resolve)) : getOther(path));
    const screen = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await screen.findByText(PRODUCT.name);
    expect(screen.queryByTestId('rating-submit-button')).toBeNull();
    await act(async () => answer({ mine: null, global: { average: 7.2 },
      groups: [{ id: 'g1', name: 'Household', average: 8.3, count: 1 }] }));
    await screen.findByText('Rate this product');
    expect(screen.queryByTestId('rating-submit-button')).toBeNull();
    expect(screen.getByText('8.5')).toBeTruthy();
    expect(screen.getByText('Everyone')).toBeTruthy();
    expect(screen.getByText('7.0')).toBeTruthy();
  });

  it('never replaces a score or comment entered before the existing rating arrived', async () => {
    let answerSummary: (value: unknown) => void = () => {};
    let answer: (value: unknown) => void = () => {};
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/api/groups') return Promise.resolve([]);
      if (path.endsWith('/ratings/summary')) return new Promise((resolve) => (answerSummary = resolve));
      if (path.startsWith('/api/users/me/ratings')) return new Promise((resolve) => (answer = resolve));
      if (path.startsWith('/api/users/me/categories')) return Promise.resolve([]);
      return Promise.resolve(PRODUCT);
    });
    const { findByText, getByText, getByTestId, findByTestId } = await render(<ProductScreen />, {
      wrapper: RatingWrapper,
    });
    await findByText('Sourdough Loaf');
    await fireEvent.press(await findByTestId('taste-step-plus', {}, { timeout: 2000 }));
    await fireEvent.changeText(getByTestId('rating-comment-input'), 'My new note');

    await act(async () => {
      answerSummary({ mine: null, global: null, groups: [{ id: 'g1', name: 'Household', average: 8, count: 1 }] });
      answer([ratingEntry(PRODUCT, 8, 'Solid loaf')]);
    });
    await findByText('Update Rating');
    expect(getByText('5.0')).toBeTruthy();
    expect(getByTestId('rating-comment-input').props.value).toBe('My new note');
  });

  it('prefills the synced score when a cold GET arrives after the queued write', async () => {
    const saved = ratingEntry(PRODUCT, 8, null);
    let finishGet: ((entries: unknown[]) => void) | undefined;
    const getRatings = jest.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finishGet = resolve; }))
      .mockResolvedValue([saved]);
    mockProductAndNoExistingRating(PRODUCT);
    const getOther = mockApiGet.getMockImplementation()!;
    mockApiGet.mockImplementation((path: string) =>
      path === '/api/users/me/ratings' ? getRatings() : getOther(path));
    const { findByText, queryByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await waitFor(() => expect(finishGet).toBeDefined());

    mockApiPost.mockResolvedValue(saved);
    await act(async () => {
      await enqueueRating({ productId: PRODUCT.id, taste: 8, comment: null });
      expect((await flushOutbox()).remaining).toEqual([]);
    });
    expect(await ratingsCache.read()).toEqual([saved]);

    await act(async () => { finishGet!([ratingEntry(PRODUCT, 5, null)]); });
    expect(getRatings).toHaveBeenCalledTimes(3);
    await findByText('8.0');
    expect(queryByText('5.0')).toBeNull();
    expect(await ratingsCache.read()).toEqual([saved]);
  });

  it('shows the "Submit Rating" button when the user has no existing rating', async () => {
    mockProductAndNoExistingRating(PRODUCT);
    const { findByText, findByTestId, queryByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await fireEvent.press(await findByTestId('taste-step-plus'));
    await findByText('Submit Rating');
    expect(queryByText('Update Rating')).toBeNull();
  });

  it('shows "Rating Updated!" on the success screen after re-rating', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/api/groups') return Promise.resolve([]);
      if (path.endsWith('/ratings/summary')) return Promise.resolve({ mine: null, global: null, groups: [] });
      if (path.startsWith('/api/users/me/ratings')) {
        return Promise.resolve([ratingEntry(PRODUCT, 6, null)]);
      }
      if (path.startsWith('/api/users/me/categories')) return Promise.resolve([]);
      return Promise.resolve(PRODUCT);
    });
    mockApiPost.mockResolvedValue(ratingEntry(PRODUCT, 6, null));

    const { findByText, getByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await fireEvent.press(await findByText('Update my rating'));
    await fireEvent.press(getByText('Update Rating'));
    await findByText(/Rating Updated!/i);
  });

  it('never issues the per-product /api/ratings/me/:id lookup (P8-002)', async () => {
    mockProductAndNoExistingRating(PRODUCT);
    const { findByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Choose a score first');
    const meCalls = mockApiGet.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].startsWith('/api/ratings/me/'),
    );
    expect(meCalls).toHaveLength(0);
  });

  it('pre-fills an anonymous user’s own previous rating (P8-003)', async () => {
    setActiveCacheUser('guest');
    mockUseSession.mockReturnValue({
      session: { user: { id: 'guest', is_anonymous: true } },
      isAnonymous: true,
      isLoading: false,
    });
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/api/groups') return Promise.resolve([]);
      if (path.endsWith('/ratings/summary')) return Promise.resolve({ mine: null, global: null, groups: [] });
      if (path.startsWith('/api/users/me/ratings')) {
        return Promise.resolve([ratingEntry(PRODUCT, 7, null)]);
      }
      if (path.startsWith('/api/users/me/categories')) return Promise.resolve([]);
      return Promise.resolve(PRODUCT);
    });

    const { findByText } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Update my rating');
    await findByText('7.0');
  });
});

/**
 * The way out of the success card.
 *
 * The card is a state of this screen, not a route, so `router.back()` sent the
 * user wherever they entered from — after a scan, the camera still pointed at
 * the barcode they had just rated, which scanned it again and dropped them
 * right back on the rating form. The exit has to be an explicit destination.
 */
describe('ProductScreen — leaving the success card', () => {
  const PRODUCT = {
    id: 'p1',
    kind: 'PACKAGED' as const,
    name: 'Sourdough Loaf',
    brand: 'Artisan',
    image: null,
    description: null,
    packaged: { gtin: '0000000000001' },
  };

  beforeEach(() => {
    mockApiGet.mockReset();
    mockApiPost.mockReset();
    mockUseSession.mockReset();
    mockUseLocalSearchParams.mockReturnValue({ id: 'p1' });
    // The router mock is module-level: without this, one test's navigation is
    // still on record in the next one.
    mockRouter.dismissTo.mockClear();
    mockRouter.back.mockClear();
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
    mockProductAndNoExistingRating(PRODUCT);
    let saved: ReturnType<typeof ratingEntry> | null = null;
    const getOther = mockApiGet.getMockImplementation()!;
    mockApiGet.mockImplementation((path: string) => path === '/api/users/me/ratings'
      ? Promise.resolve(saved ? [saved] : []) : getOther(path));
    mockApiPost.mockImplementation(async (_path, { taste, comment }) => {
      saved = ratingEntry(PRODUCT, taste, comment ?? null);
      return saved;
    });
  });

  async function submitRating() {
    const view = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await view.findByText('Sourdough Loaf');
    // TICKET-P9-015: no accidental 5.0 — choose a score first.
    await fireEvent.press(view.getByTestId('taste-step-plus'));
    await fireEvent.press(view.getByText('Submit Rating'));
    await view.findByTestId('rating-submitted');
    return view;
  }

  it('sends the user to the Home tab instead of popping back to the scanner', async () => {
    const { getByTestId } = await submitRating();

    await fireEvent.press(getByTestId('rating-submitted-home'));

    expect(mockRouter.dismissTo).toHaveBeenCalledWith('/(tabs)');
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('offers a way back to the product itself, which returns the overview', async () => {
    const { getByTestId, findByTestId, queryByTestId, getByText } = await submitRating();

    await fireEvent.press(getByTestId('rating-submitted-back-to-product'));

    await findByTestId('product-ratings-summary');
    expect(getByText('5.0')).toBeTruthy();
    expect(queryByTestId('rating-submit-button')).toBeNull();
    expect(queryByTestId('rating-submitted')).toBeNull();
    expect(mockRouter.dismissTo).not.toHaveBeenCalled();
  });

  it('retires the success card when the screen is left, so it cannot come back stale', async () => {
    const { unmount } = await submitRating();

    // The focus-effect cleanup runs on blur as well as unmount; the mocked
    // `useFocusEffect` exposes it as the effect cleanup, so unmounting is how a
    // unit test reaches it. It must not throw, and re-rendering the screen has
    // to land on the overview.
    await unmount();

    const { findByText, queryByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    await findByText('Sourdough Loaf');
    expect(queryByTestId('rating-submitted')).toBeNull();
  });
});

// TICKET-P6-007: creating a custom product navigates here with `?focusRating=1`
// so the rating control is ready to use immediately.
describe('ProductScreen — focusRating hand-off (TICKET-P6-007)', () => {
  beforeEach(() => {
    mockRouter.push.mockClear();
    mockRouter.replace.mockClear();
    mockRouter.back.mockClear();
    mockRouter.dismissTo.mockClear();
    mockRouter.setParams.mockReset();
    mockApiGet.mockReset();
    mockUseSession.mockReset();
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', is_anonymous: false } },
      isAnonymous: false,
      isLoading: false,
    });
  });

  it('auto-focuses the comment field and clears the param exactly once', async () => {
    // `setParams` mutates the same object `useLocalSearchParams` reads back —
    // a mock that just recorded the call, leaving the param frozen at '1',
    // would pass this test even if the screen never actually cleared it.
    let params: { id: string; focusRating?: string } = { id: 'p1', focusRating: '1' };
    mockUseLocalSearchParams.mockImplementation(() => params);
    mockRouter.setParams.mockImplementation((updates: Record<string, string | undefined>) => {
      params = { ...params, ...updates };
    });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'CUSTOM',
      name: 'Negroni',
      brand: null,
      image: null,
      description: null,
      packaged: null,
    });

    const { findByTestId, rerender } = await render(<ProductScreen />, {
      wrapper: RatingWrapper,
    });
    const commentInput = await findByTestId('rating-comment-input');
    expect(commentInput.props.autoFocus).toBe(true);
    expect(mockRouter.setParams).toHaveBeenCalledTimes(1);
    expect(mockRouter.setParams).toHaveBeenCalledWith({ focusRating: undefined });
    expect(params.focusRating).toBeUndefined();

    // Re-rendering (e.g. the screen re-focusing) with the param now cleared
    // must not call setParams again.
    await rerender(<ProductScreen />);
    expect(mockRouter.setParams).toHaveBeenCalledTimes(1);
  });

  it('does not auto-focus the comment field when there is no focusRating param', async () => {
    mockUseLocalSearchParams.mockReturnValue({ id: 'p1' });
    mockProductAndNoExistingRating({
      id: 'p1',
      kind: 'PACKAGED',
      name: 'Sourdough Loaf',
      brand: null,
      image: null,
      description: null,
      packaged: { gtin: '0000000000001' },
    });

    const { findByTestId } = await render(<ProductScreen />, { wrapper: RatingWrapper });
    const commentInput = await findByTestId('rating-comment-input');
    expect(commentInput.props.autoFocus).toBe(false);
    expect(mockRouter.setParams).not.toHaveBeenCalled();
  });
});
