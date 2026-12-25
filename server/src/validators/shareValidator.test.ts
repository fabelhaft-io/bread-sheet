import { describe, it, expect } from 'vitest';
import {
  ShareValidationError,
  validateShareSettings,
  validateOptionalShareSettings,
  validateBulkShare,
} from './shareValidator.js';
import {
  MAX_AUTO_SHARE_CATEGORIES,
  MAX_BULK_SHARE_CATEGORIES,
  MAX_BULK_SHARE_RATING_IDS,
} from '../constants/shareConfig.js';

const CAT_1 = '11111111-1111-4111-8111-111111111111';
const CAT_2 = '22222222-2222-4222-8222-222222222222';
const RATING_1 = '33333333-3333-4333-8333-333333333333';
const RATING_2 = '44444444-4444-4444-8444-444444444444';

function uuidList(n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const hex = (i + 1).toString(16).padStart(12, '0');
    return `aaaaaaaa-aaaa-4aaa-8aaa-${hex}`;
  });
}

describe('validateShareSettings', () => {
  it('rejects a non-object body', () => {
    expect(() => validateShareSettings(null)).toThrow(ShareValidationError);
    expect(() => validateShareSettings([])).toThrow(ShareValidationError);
  });

  it('rejects an unknown key, not silently dropping it', () => {
    expect(() => validateShareSettings({ autoShare: 'NONE', extra: 'x' })).toThrow(ShareValidationError);
  });

  it('rejects a bogus autoShare value', () => {
    expect(() => validateShareSettings({ autoShare: 'EVERYONE' })).toThrow(ShareValidationError);
  });

  it('accepts NONE with no autoShareCategories', () => {
    expect(validateShareSettings({ autoShare: 'NONE' })).toEqual({
      autoShare: 'NONE',
      autoShareCategories: [],
    });
  });

  it('accepts ALL with no autoShareCategories', () => {
    expect(validateShareSettings({ autoShare: 'ALL' })).toEqual({
      autoShare: 'ALL',
      autoShareCategories: [],
    });
  });

  it('rejects CATEGORIES with an empty/omitted autoShareCategories', () => {
    expect(() => validateShareSettings({ autoShare: 'CATEGORIES' })).toThrow(ShareValidationError);
    expect(() => validateShareSettings({ autoShare: 'CATEGORIES', autoShareCategories: [] })).toThrow(
      ShareValidationError,
    );
  });

  it('rejects NONE/ALL carrying a non-empty autoShareCategories (stale policy guard)', () => {
    expect(() => validateShareSettings({ autoShare: 'NONE', autoShareCategories: [CAT_1] })).toThrow(
      ShareValidationError,
    );
    expect(() => validateShareSettings({ autoShare: 'ALL', autoShareCategories: [CAT_1] })).toThrow(
      ShareValidationError,
    );
  });

  it('accepts CATEGORIES with at least one category id and dedupes', () => {
    expect(
      validateShareSettings({ autoShare: 'CATEGORIES', autoShareCategories: [CAT_1, CAT_1, CAT_2] }),
    ).toEqual({ autoShare: 'CATEGORIES', autoShareCategories: [CAT_1, CAT_2] });
  });

  it('rejects a non-UUID entry in autoShareCategories', () => {
    expect(() =>
      validateShareSettings({ autoShare: 'CATEGORIES', autoShareCategories: ['not-a-uuid'] }),
    ).toThrow(ShareValidationError);
  });

  it('rejects autoShareCategories past the cap', () => {
    const tooMany = uuidList(MAX_AUTO_SHARE_CATEGORIES + 1);
    expect(() =>
      validateShareSettings({ autoShare: 'CATEGORIES', autoShareCategories: tooMany }),
    ).toThrow(ShareValidationError);
  });

  it('accepts exactly the cap', () => {
    const atCap = uuidList(MAX_AUTO_SHARE_CATEGORIES);
    const result = validateShareSettings({ autoShare: 'CATEGORIES', autoShareCategories: atCap });
    expect(result.autoShareCategories).toHaveLength(MAX_AUTO_SHARE_CATEGORIES);
  });
});

