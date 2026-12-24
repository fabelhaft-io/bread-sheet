import { describe, it, expect } from 'vitest';
import {
  GroupValidationError,
  validateGroupCreate,
  validateGroupJoin,
  validateGroupRename,
  validateGroupRoleChange,
} from './groupValidator.js';

describe('validateGroupCreate / validateGroupRename', () => {
  it('trims and accepts a valid name', () => {
    expect(validateGroupCreate({ name: '  Household  ' })).toEqual({ name: 'Household' });
    expect(validateGroupRename({ name: '  Household  ' })).toEqual({ name: 'Household' });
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

  it('rejects an unknown field (Slice C fields are not silently dropped)', () => {
    expect(() => validateGroupCreate({ name: 'Household', autoShare: 'ALL' })).toThrow(
      GroupValidationError,
    );
    expect(() =>
      validateGroupCreate({ name: 'Household', autoShareCategories: ['wine'] }),
    ).toThrow(GroupValidationError);
  });

  it('rejects a missing body', () => {
    expect(() => validateGroupCreate(undefined)).toThrow(GroupValidationError);
    expect(() => validateGroupCreate(null)).toThrow(GroupValidationError);
    expect(() => validateGroupCreate('not an object')).toThrow(GroupValidationError);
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
