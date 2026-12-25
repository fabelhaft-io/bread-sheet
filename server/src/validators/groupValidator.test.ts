import { describe, it, expect } from 'vitest';
import {
  GroupValidationError,
  validateGroupCreate,
  validateGroupJoin,
  validateGroupRename,
  validateGroupRoleChange,
} from './groupValidator.js';
import { ShareValidationError } from './shareValidator.js';

describe('validateGroupCreate / validateGroupRename', () => {
  it('trims and accepts a valid name, defaulting share settings to NONE/[]', () => {
    expect(validateGroupCreate({ name: '  Household  ' })).toEqual({
      name: 'Household',
      autoShare: 'NONE',
      autoShareCategories: [],
    });
    expect(validateGroupRename({ name: '  Household  ' })).toEqual({ name: 'Household' });
  });

  // TICKET-P6-002 Slice C — `autoShare`/`autoShareCategories` are now
  // accepted on create (the founder's own share settings for the group
  // they're about to make), delegated to `shareValidator.ts`.
  it('accepts the founder\'s own share settings on create', () => {
    expect(
      validateGroupCreate({ name: 'Household', autoShare: 'ALL' }),
    ).toEqual({ name: 'Household', autoShare: 'ALL', autoShareCategories: [] });
  });

  it('still rejects an invalid autoShare value on create', () => {
    expect(() => validateGroupCreate({ name: 'Household', autoShare: 'EVERYTHING' })).toThrow(
      ShareValidationError,
    );
  });

  it('accepts exactly 40 raw characters', () => {
    expect(() => validateGroupCreate({ name: 'a'.repeat(40) })).not.toThrow();
  });

  it('rejects 41 raw characters', () => {
    expect(() => validateGroupCreate({ name: 'a'.repeat(41) })).toThrow(GroupValidationError);
  });

  it('measures the cap on the RAW string before trimming', () => {
    const padded = ' '.repeat(50) + 'Household' + ' '.repeat(50);
    expect(padded.length).toBeGreaterThan(40);
    expect(() => validateGroupCreate({ name: padded })).toThrow(GroupValidationError);
  });

  it('rejects an empty or whitespace-only name', () => {
    expect(() => validateGroupCreate({ name: '' })).toThrow(GroupValidationError);
    expect(() => validateGroupCreate({ name: '   ' })).toThrow(GroupValidationError);
  });

  it('rejects a non-string name', () => {
    expect(() => validateGroupCreate({ name: 42 })).toThrow(GroupValidationError);
  });

  it('rejects a truly unknown field (not silently dropped)', () => {
    expect(() => validateGroupCreate({ name: 'Household', ownerEmail: 'a@b.com' })).toThrow(
      GroupValidationError,
    );
  });

  it('rejects a missing body', () => {
    expect(() => validateGroupCreate(undefined)).toThrow(GroupValidationError);
    expect(() => validateGroupCreate(null)).toThrow(GroupValidationError);
    expect(() => validateGroupCreate('not an object')).toThrow(GroupValidationError);
  });

  // fix-cycle-1 F4 — a NUL byte (or any other C0 control character) used to
  // reach Postgres unvalidated and come back as an unexplained 500.
  it('rejects a name containing a NUL byte', () => {
    expect(() => validateGroupCreate({ name: 'ab\u0000cd' })).toThrow(GroupValidationError);
    expect(() => validateGroupRename({ name: 'ab\u0000cd' })).toThrow(GroupValidationError);
  });

  it('rejects a name containing any other C0 control character', () => {
    expect(() => validateGroupCreate({ name: 'ab\u0007cd' })).toThrow(GroupValidationError); // BEL
    expect(() => validateGroupCreate({ name: 'ab\u001fcd' })).toThrow(GroupValidationError);
    expect(() => validateGroupCreate({ name: 'ab\u007fcd' })).toThrow(GroupValidationError); // DEL
  });

  it('rejects a tab or newline too (a group name is single-line free text)', () => {
    // \t (U+0009) and \n (U+000A) are both inside the rejected C0 range —
    // documented explicitly since a plain-space name is otherwise accepted.
    expect(() => validateGroupCreate({ name: 'ab\tcd' })).toThrow(GroupValidationError);
    expect(() => validateGroupCreate({ name: 'ab\ncd' })).toThrow(GroupValidationError);
  });
});

describe('validateGroupJoin', () => {
  it('accepts a code string unmodified (normalisation happens in the service)', () => {
    expect(validateGroupJoin({ code: 'abcd-2345' })).toEqual({ code: 'abcd-2345' });
  });

  it('rejects an empty code', () => {
    expect(() => validateGroupJoin({ code: '' })).toThrow(GroupValidationError);
  });

  it('rejects a non-string code', () => {
    expect(() => validateGroupJoin({ code: 1234 })).toThrow(GroupValidationError);
  });

  it('rejects an overlong code', () => {
    expect(() => validateGroupJoin({ code: 'a'.repeat(65) })).toThrow(GroupValidationError);
  });

  it('rejects an unknown field', () => {
    expect(() => validateGroupJoin({ code: 'ABCD2345', extra: true })).toThrow(GroupValidationError);
  });

  // fix-cycle-1 F7 — a raw string that is non-empty but normalises
  // (stripping spaces/dashes) to the empty string used to reach
  // `Group.findUnique({ where: { code: '' } })` before 404ing.
  it('rejects a code that normalises to the empty string', () => {
    expect(() => validateGroupJoin({ code: '  --  ' })).toThrow(GroupValidationError);
    expect(() => validateGroupJoin({ code: '--' })).toThrow(GroupValidationError);
    expect(() => validateGroupJoin({ code: '   ' })).toThrow(GroupValidationError);
  });
});

describe('validateGroupRoleChange', () => {
  it('accepts ADMIN and MEMBER', () => {
    expect(validateGroupRoleChange({ role: 'ADMIN' })).toEqual({ role: 'ADMIN' });
    expect(validateGroupRoleChange({ role: 'MEMBER' })).toEqual({ role: 'MEMBER' });
  });

  it('rejects any other value', () => {
    expect(() => validateGroupRoleChange({ role: 'OWNER' })).toThrow(GroupValidationError);
    expect(() => validateGroupRoleChange({ role: 'admin' })).toThrow(GroupValidationError);
  });

  it('rejects an unknown field', () => {
    expect(() => validateGroupRoleChange({ role: 'ADMIN', autoShare: 'ALL' })).toThrow(
      GroupValidationError,
    );
  });
});