describe('validateOptionalShareSettings', () => {
  it('defaults to NONE/[] when both fields are omitted', () => {
    expect(validateOptionalShareSettings({ name: 'Household' })).toEqual({
      autoShare: 'NONE',
      autoShareCategories: [],
    });
  });

  it('validates the founder\'s own settings when provided', () => {
    expect(
      validateOptionalShareSettings({ name: 'Household', autoShare: 'ALL' }),
    ).toEqual({ autoShare: 'ALL', autoShareCategories: [] });
  });

  it('still rejects an invalid autoShare value', () => {
    expect(() => validateOptionalShareSettings({ name: 'Household', autoShare: 'EVERYONE' })).toThrow(
      ShareValidationError,
    );
  });

  it('still enforces the CATEGORIES/autoShareCategories pairing', () => {
    expect(() =>
      validateOptionalShareSettings({ name: 'Household', autoShare: 'CATEGORIES' }),
    ).toThrow(ShareValidationError);
  });
});

describe('validateBulkShare', () => {
  it('rejects an unknown key', () => {
    expect(() => validateBulkShare({ mode: 'ALL', weird: 1 })).toThrow(ShareValidationError);
  });

  it('mode ALL takes neither categories nor ratingIds', () => {
    expect(validateBulkShare({ mode: 'ALL' })).toEqual({ mode: 'ALL' });
    expect(() => validateBulkShare({ mode: 'ALL', categories: [CAT_1] })).toThrow(ShareValidationError);
    expect(() => validateBulkShare({ mode: 'ALL', ratingIds: [RATING_1] })).toThrow(ShareValidationError);
  });

  it('mode CATEGORIES requires a non-empty categories array and rejects ratingIds', () => {
    expect(validateBulkShare({ mode: 'CATEGORIES', categories: [CAT_1, CAT_1] })).toEqual({
      mode: 'CATEGORIES',
      categories: [CAT_1],
    });
    expect(() => validateBulkShare({ mode: 'CATEGORIES', categories: [] })).toThrow(ShareValidationError);
    expect(() => validateBulkShare({ mode: 'CATEGORIES' })).toThrow(ShareValidationError);
    expect(() =>
      validateBulkShare({ mode: 'CATEGORIES', categories: [CAT_1], ratingIds: [RATING_1] }),
    ).toThrow(ShareValidationError);
  });

  it('mode CATEGORIES rejects past the bulk category cap', () => {
    const tooMany = uuidList(MAX_BULK_SHARE_CATEGORIES + 1);
    expect(() => validateBulkShare({ mode: 'CATEGORIES', categories: tooMany })).toThrow(
      ShareValidationError,
    );
  });

  it('mode SELECTED requires a non-empty ratingIds array, dedupes, and rejects categories', () => {
    expect(validateBulkShare({ mode: 'SELECTED', ratingIds: [RATING_1, RATING_2, RATING_1] })).toEqual({
      mode: 'SELECTED',
      ratingIds: [RATING_1, RATING_2],
    });
    expect(() => validateBulkShare({ mode: 'SELECTED', ratingIds: [] })).toThrow(ShareValidationError);
    expect(() => validateBulkShare({ mode: 'SELECTED' })).toThrow(ShareValidationError);
    expect(() =>
      validateBulkShare({ mode: 'SELECTED', ratingIds: [RATING_1], categories: [CAT_1] }),
    ).toThrow(ShareValidationError);
  });

  it('mode SELECTED rejects past the bulk rating-id cap', () => {
    const tooMany = uuidList(MAX_BULK_SHARE_RATING_IDS + 1);
    expect(() => validateBulkShare({ mode: 'SELECTED', ratingIds: tooMany })).toThrow(
      ShareValidationError,
    );
  });

  it('rejects an unrecognised mode', () => {
    expect(() => validateBulkShare({ mode: 'EVERYTHING' })).toThrow(ShareValidationError);
  });
});
