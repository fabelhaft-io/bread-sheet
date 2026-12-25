import type { ViewStyle } from 'react-native';

import { DIALOG_MAX_WIDTH, useWindowClass } from '@/hooks/use-window-class';

export type SheetDialogStyle = {
  backdrop: ViewStyle;
  sheet: ViewStyle;
};

/**
 * TICKET-P9-017 — every bottom sheet (manual barcode entry, the category
 * picker, the add-choice sheet) renders as a centred dialog, max 480 dp,
 * from `medium` up, instead of a full-width sheet pinned to the bottom edge.
 *
 * Returns style overrides to spread *after* each sheet's own `backdrop`/
 * `sheet` styles — a pure style change, not a different component tree, so
 * resizing across the compact/medium boundary while a sheet is open (e.g.
 * unfolding mid-form) never remounts its `TextInput`/local state.
 */
export function useSheetDialogStyle(): SheetDialogStyle {
  const { useDialogPresentation, width } = useWindowClass();

  if (!useDialogPresentation) {
    return { backdrop: {}, sheet: {} };
  }

  return {
    backdrop: {
      justifyContent: 'center',
      alignItems: 'center',
    },
    sheet: {
      width: '100%',
      maxWidth: Math.min(DIALOG_MAX_WIDTH, width - 48),
      maxHeight: '85%',
      borderRadius: 20,
      alignSelf: 'center',
    },
  };
}
