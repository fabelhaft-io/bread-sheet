import { USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from '../constants/groupConfig.js';
import { containsControlCharacters } from './controlCharacters.js';

/**
 * TICKET-P6-002 Slice A — `PATCH /api/users/me`'s only editable field today.
 */
export class UserValidationError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'UserValidationError';
  }
}

export interface UserUpdateInput {
  username: string;
}

const UPDATE_KEYS = new Set(['username']);

/**
 * 2–30 chars after trimming, with the cap measured on the RAW string before
 * trimming (same convention as `customProductValidator.ts`'s name check) —
 * a string that is mostly padding around a short real name is rejected
 * outright rather than silently trimmed down to something that looks fine.
 */
export function validateUsername(value: unknown): string {
  if (typeof value !== 'string') {
    throw new UserValidationError('username', 'username must be a string');
  }
  if (value.length > USERNAME_MAX_LENGTH) {
    throw new UserValidationError('username', `username must be at most ${USERNAME_MAX_LENGTH} characters`);
  }
  // fix-cycle-1 F4 — see `controlCharacters.ts`'s docstring: a NUL byte (or
  // any other C0 control character) reaches Postgres as an unexplained 500
  // rather than a clean 400 otherwise.
  if (containsControlCharacters(value)) {
    throw new UserValidationError('username', 'username must not contain control characters');
  }
  const trimmed = value.trim();
  if (trimmed.length < USERNAME_MIN_LENGTH) {
    throw new UserValidationError(
      'username',
      `username must be at least ${USERNAME_MIN_LENGTH} characters`,
    );
  }
  return trimmed;
}

export function validateUserUpdate(body: unknown): UserUpdateInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new UserValidationError('body', 'Request body required');
  }
  const b = body as Record<string, unknown>;
  for (const key of Object.keys(b)) {
    if (!UPDATE_KEYS.has(key)) {
      throw new UserValidationError(key, `Unknown field: ${key}`);
    }
  }
  if (b.username === undefined) {
    throw new UserValidationError('username', 'username is required');
  }
  return { username: validateUsername(b.username) };
}
