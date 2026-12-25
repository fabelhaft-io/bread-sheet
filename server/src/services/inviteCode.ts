import { randomBytes } from 'node:crypto';

/**
 * TICKET-P6-002 Slice A — the group invite code.
 *
 * 30-symbol unambiguous alphabet: `A`–`Z` minus `I`, `L`, `O`, `U` (22
 * letters, each easily confused with another character or a digit when
 * hand-copied) plus `2`–`9` (8 digits; `0`/`1` are excluded for the same
 * reason, and would otherwise be confusable with `O`/`I` if those were kept).
 * 22 + 8 = 30.
 */
export const INVITE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const INVITE_CODE_LENGTH = 8;

const ALPHABET_SIZE = INVITE_CODE_ALPHABET.length; // 30
// Largest multiple of ALPHABET_SIZE that fits in a byte (0-255): 240 = 8*30.
// A raw byte in [0, 240) maps onto the alphabet with exactly equal
// probability for every symbol; a byte in [240, 256) is rejected and drawn
// again, rather than reduced mod 30 (which would bias symbols 0-15 — the
// bytes 240-255 only cover the first 16 remainders — to appear 9/256 of the
// time instead of 8/256 each).
const REJECTION_CEILING = Math.floor(256 / ALPHABET_SIZE) * ALPHABET_SIZE;

/**
 * Generates one 8-character invite code using `crypto.randomBytes` and
 * rejection sampling, so every character of the alphabet is equally likely
 * (no modulo bias). Callers are responsible for the uniqueness retry
 * (`Group.code` is `@unique`; see `groupService.ts`).
 */
export function generateInviteCode(): string {
  let code = '';
  while (code.length < INVITE_CODE_LENGTH) {
    const bytes = randomBytes(INVITE_CODE_LENGTH - code.length);
    for (const byte of bytes) {
      if (byte >= REJECTION_CEILING) continue;
      code += INVITE_CODE_ALPHABET[byte % ALPHABET_SIZE];
      if (code.length === INVITE_CODE_LENGTH) break;
    }
  }
  return code;
}

/**
 * `MAX_RAW_JOIN_CODE_LENGTH`-capped before this runs (see
 * `validators/groupValidator.ts`). Stray spaces and dashes are stripped and
 * the result upper-cased so "abcd-2345", "ABCD 2345" and "abcd2345" all
 * normalize to the same lookup key — the character class run here
 * (`[\s-]+`) has no adjacent quantifier over the same class, so it cannot
 * backtrack super-linearly regardless of input length.
 */
export function normalizeInviteCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '').toUpperCase();
}
