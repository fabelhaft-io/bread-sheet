import { useMemo } from 'react';
import { useWindowDimensions } from 'react-native';

// Class the live window, not the device, so split screen behaves like any resize.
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

// Use the available content width, which can be narrower than the window.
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
