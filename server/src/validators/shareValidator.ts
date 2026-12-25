import { isValidUuid } from './idValidator.js';
import { GroupAutoShare } from '../generated/prisma_client/enums.js';
import {
  MAX_AUTO_SHARE_CATEGORIES,
  MAX_BULK_SHARE_CATEGORIES,
  MAX_BULK_SHARE_RATING_IDS,
} from '../constants/shareConfig.js';

/**
 * TICKET-P6-002 Slice C validators — `autoShare`/`autoShareCategories` (on
 * `POST /api/groups` and `PATCH /api/groups/:id/share-settings`) and the bulk
 * `PUT /api/groups/:id/shares` body. Every body is a strict allowlist, same
 * convention as `groupValidator.ts`/`customProductValidator.ts`: an unknown
 * key is a loud `400`, never a silent no-op.
 */

export class ShareValidationError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'ShareValidationError';
  }
}

const AUTO_SHARE_VALUES = new Set<string>(Object.values(GroupAutoShare));

function asBodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ShareValidationError('body', 'Request body required');
  }
  return body as Record<string, unknown>;
}

function dedupe(values: string[]): string[] {
  return Array.from(new Set(values));
}

function validateUuidArray(
  value: unknown,
  field: string,
  max: number,
): string[] {
  if (!Array.isArray(value)) {
    throw new ShareValidationError(field, `${field} must be an array`);
  }
  if (value.length > max) {
    throw new ShareValidationError(field, `${field} must have at most ${max} entries`);
  }
  for (const v of value) {
    if (!isValidUuid(v)) {
      throw new ShareValidationError(field, `${field} must contain only valid ids`);
    }
  }
  return dedupe(value as string[]);
}

export interface ShareSettingsInput {
  autoShare: GroupAutoShare;
  autoShareCategories: string[];
}

const SHARE_SETTINGS_KEYS = new Set(['autoShare', 'autoShareCategories']);

/**
 * `PATCH /api/groups/:id/share-settings` — both fields required shape-wise,
 * but `autoShareCategories` is meaningful only alongside `CATEGORIES`:
 * required (non-empty) there, and disallowed (must be omitted/empty)
 * otherwise, so a client can't leave a stale category list sitting under a
 * policy that no longer consults it.
 */
export function validateShareSettings(body: unknown): ShareSettingsInput {
  const b = asBodyObject(body);
  for (const key of Object.keys(b)) {
    if (!SHARE_SETTINGS_KEYS.has(key)) {
      throw new ShareValidationError(key, `Unknown field: ${key}`);
    }
  }

  if (typeof b.autoShare !== 'string' || !AUTO_SHARE_VALUES.has(b.autoShare)) {
    throw new ShareValidationError('autoShare', 'autoShare must be one of NONE, ALL, CATEGORIES');
  }
  const autoShare = b.autoShare as GroupAutoShare;

  const autoShareCategories =
    b.autoShareCategories === undefined
      ? []
      : validateUuidArray(b.autoShareCategories, 'autoShareCategories', MAX_AUTO_SHARE_CATEGORIES);

  if (autoShare === GroupAutoShare.CATEGORIES && autoShareCategories.length === 0) {
    throw new ShareValidationError(
      'autoShareCategories',
      'autoShareCategories is required when autoShare is CATEGORIES',
    );
  }
  if (autoShare !== GroupAutoShare.CATEGORIES && autoShareCategories.length > 0) {
    throw new ShareValidationError(
      'autoShareCategories',
      'autoShareCategories is only allowed when autoShare is CATEGORIES',
    );
  }

  return { autoShare, autoShareCategories };
}

/**
 * `POST /api/groups` — the founder's own share settings, folded into the
 * create body. Both fields are optional; omitting both means "NONE, no
 * categories" (today's default for anyone who joins without choosing).
 */
export function validateOptionalShareSettings(body: Record<string, unknown>): ShareSettingsInput {
  if (body.autoShare === undefined && body.autoShareCategories === undefined) {
    return { autoShare: GroupAutoShare.NONE, autoShareCategories: [] };
  }
  return validateShareSettings({
    autoShare: body.autoShare ?? GroupAutoShare.NONE,
    autoShareCategories: body.autoShareCategories,
  });
}

export type BulkShareInput =
  | { mode: 'ALL' }
  | { mode: 'CATEGORIES'; categories: string[] }
  | { mode: 'SELECTED'; ratingIds: string[] };

const BULK_SHARE_KEYS = new Set(['mode', 'categories', 'ratingIds']);

/**
 * `PUT /api/groups/:id/shares` — always additive (it shares ratings INTO the
 * group; it never unshares anything not named by `ratingIds`/`categories` —
 * unsharing is `DELETE /:id/shares/:ratingId`, one rating at a time). Input
 * is capped (`MAX_BULK_SHARE_*`), validated (UUID-shaped) and deduplicated
 * here so the service layer can do one set-based query, never a
 * once-per-rating loop.
 */
export function validateBulkShare(body: unknown): BulkShareInput {
  const b = asBodyObject(body);
  for (const key of Object.keys(b)) {
    if (!BULK_SHARE_KEYS.has(key)) {
      throw new ShareValidationError(key, `Unknown field: ${key}`);
    }
  }

  if (b.mode === 'ALL') {
    if (b.categories !== undefined || b.ratingIds !== undefined) {
      throw new ShareValidationError('body', 'mode "ALL" takes neither categories nor ratingIds');
    }
    return { mode: 'ALL' };
  }

  if (b.mode === 'CATEGORIES') {
    if (b.ratingIds !== undefined) {
      throw new ShareValidationError('body', 'mode "CATEGORIES" takes categories, not ratingIds');
    }
    if (!Array.isArray(b.categories) || b.categories.length === 0) {
      throw new ShareValidationError('categories', 'categories is required for mode "CATEGORIES"');
    }
    const categories = validateUuidArray(b.categories, 'categories', MAX_BULK_SHARE_CATEGORIES);
    return { mode: 'CATEGORIES', categories };
  }

  if (b.mode === 'SELECTED') {
    if (b.categories !== undefined) {
      throw new ShareValidationError('body', 'mode "SELECTED" takes ratingIds, not categories');
    }
    if (!Array.isArray(b.ratingIds) || b.ratingIds.length === 0) {
      throw new ShareValidationError('ratingIds', 'ratingIds is required for mode "SELECTED"');
    }
    const ratingIds = validateUuidArray(b.ratingIds, 'ratingIds', MAX_BULK_SHARE_RATING_IDS);
    return { mode: 'SELECTED', ratingIds };
  }

  throw new ShareValidationError('mode', 'mode must be one of ALL, CATEGORIES, SELECTED');
}
