import type { ReactNode } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { FORM_MAX_WIDTH } from '@/hooks/use-window-class';

export type CenteredColumnProps = {
  children: ReactNode;
  /** Defaults to the shared form max width (560 dp). */
  maxWidth?: number;
  style?: StyleProp<ViewStyle>;
};

export function CenteredColumn({ children, maxWidth = FORM_MAX_WIDTH, style }: CenteredColumnProps) {
  return <View style={[styles.column, { maxWidth }, style]}>{children}</View>;
}

const styles = StyleSheet.create({
  column: {
    width: '100%',
    alignSelf: 'center',
  },
});
