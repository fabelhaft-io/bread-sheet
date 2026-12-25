import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react-native';

import EditProductScreen from './[id]';

// ─── Shared mocks (same conventions as add-product.test.tsx) ────────────────

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
};
const mockUseLocalSearchParams = jest.fn(() => ({ id: 'p1' }));
const mockUseSession = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockUseLocalSearchParams(),
}));

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

jest.mock('@/lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest
        .fn()
        .mockResolvedValue({ data: { session: { access_token: 'tok' } } }),
    },
  },
}));

jest.mock('@/lib/api');

jest.mock('@/features/products/api', () => ({
  getProduct: jest.fn(),
  correctProduct: jest.fn(),
  proposeProductEdit: jest.fn(),
  uploadProductImage: jest
    .fn()
    .mockResolvedValue({ imageKey: 'processed/mock-uuid.jpg', name: null, brand: null, genericName: null }),
}));

jest.mock('@/features/products/image-picker', () => ({
  captureImage: jest.fn().mockResolvedValue({ uri: 'file:///tmp/photo.jpg' }),
}));

jest.mock('@/features/products/image-processing', () => ({
  processCaptureForUpload: jest
    .fn()
    .mockResolvedValue({ uri: 'file:///tmp/processed.jpg', size: 1024 }),
  ImageTooLargeError: class ImageTooLargeError extends Error {},
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ApiError } = require('@/lib/api') as typeof import('@/lib/api');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const productsApi = require('@/features/products/api');
const mockGetProduct = productsApi.getProduct as jest.Mock;
const mockCorrectProduct = productsApi.correctProduct as jest.Mock;
const mockProposeEdit = productsApi.proposeProductEdit as jest.Mock;

const VERIFIED_PRODUCT = {
  id: 'p1',
  kind: 'PACKAGED',
  name: 'Sourdough Loaf',
  brand: 'Artisan',
  image: null,
  description: null,
  status: 'VERIFIED',
  unverified: false,
  packaged: {
    gtin: '0000000000001',
    genericName: 'Bread',
    energyKcal: 250,
    fat: 3.5,
    saturatedFat: 1.2,
    carbohydrates: 45,
    sugars: 5,
    protein: 8,
    salt: 1.2,
    servingSize: '50g',
    ingredients: 'Flour, water, salt',
  },
};

// TICKET-P6-014 (P6-007 follow-up 7): a CUSTOM product has no PackagedProduct
// row (`packaged: null`), so the edit screen must not render any packaged-only
// field for it — the server 400s on their presence in a CUSTOM payload.
const CUSTOM_PRODUCT = {
  id: 'p2',
  kind: 'CUSTOM',
  name: 'Negroni',
  brand: null,
  image: null,
  description: null,
  status: 'PENDING_REVIEW',
  unverified: true,
  packaged: null,
};

/**
 * Every testID that only a PACKAGED product may render on this screen: the
 * read-only barcode plus all label/nutrition fields. A CUSTOM product
 * (`packaged: null`) must show none of them — name and photo only (ADR 0006).
 */
const PACKAGED_ONLY_FIELD_TEST_IDS = [
  'field-barcode',
  'field-brand',
  'field-genericName',
  'field-energyKcal',
  'field-fat',
  'field-saturatedFat',
  'field-carbohydrates',
  'field-sugars',
  'field-protein',
  'field-salt',
  'field-servingSize',
  'field-ingredients',
] as const;

function signIn(anonymous = false) {
  mockUseSession.mockReturnValue({
    session: { user: { id: 'u1', is_anonymous: anonymous } },
    isAnonymous: anonymous,
    isLoading: false,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  signIn();
  mockGetProduct.mockResolvedValue(VERIFIED_PRODUCT);
});

describe('EditProductScreen — access control', () => {
  it('shows the signup gate for anonymous users and never fetches the product', async () => {
    signIn(true);
    const { findByTestId } = await render(<EditProductScreen />);
    await findByTestId('edit-product-anon-gate');
    expect(mockGetProduct).not.toHaveBeenCalled();
  });
});

describe('EditProductScreen — pre-population & unchanged submits', () => {
  it('pre-fills every field from the current product values', async () => {
    const { findByTestId } = await render(<EditProductScreen />);
    expect((await findByTestId('field-name')).props.value).toBe('Sourdough Loaf');
    expect((await findByTestId('field-brand')).props.value).toBe('Artisan');
    expect((await findByTestId('field-energyKcal')).props.value).toBe('250');
    expect((await findByTestId('field-ingredients')).props.value).toBe('Flour, water, salt');
  });

  it('suppresses the rubber-band bounce on the scroll host (P5-006)', async () => {
    const { findByTestId } = await render(<EditProductScreen />);
    const scroll = await findByTestId('edit-product-screen');
    expect(scroll.props.alwaysBounceVertical).toBe(false);
    expect(scroll.props.overScrollMode).toBe('never');
  });

  it('renders the barcode read-only, sourced from product.packaged.gtin', async () => {
    const { findByTestId } = await render(<EditProductScreen />);
    const barcodeField = await findByTestId('field-barcode');
    expect(barcodeField.props.editable).toBe(false);
    expect(barcodeField.props.value).toBe('0000000000001');
  });

  it('disables submit while nothing changed and shows the hint', async () => {
    const { findByTestId } = await render(<EditProductScreen />);
    const submit = await findByTestId('submit-edit');
    expect(submit.props.accessibilityState?.disabled).toBe(true);
    await findByTestId('no-changes-hint');
    await fireEvent.press(submit);
    expect(mockProposeEdit).not.toHaveBeenCalled();
    expect(mockCorrectProduct).not.toHaveBeenCalled();
  });
});

describe('EditProductScreen — VERIFIED proposal path', () => {
  it('sends only the changed fields to proposeProductEdit', async () => {
    mockProposeEdit.mockResolvedValue({ editId: 'e1', productId: 'p1', status: 'PENDING' });
    const { findByTestId } = await render(<EditProductScreen />);

    await fireEvent.changeText(await findByTestId('field-name'), 'Sourdough Boule');
    await fireEvent.changeText(await findByTestId('field-salt'), '1.5');
    await fireEvent.press(await findByTestId('submit-edit'));

    await waitFor(() =>
      expect(mockProposeEdit).toHaveBeenCalledWith('p1', {
        name: 'Sourdough Boule',
        salt: 1.5,
      }),
    );
    expect(mockCorrectProduct).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith({
      pathname: '/(app)/product/[id]',
      params: { id: 'p1' },
    });
  });

  it('surfaces the 409 edit_pending conflict inline', async () => {
    mockProposeEdit.mockRejectedValue(new ApiError(409, 'edit_pending', { error: 'edit_pending' }));
    const { findByTestId, findByText } = await render(<EditProductScreen />);

    await fireEvent.changeText(await findByTestId('field-name'), 'Sourdough Boule');
    await fireEvent.press(await findByTestId('submit-edit'));

    await findByText(/already under review/i);
  });

  it('blocks submit-side validation errors (bad number) client-side', async () => {
    const { findByTestId } = await render(<EditProductScreen />);

    await fireEvent.changeText(await findByTestId('field-energyKcal'), 'lots');
    await fireEvent.press(await findByTestId('submit-edit'));

    await findByTestId('field-energyKcal-error');
    expect(mockProposeEdit).not.toHaveBeenCalled();
  });
});

describe('EditProductScreen — PENDING_REVIEW correction path', () => {
  beforeEach(() => {
    mockGetProduct.mockResolvedValue({
      ...VERIFIED_PRODUCT,
      status: 'PENDING_REVIEW',
      unverified: true,
    });
  });

  it('labels the intent and PATCHes the full payload via correctProduct', async () => {
    mockCorrectProduct.mockResolvedValue({ id: 'p1', status: 'PENDING_REVIEW' });
    const { findByTestId, findByText } = await render(<EditProductScreen />);

    await findByText('Correct this submission');
    await fireEvent.changeText(await findByTestId('field-name'), 'Fixed Name');
    await fireEvent.press(await findByTestId('submit-edit'));

    await waitFor(() => expect(mockCorrectProduct).toHaveBeenCalled());
    const [id, payload] = mockCorrectProduct.mock.calls[0];
    expect(id).toBe('p1');
    // Full payload — unchanged fields are included on the correction path.
    expect(payload).toMatchObject({
      name: 'Fixed Name',
      brand: 'Artisan',
      energyKcal: 250,
    });
    // Photo untouched -> no productImageKey in the payload.
    expect('productImageKey' in payload).toBe(false);
    expect(mockProposeEdit).not.toHaveBeenCalled();
  });
});

// TICKET-P6-014 (P6-007 follow-up 7): the rendered half of the
// "hide packaged-only fields for a CUSTOM product" criterion. `edit-form.ts`'s
// helpers were covered; these tests are what fail if the screen ever renders a
// label/barcode field for a CUSTOM product again.
describe('EditProductScreen — CUSTOM products hide packaged-only fields', () => {
  it('renders no packaged-only field for a CUSTOM product', async () => {
    mockGetProduct.mockResolvedValue(CUSTOM_PRODUCT);
    const { findByTestId, queryByTestId } = await render(<EditProductScreen />);

    // Wait for the form itself before asserting absence — `queryByTestId` is
    // also null while the product is still loading, so without this the
    // absence assertions would pass vacuously.
    expect((await findByTestId('field-name')).props.value).toBe('Negroni');

    for (const testId of PACKAGED_ONLY_FIELD_TEST_IDS) {
      expect(queryByTestId(testId)).toBeNull();
    }
  });

  it('control: renders every packaged-only field for a PACKAGED product', async () => {
    // `VERIFIED_PRODUCT` (the top-level beforeEach default) is PACKAGED.
    const { findByTestId } = await render(<EditProductScreen />);
    await findByTestId('field-name');

    for (const testId of PACKAGED_ONLY_FIELD_TEST_IDS) {
      await findByTestId(testId);
    }
  });
});
