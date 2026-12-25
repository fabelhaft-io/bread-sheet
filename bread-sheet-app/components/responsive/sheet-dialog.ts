import type { ViewStyle } from 'react-native';

import { DIALOG_MAX_WIDTH, useWindowClass } from '@/hooks/use-window-class';

export type SheetDialogStyle = {
  backdrop: ViewStyle;
  sheet: ViewStyle;
};

// Override only styles so an open sheet keeps its input state on resize.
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
