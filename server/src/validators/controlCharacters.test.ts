import { describe, it, expect } from 'vitest';
import { containsControlCharacters } from './controlCharacters.js';

describe('containsControlCharacters', () => {
  it('detects NUL', () => {
    expect(containsControlCharacters('ab\u0000cd')).toBe(true);
  });

  it('detects every C0 control character and DEL', () => {
    for (let code = 0x00; code <= 0x1f; code++) {
      expect(containsControlCharacters(`x${String.fromCharCode(code)}y`), `U+${code.toString(16)}`).toBe(true);
    }
    expect(containsControlCharacters('x\u007fy')).toBe(true);
  });

  it('is false for ordinary text, including a plain space', () => {
    expect(containsControlCharacters('Household')).toBe(false);
    expect(containsControlCharacters('a b c')).toBe(false);
    expect(containsControlCharacters('')).toBe(false);
  });

  it('is false for non-ASCII letters, emoji and zero-width characters (not control characters)', () => {
    expect(containsControlCharacters('Jänö')).toBe(false);
    expect(containsControlCharacters('🍷')).toBe(false);
    expect(containsControlCharacters('a\u200bb')).toBe(false); // zero-width space, U+200B — not in C0/DEL
  });

  it('runs in effectively linear time on a long adversarial-looking input (bounded regex convention)', () => {
    const long = 'a'.repeat(100_000);
    const start = performance.now();
    containsControlCharacters(long);
    expect(performance.now() - start).toBeLessThan(50);
  });
});
