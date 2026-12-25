import type { ReactNode } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { FORM_MAX_WIDTH } from '@/hooks/use-window-class';

export type CenteredColumnProps = {
  children: ReactNode;
  /** Defaults to the shared form max width (560 dp). */
  maxWidth?: number;
  style?: StyleProp<ViewStyle>;
};

/**
 * Centres a form/content column and caps its width from `medium` up (TICKET
 * P9-017). A pure CSS change, not a windowClass branch: `maxWidth` only ever
 * *constrains* — a viewport narrower than it (every compact screen, by
 * construction) renders byte-for-byte as if this wrapper weren't there at
 * all, which is what keeps compact pixel-identical without reading
 * `useWindowClass()` at every call site.
 */
export function CenteredColumn({ children, maxWidth = FORM_MAX_WIDTH, style }: CenteredColumnProps) {
  return <View style={[styles.column, { maxWidth }, style]}>{children}</View>;
}

const styles = StyleSheet.create({
  column: {
    width: '100%',
    alignSelf: 'center',
  },
});
