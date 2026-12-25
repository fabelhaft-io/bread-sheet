import { useMemo } from 'react';
import { useWindowDimensions } from 'react-native';

/**
 * TICKET-P9-017 — large-screen layouts (foldables, tablets, split screen).
 *
 * The one place window-width breakpoints are defined. Everything downstream
 * (navigation rail vs. bottom tabs, grid columns, form/dialog max widths)
 * reads from this hook rather than re-deriving its own thresholds, so the
 * three classes stay consistent everywhere they're used.
 *
 * Classed by WINDOW width in dp, never by device type or platform — a split
 * screen on a tablet and an unfolded foldable both report through the same
 * `useWindowDimensions()` the rest of the app already uses, so there is no
 * device sniffing anywhere in this file.
 *
 *  - compact  < 600 dp  — today's layout, byte-for-byte unchanged.
 *  - medium   600–839 dp
 *  - expanded >= 840 dp
 */
export type WindowClass = 'compact' | 'medium' | 'expanded';

export const WINDOW_CLASS_MEDIUM_MIN = 600;
export const WINDOW_CLASS_EXPANDED_MIN = 840;

/** Centred-column forms (login, signup, add/edit product, create/join group). */
export const FORM_MAX_WIDTH = 560;
/** Centred dialog presentation for sheets, from `medium` up. */
export const DIALOG_MAX_WIDTH = 480;
/** Content max width for grid-bearing screens (Home, groups list, search). */
export const GRID_CONTENT_MAX_WIDTH = 900;

export function windowClassForWidth(width: number): WindowClass {
  if (width >= WINDOW_CLASS_EXPANDED_MIN) return 'expanded';
  if (width >= WINDOW_CLASS_MEDIUM_MIN) return 'medium';
  return 'compact';
}

/**
 * How many columns a grid of cards should lay out into, given the width
 * actually available to the grid (not necessarily the full window — a side
 * rail or a two-column screen narrows it) and the minimum width a card may
 * shrink to before it reads as cramped. Never more than `maxColumns`.
 *
 * Deliberately a pure function of `(containerWidth, minCardWidth,
 * maxColumns)` rather than reading `WindowClass` directly: with
 * `minCardWidth = 280` this reproduces the brief's "2 columns (medium), 3
 * (expanded) when the card stays >= 280 dp wide" exactly, because
 * 600 / 280 → 2 and 840 / 280 = 3 are the same two breakpoints — but a
 * screen with a narrower content column (e.g. a side rail eating 220 dp)
 * gets the width it actually has, not the raw window class.
 */
export function gridColumns(containerWidth: number, minCardWidth: number, maxColumns: number): number {
  if (containerWidth <= 0 || minCardWidth <= 0) return 1;
  const columns = Math.floor(containerWidth / minCardWidth);
  return Math.max(1, Math.min(maxColumns, columns));
}

export type WindowClassInfo = {
  windowClass: WindowClass;
  width: number;
  height: number;
  /** Window is wider than it is tall — relevant to the scan frame/buttons. */
  isLandscape: boolean;
  /** Side navigation rail replaces the bottom tab bar from `medium` up. */
  useSideRail: boolean;
  /** Sheets/modals render as a centred dialog from `medium` up. */
  useDialogPresentation: boolean;
};

/**
 * The one hook every size-aware screen/component reads from.
 * `useWindowDimensions()` already updates on fold/unfold, rotation and (on
 * web) a resized browser window — this just classifies the number.
 */
export function useWindowClass(): WindowClassInfo {
  const { width, height } = useWindowDimensions();
  return useMemo(() => {
    const windowClass = windowClassForWidth(width);
    return {
      windowClass,
      width,
      height,
      isLandscape: width > height,
      useSideRail: windowClass !== 'compact',
      useDialogPresentation: windowClass !== 'compact',
    };
  }, [width, height]);
}
