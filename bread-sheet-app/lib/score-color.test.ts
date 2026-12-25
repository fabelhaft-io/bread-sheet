import { scoreFillColor, scoreTextColor, type ScoreTextSize, type ScoreTheme } from './score-color';

/**
 * TICKET-P9-015 acceptance criterion: "Score text readable on white: at
 * least 4.5:1 for small text and 3:1 for the large score, light and dark,
 * for every value 0..10 (test this numerically)."
 *
 * This file's own contrast math is intentionally independent of
 * `score-color.ts`'s internals — it only calls the module's public output
 * (a hex string) and re-derives the WCAG ratio from scratch, so a bug in the
 * module's internal lightness search can't also hide from its own test.
 */

const BACKGROUND_HEX: Record<ScoreTheme, string> = {
  light: '#fff',
  dark: '#151718',
};

const TARGET: Record<ScoreTextSize, number> = {
  small: 4.5,
  large: 3.0,
};

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const int = parseInt(full, 16);
  return [(int >> 16) & 255, (int >> 8) & 255, int & 255];
}

function channelLuminance(c: number): number {
  const cs = c / 255;
  return cs <= 0.03928 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4);
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexToRgb(hexA));
  const lb = relativeLuminance(hexToRgb(hexB));
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Every value from 0.0 to 10.0 in 0.5 steps — 21 values. */
const ALL_SCORES = Array.from({ length: 21 }, (_, i) => i / 2);

describe('scoreTextColor — WCAG contrast (TICKET-P9-015)', () => {
  const cases: Array<[ScoreTheme, ScoreTextSize]> = [
    ['light', 'small'],
    ['light', 'large'],
    ['dark', 'small'],
    ['dark', 'large'],
  ];

  for (const [theme, size] of cases) {
    it(`meets ${TARGET[size]}:1 for every score 0..10, ${theme} theme, ${size} text`, () => {
      const bg = BACKGROUND_HEX[theme];
      const failures: string[] = [];
      for (const score of ALL_SCORES) {
        const color = scoreTextColor(score, theme, size);
        const ratio = contrastRatio(color, bg);
        if (ratio < TARGET[size] - 1e-6) {
          failures.push(`score ${score}: ${color} vs ${bg} → ${ratio.toFixed(2)}:1`);
        }
      }
      expect(failures).toEqual([]);
    });
  }

  it('returns a valid 7-character hex string for every score/theme/size', () => {
    for (const theme of ['light', 'dark'] as const) {
      for (const size of ['small', 'large'] as const) {
        for (const score of ALL_SCORES) {
          expect(scoreTextColor(score, theme, size)).toMatch(/^#[0-9a-f]{6}$/);
        }
      }
    }
  });

  it('still reads amber-to-green across the range (hue is preserved, only lightness moves)', () => {
    const low = hexToRgb(scoreTextColor(0, 'light', 'small'));
    const high = hexToRgb(scoreTextColor(10, 'light', 'small'));
    // Low score: red channel dominates (amber). High score: green channel
    // dominates. This is a coarse "still looks like the gradient" check,
    // not a precise hue assertion.
    expect(low[0]).toBeGreaterThan(low[1]);
    expect(high[1]).toBeGreaterThan(high[0]);
  });
});

describe('scoreFillColor — decorative track fill, unchanged (not contrast-adjusted)', () => {
  it('returns the original amber color at score 0', () => {
    expect(scoreFillColor(0)).toBe('rgb(245,166,35)');
  });

  it('returns the original green color at score 10', () => {
    expect(scoreFillColor(10)).toBe('rgb(76,175,80)');
  });

  it('is deterministic for the same score', () => {
    expect(scoreFillColor(7.5)).toBe(scoreFillColor(7.5));
  });
});
