/**
 * TICKET-P9-015 — shared colour logic for displaying a taste score (0–10, in
 * 0.5 steps).
 *
 * Two different jobs, two different functions, deliberately NOT the same one:
 *
 *  - `scoreFillColor` is a decorative amber → green gradient used for the
 *    slider's *track fill* and thumb. It is a background/shape colour, not
 *    text, so the brief's contrast rule does not apply to it — "track fill
 *    may keep today's colours" — and this is exactly today's colours,
 *    unmodified.
 *
 *  - `scoreTextColor` is the ONE shared function for colouring a score as
 *    TEXT — the product screen's big slider badge and Home's compact score
 *    pill (and anywhere else a numeric score is ever rendered; grep for
 *    `scoreTextColor` before adding a new one). It starts from the same hue
 *    family as `scoreFillColor` so the two still read as "the same colour,
 *    just text-safe", then adjusts lightness (HSL), hue and saturation held
 *    fixed, until the result clears the WCAG contrast ratio the brief asks
 *    for against the *actual* background it sits on (`Colors.light.background`
 *    / `Colors.dark.background` — every call site in this app puts score text
 *    directly on one of those two, never on a tinted card):
 *      - 'small' text (Home's score pill, 14px) → 4.5:1 (WCAG AA, small text)
 *      - 'large' text (the product screen's big score digit) → 3:1 (WCAG AA,
 *        large text — 18pt+, or 14pt+ bold)
 *
 * Verified numerically for all 21 values (0.0–10.0 in 0.5 steps), both
 * themes, both sizes — see `lib/score-color.test.ts`.
 */

export type ScoreTheme = 'light' | 'dark';
export type ScoreTextSize = 'small' | 'large';

type Rgb = readonly [number, number, number];

// The two backgrounds every score is actually ever rendered on
// (`constants/theme.ts#Colors`). Kept as plain tuples here, not imported,
// so this module has no dependency on React Native's StyleSheet types.
const BACKGROUND_RGB: Record<ScoreTheme, Rgb> = {
  light: [0xff, 0xff, 0xff], // '#fff'
  dark: [0x15, 0x17, 0x18], // '#151718'
};

const CONTRAST_TARGET: Record<ScoreTextSize, number> = {
  small: 4.5,
  large: 3.0,
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function toHex(rgb: Rgb): string {
  return '#' + rgb.map((c) => clamp(Math.round(c), 0, 255).toString(16).padStart(2, '0')).join('');
}

/**
 * The decorative amber → yellow → green gradient, as score rises 0 → 10.
 * Unchanged from the slider's original implementation — this is the "today's
 * colours" the brief allows the track fill to keep.
 */
function baseRgbForScore(score: number): Rgb {
  const t = clamp(score, 0, 10) / 10;
  if (t < 0.5) {
    const u = t / 0.5;
    return [
      245 + (240 - 245) * u,
      166 + (208 - 166) * u,
      35 + (96 - 35) * u,
    ];
  }
  const u = (t - 0.5) / 0.5;
  return [
    240 + (76 - 240) * u,
    208 + (175 - 208) * u,
    96 + (80 - 96) * u,
  ];
}

export function scoreFillColor(score: number): string {
  const [r, g, b] = baseRgbForScore(score).map((c) => Math.round(c));
  return `rgb(${r},${g},${b})`;
}

// ─── HSL conversion + WCAG contrast (no external colour library needed for
// three small, well-understood formulas) ──────────────────────────────────

function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === rn) h = 60 * (((gn - bn) / d) % 6);
  else if (max === gn) h = 60 * ((bn - rn) / d + 2);
  else h = 60 * ((rn - gn) / d + 4);
  if (h < 0) h += 360;
  return [h, s, l];
}

function hslToRgb([h, s, l]: [number, number, number]): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1: number, g1: number, b1: number;
  if (h < 60) [r1, g1, b1] = [c, x, 0];
  else if (h < 120) [r1, g1, b1] = [x, c, 0];
  else if (h < 180) [r1, g1, b1] = [0, c, x];
  else if (h < 240) [r1, g1, b1] = [0, x, c];
  else if (h < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255];
}

// WCAG 2.x relative luminance / contrast ratio formulas.
function channelLuminance(c: number): number {
  const cs = c / 255;
  return cs <= 0.03928 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4);
}

function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Darkens (light backgrounds) or lightens (dark backgrounds) `rgb` in HSL
 * space — hue and saturation held fixed — until it clears `target` contrast
 * against `bg`, stepping lightness 1% at a time. Monotonic for a fixed
 * hue/saturation pair in practice (moving lightness away from the
 * background's own lightness only ever increases contrast), so the first
 * step that clears the target is the smallest change that does.
 */
function adjustForContrast(rgb: Rgb, bg: Rgb, target: number): Rgb {
  if (contrastRatio(rgb, bg) >= target) return rgb;
  const bgIsLight = relativeLuminance(bg) > 0.5;
  const [h, s, l] = rgbToHsl(rgb);
  let best = rgb;
  for (let step = 1; step <= 100; step++) {
    const newL = clamp(bgIsLight ? l * 100 - step : l * 100 + step, 0, 100) / 100;
    const candidate = hslToRgb([h, s, newL]);
    best = candidate;
    if (contrastRatio(candidate, bg) >= target) return candidate;
    if (newL <= 0 || newL >= 1) break;
  }
  return best;
}

/**
 * The one shared function for colouring a score as TEXT. See the module
 * doc comment above for the two sizes' contrast targets and why the track
 * fill (`scoreFillColor`) is exempt.
 */
export function scoreTextColor(score: number, theme: ScoreTheme, size: ScoreTextSize): string {
  const base = baseRgbForScore(score);
  const adjusted = adjustForContrast(base, BACKGROUND_RGB[theme], CONTRAST_TARGET[size]);
  return toHex(adjusted);
}
