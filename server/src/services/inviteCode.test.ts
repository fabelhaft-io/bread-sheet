import { describe, it, expect } from 'vitest';
import { INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH, generateInviteCode, normalizeInviteCode } from './inviteCode.js';

describe('INVITE_CODE_ALPHABET', () => {
  it('has exactly 30 symbols, no repeats, and excludes I/L/O/U/0/1', () => {
    expect(INVITE_CODE_ALPHABET).toHaveLength(30);
    expect(new Set(INVITE_CODE_ALPHABET.split('')).size).toBe(30);
    for (const excluded of ['I', 'L', 'O', 'U', '0', '1']) {
      expect(INVITE_CODE_ALPHABET).not.toContain(excluded);
    }
  });
});

describe('generateInviteCode', () => {
  it('generates an 8-character code using only alphabet symbols', () => {
    for (let i = 0; i < 200; i++) {
      const code = generateInviteCode();
      expect(code).toHaveLength(INVITE_CODE_LENGTH);
      for (const ch of code) {
        expect(INVITE_CODE_ALPHABET).toContain(ch);
      }
    }
  });

  it('produces different codes across calls (no fixed/degenerate output)', () => {
    const codes = new Set(Array.from({ length: 500 }, () => generateInviteCode()));
    // Collisions are possible in principle (30^8 space) but 500 draws
    // colliding at all would indicate something is badly wrong (e.g. a
    // constant seed or a tiny effective alphabet).
    expect(codes.size).toBeGreaterThan(490);
  });

  it('every alphabet symbol appears with roughly equal frequency (no modulo bias)', () => {
    // Statistical smoke test, not a proof: draw a large sample of raw
    // characters and check no symbol is wildly over/under-represented
    // relative to the uniform expectation (1/30 each). A naive `byte % 30`
    // without rejection sampling would make the first 16 symbols ~1.56x more
    // frequent than the last 14 (256 = 8*30 + 16) — a gap this test would
    // reliably catch at this sample size.
    const counts = new Map<string, number>();
    const samples = 60_000;
    let drawn = 0;
    while (drawn < samples) {
      const code = generateInviteCode();
      for (const ch of code) {
        counts.set(ch, (counts.get(ch) ?? 0) + 1);
        drawn++;
      }
    }
    const expected = samples / INVITE_CODE_ALPHABET.length;
    for (const ch of INVITE_CODE_ALPHABET) {
      const count = counts.get(ch) ?? 0;
      // Generous tolerance (±25%) — this is a sanity check against gross
      // bias, not a statistical significance test.
      expect(count, `symbol "${ch}"`).toBeGreaterThan(expected * 0.75);
      expect(count, `symbol "${ch}"`).toBeLessThan(expected * 1.25);
    }
  });
});

describe('normalizeInviteCode', () => {
  it('upper-cases and strips spaces and dashes', () => {
    expect(normalizeInviteCode('abcd-2345')).toBe('ABCD2345');
    expect(normalizeInviteCode('abcd 2345')).toBe('ABCD2345');
    expect(normalizeInviteCode('ab-cd 23-45')).toBe('ABCD2345');
    expect(normalizeInviteCode('ABCD2345')).toBe('ABCD2345');
  });

  it('collapses runs of multiple separators', () => {
    expect(normalizeInviteCode('abcd  --  2345')).toBe('ABCD2345');
  });
});
