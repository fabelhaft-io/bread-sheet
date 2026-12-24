/**
 * TICKET-P6-002 fix-cycle-1, finding F4 — shared helper used by
 * `groupValidator.ts` (group name) and `userValidator.ts` (username).
 *
 * True if `value` contains any C0 control character (U+0000–U+001F) or DEL
 * (U+007F). Most notably NUL: Postgres `text` columns cannot store U+0000 at
 * all, so a name/username carrying one used to reach the database
 * unvalidated and come back as an unexplained `500` instead of a clean
 * `400`.
 *
 * A single, non-repeating character class — no adjacent quantifiers of the
 * same class, so this can't backtrack super-linearly regardless of input
 * length (the repo's bounded-regex convention); callers still cap the raw
 * string length before this runs.
 */
export function containsControlCharacters(value: string): boolean {
  // eslint-disable-next-line no-control-regex -- matching control characters is the entire point here.
  return /[\u0000-\u001f\u007f]/.test(value);
}
