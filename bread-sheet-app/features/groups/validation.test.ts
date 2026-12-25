import {
  GROUP_NAME_MAX_RAW_CHARS,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  normalizeInviteCode,
  validateGroupName,
  validateJoinCode,
  validateUsername,
} from './validation';

/**
 * TICKET-P6-002 Slice B — client-side mirrors of the server's group
 * validators (`groupValidator.ts`, `userValidator.ts`) and
 * `services/inviteCode.ts#normalizeInviteCode`.
 */

describe('validateGroupName', () => {
  it('accepts a name within 1-40 raw chars, trimmed', () => {
    expect(validateGroupName('  Household  ')).toEqual({ valid: true, name: 'Household' });
  });

  it('accepts exactly the 40-char boundary', () => {
    const name = 'A'.repeat(GROUP_NAME_MAX_RAW_CHARS);
    expect(validateGroupName(name)).toEqual({ valid: true, name });
  });

  it('rejects over the raw 40-char cap, measured before trimming', () => {
    const tooLong = `${' '.repeat(GROUP_NAME_MAX_RAW_CHARS)}A`;
    const result = validateGroupName(tooLong);
    expect(result.valid).toBe(false);
  });

  it('rejects empty / whitespace-only', () => {
    expect(validateGroupName('').valid).toBe(false);
    expect(validateGroupName('   ').valid).toBe(false);
  });
});

describe('validateUsername', () => {
  it('accepts 2-30 chars trimmed', () => {
    expect(validateUsername(' Jano ')).toEqual({ valid: true, username: 'Jano' });
  });

  it('rejects below the minimum after trimming', () => {
    expect(validateUsername('J').valid).toBe(false);
    expect(validateUsername(' J ').valid).toBe(false);
  });

  it('rejects over the raw max', () => {
    expect(validateUsername('A'.repeat(USERNAME_MAX_LENGTH + 1)).valid).toBe(false);
  });

  it('accepts the exact boundaries', () => {
    expect(validateUsername('A'.repeat(USERNAME_MIN_LENGTH)).valid).toBe(true);
    expect(validateUsername('A'.repeat(USERNAME_MAX_LENGTH)).valid).toBe(true);
  });
});

describe('normalizeInviteCode', () => {
  it('strips spaces and dashes and upper-cases, matching the server exactly', () => {
    expect(normalizeInviteCode('abcd-2345')).toBe('ABCD2345');
    expect(normalizeInviteCode('ABCD 2345')).toBe('ABCD2345');
    expect(normalizeInviteCode('abcd2345')).toBe('ABCD2345');
    expect(normalizeInviteCode('  a - b  2-- 3 ')).toBe('AB23');
  });

  it('normalises an all-separator string to empty', () => {
    expect(normalizeInviteCode('  --  ')).toBe('');
  });
});

describe('validateJoinCode', () => {
  it('accepts a non-empty code', () => {
    expect(validateJoinCode('abcd-2345')).toEqual({ valid: true, code: 'abcd-2345' });
  });

  it('rejects an empty raw string', () => {
    expect(validateJoinCode('').valid).toBe(false);
  });

  // fix-cycle-1 F7 — a code that is non-empty raw but normalises to empty
  // (all separators) must not reach the network as a pointless lookup.
  it('rejects a code that normalises to empty', () => {
    expect(validateJoinCode('  --  ').valid).toBe(false);
  });

  it('rejects an absurdly long code before it is ever normalised', () => {
    expect(validateJoinCode('a'.repeat(65)).valid).toBe(false);
  });
});
