import { describe, it, expect } from 'vitest';
import { UserValidationError, validateUserUpdate, validateUsername } from './userValidator.js';

describe('validateUsername', () => {
  it('trims and accepts a valid name', () => {
    expect(validateUsername('  Jano  ')).toBe('Jano');
  });

  it('accepts exactly 2 and exactly 30 raw characters', () => {
    expect(validateUsername('Jo')).toBe('Jo');
    expect(validateUsername('a'.repeat(30))).toBe('a'.repeat(30));
  });

  it('rejects 1 raw character after trimming', () => {
    expect(() => validateUsername('J')).toThrow(UserValidationError);
  });

  it('rejects 31 raw characters', () => {
    expect(() => validateUsername('a'.repeat(31))).toThrow(UserValidationError);
  });

  it('measures the cap on the RAW string before trimming — padding does not rescue an over-long name', () => {
    const padded = ' '.repeat(20) + 'Jano' + ' '.repeat(20);
    expect(padded.length).toBeGreaterThan(30);
    expect(() => validateUsername(padded)).toThrow(UserValidationError);
  });

  it('rejects a non-string value', () => {
    expect(() => validateUsername(42)).toThrow(UserValidationError);
  });
});

describe('validateUserUpdate', () => {
  it('accepts { username }', () => {
    expect(validateUserUpdate({ username: 'Jano' })).toEqual({ username: 'Jano' });
  });

  it('rejects a missing username', () => {
    expect(() => validateUserUpdate({})).toThrow(UserValidationError);
  });

  it('rejects an unknown field', () => {
    expect(() => validateUserUpdate({ username: 'Jano', email: 'x@example.com' })).toThrow(
      UserValidationError,
    );
  });

  it('rejects a missing body', () => {
    expect(() => validateUserUpdate(undefined)).toThrow(UserValidationError);
  });
});
