/**
 * Client-side mirrors of `server/src/validators/groupValidator.ts` and
 * `services/inviteCode.ts#normalizeInviteCode` (TICKET-P6-002 Slice A) — so
 * the app never sends a request it already knows the server will `400`, and
 * a typed code renders the same way whether the user typed upper, lower,
 * mixed case, spaces or dashes.
 */

/** Raw cap == max, measured BEFORE trimming — mirrors `GROUP_NAME_MAX_LENGTH`. */
export const GROUP_NAME_MAX_RAW_CHARS = 40;
export const GROUP_NAME_MIN_LENGTH = 1;

export type GroupNameValidation =
  | { valid: true; name: string }
  | { valid: false; message: string };

/** 1–40 raw chars, trimmed to a non-empty name — used for both create and rename. */
export function validateGroupName(raw: string): GroupNameValidation {
  if (raw.length > GROUP_NAME_MAX_RAW_CHARS) {
    return { valid: false, message: `Name must be ${GROUP_NAME_MAX_RAW_CHARS} characters or fewer.` };
  }
  const name = raw.trim();
  if (name.length < GROUP_NAME_MIN_LENGTH) {
    return { valid: false, message: 'Name is required.' };
  }
  return { valid: true, name };
}

/** Mirrors `USERNAME_MIN_LENGTH`/`USERNAME_MAX_LENGTH` — the display-name gate. */
export const USERNAME_MIN_LENGTH = 2;
export const USERNAME_MAX_LENGTH = 30;

export type UsernameValidation =
  | { valid: true; username: string }
  | { valid: false; message: string };

export function validateUsername(raw: string): UsernameValidation {
  if (raw.length > USERNAME_MAX_LENGTH) {
    return { valid: false, message: `Name must be ${USERNAME_MAX_LENGTH} characters or fewer.` };
  }
  const username = raw.trim();
  if (username.length < USERNAME_MIN_LENGTH) {
    return { valid: false, message: `Name must be at least ${USERNAME_MIN_LENGTH} characters.` };
  }
  return { valid: true, username };
}

/** Same unambiguous alphabet the server generates from — for display/formatting only. */
export const INVITE_CODE_LENGTH = 8;

/** Raw cap matching `MAX_RAW_JOIN_CODE_LENGTH` — capped before normalising, same reasoning. */
const MAX_RAW_JOIN_CODE_LENGTH = 64;

/**
 * Mirrors `services/inviteCode.ts#normalizeInviteCode` exactly: strips
 * spaces/dashes, upper-cases. The character class run here has no adjacent
 * quantifier over the same class, so it cannot backtrack super-linearly
 * regardless of input length — same bounded-regex convention as the server.
 */
export function normalizeInviteCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '').toUpperCase();
}

export type JoinCodeValidation =
  | { valid: true; code: string }
  | { valid: false; message: string };

/** The server's `code` field is the RAW (not normalised) string — only emptiness is checked client-side. */
export function validateJoinCode(raw: string): JoinCodeValidation {
  if (raw.length === 0) {
    return { valid: false, message: 'Enter an invite code.' };
  }
  if (raw.length > MAX_RAW_JOIN_CODE_LENGTH) {
    return { valid: false, message: 'That code is too long.' };
  }
  if (normalizeInviteCode(raw).length === 0) {
    return { valid: false, message: 'Enter an invite code.' };
  }
  return { valid: true, code: raw };
}
