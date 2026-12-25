import {
  GROUP_NAME_MAX_LENGTH,
  GROUP_NAME_MIN_LENGTH,
} from '../constants/groupConfig.js';
import { containsControlCharacters } from './controlCharacters.js';
import { normalizeInviteCode } from '../services/inviteCode.js';
import { validateOptionalShareSettings, type ShareSettingsInput } from './shareValidator.js';

/**
 * TICKET-P6-002 Slice A/C validators for `/api/groups`. Every body is a
 * strict allowlist, not a subset check: an unknown key is rejected with
 * `400`, not silently dropped. This mirrors `customProductValidator.ts`'s
 * `PackagedFieldNotAllowedError` pattern exactly (same reasoning: a field
 * that looks accepted but is quietly ignored is worse than a loud 400).
 * `autoShare`/`autoShareCategories` (Slice C, `POST /api/groups` only) are
 * delegated to `shareValidator.ts#validateOptionalShareSettings` so there is
 * one definition of what a valid share-settings pair looks like.
 */

export class GroupValidationError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'GroupValidationError';
  }
}

/** Raw cap == max, measured BEFORE trimming — see groupConfig.ts's docstring. */
const MAX_RAW_NAME_LENGTH = GROUP_NAME_MAX_LENGTH;

function assertNoUnknownKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new GroupValidationError(key, `Unknown field: ${key}`);
    }
  }
}

function asBodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GroupValidationError('body', 'Request body required');
  }
  return body as Record<string, unknown>;
}

/** 1–40 raw chars, trimmed to a non-empty name — same shape rule for create and rename. */
export function validateGroupName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new GroupValidationError('name', 'name must be a string');
  }
  if (value.length > MAX_RAW_NAME_LENGTH) {
    throw new GroupValidationError('name', `name must be at most ${GROUP_NAME_MAX_LENGTH} characters`);
  }
  // fix-cycle-1 F4 — checked on the raw string before trimming, since a NUL
  // byte (or any other C0 control character) reaches Postgres as an
  // unexplained 500 rather than a clean 400 (`text` columns can't store
  // U+0000 at all).
  if (containsControlCharacters(value)) {
    throw new GroupValidationError('name', 'name must not contain control characters');
  }
  const trimmed = value.trim();
  if (trimmed.length < GROUP_NAME_MIN_LENGTH) {
    throw new GroupValidationError('name', 'name is required');
  }
  return trimmed;
}

export interface GroupCreateInput extends ShareSettingsInput {
  name: string;
}

const CREATE_KEYS = new Set(['name', 'autoShare', 'autoShareCategories']);

// `{ name, autoShare?, autoShareCategories? }` — the founder's own share
// settings for the group they are about to create (Slice C). Omitting both
// share fields defaults to `NONE`/`[]`, same as anyone who joins without
// choosing.
export function validateGroupCreate(body: unknown): GroupCreateInput {
  const b = asBodyObject(body);
  assertNoUnknownKeys(b, CREATE_KEYS);
  const name = validateGroupName(b.name);
  const shareSettings = validateOptionalShareSettings(b);
  return { name, ...shareSettings };
}

export interface GroupRenameInput {
  name: string;
}

const RENAME_KEYS = new Set(['name']);

export function validateGroupRename(body: unknown): GroupRenameInput {
  const b = asBodyObject(body);
  assertNoUnknownKeys(b, RENAME_KEYS);
  return { name: validateGroupName(b.name) };
}

export interface GroupJoinInput {
  code: string;
}

const JOIN_KEYS = new Set(['code']);

// Raw cap well above any real code (8 chars + normalisation noise) and well
// below anything that could cost meaningful CPU to process — this body is
// capped before `normalizeInviteCode`'s regex ever sees it.
const MAX_RAW_JOIN_CODE_LENGTH = 64;

export function validateGroupJoin(body: unknown): GroupJoinInput {
  const b = asBodyObject(body);
  assertNoUnknownKeys(b, JOIN_KEYS);
  const { code } = b;
  if (typeof code !== 'string' || code.length === 0) {
    throw new GroupValidationError('code', 'code is required');
  }
  if (code.length > MAX_RAW_JOIN_CODE_LENGTH) {
    throw new GroupValidationError('code', 'code is too long');
  }
  // fix-cycle-1 F7 — `code.length === 0` above only catches an empty RAW
  // string; something like `"  --  "` is non-empty raw but normalises
  // (`normalizeInviteCode`, stripping spaces/dashes) to `''`, which used to
  // reach `Group.findUnique({ where: { code: '' } })` before 404ing — a
  // pointless query for an input that was never going to match anything.
  if (normalizeInviteCode(code).length === 0) {
    throw new GroupValidationError('code', 'code is required');
  }
  return { code };
}

export type GroupRoleValue = 'ADMIN' | 'MEMBER';

export interface GroupRoleChangeInput {
  role: GroupRoleValue;
}

const ROLE_CHANGE_KEYS = new Set(['role']);

export function validateGroupRoleChange(body: unknown): GroupRoleChangeInput {
  const b = asBodyObject(body);
  assertNoUnknownKeys(b, ROLE_CHANGE_KEYS);
  const { role } = b;
  if (role !== 'ADMIN' && role !== 'MEMBER') {
    throw new GroupValidationError('role', 'role must be "ADMIN" or "MEMBER"');
  }
  return { role };
}
