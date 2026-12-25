import { Children, type ReactNode, useState } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { gridColumns } from '@/hooks/use-window-class';

export type ResponsiveGridProps = {
  children: ReactNode;
  gap: number;
  minCardWidth?: number;
  maxColumns?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
};

// Measure the grid, not the window: rails and page gutters reduce usable width.
export function ResponsiveGrid({ children, gap, minCardWidth = 280, maxColumns = 3, style, testID }: ResponsiveGridProps) {
  const [width, setWidth] = useState(0);
  const columns = gridColumns(width + gap, minCardWidth + gap, maxColumns);
  const itemWidth = columns === 1 ? '100%' : (width - (columns - 1) * gap) / columns;

  return (
    <View testID={testID} style={[styles.row, style, { gap }]} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {Children.map(children, (child) => child == null ? null : (
        <View style={{ width: itemWidth }}>{child}</View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
});
