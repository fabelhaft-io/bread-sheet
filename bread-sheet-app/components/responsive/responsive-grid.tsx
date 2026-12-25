import { Children, type ReactNode } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { useCallback, useState } from 'react';

import { gridColumns } from '@/hooks/use-window-class';

export type ResponsiveGridProps = {
  children: ReactNode;
  /** Card width below which a column must not shrink (brief: 280 dp). */
  minCardWidth?: number;
  maxColumns?: number;
  testID?: string;
};

/**
 * Wraps a list of cards into a 1/2/3-column grid once the grid itself has
 * room for more than one `minCardWidth`-wide column (TICKET P9-017 — Home's
 * ratings/search results, the groups list, category rows).
 *
 * Deliberately *never* conditional on `useWindowClass()` branching the
 * returned tree — it always renders the same wrapper structure (a flex-wrap
 * row, each child boxed at `100 / columns`%) and only the measured `columns`
 * number changes between renders. At `columns === 1` (every compact screen,
 * and any narrower grid elsewhere) each item is a 100%-wide box around the
 * card's own unchanged styles, which is pixel-identical to the plain
 * `.map()` list this replaces: no extra margin/padding is added here, so a
 * card that supplied its own `marginHorizontal`/`marginBottom` keeps exactly
 * the same gutters it always had. Measured via `onLayout` rather than
 * `useWindowDimensions()` because the grid's own width is often narrower
 * than the window (a side rail, a two-column screen) — see `gridColumns`'s
 * doc comment.
 */
export function ResponsiveGrid({ children, minCardWidth = 280, maxColumns = 3, testID }: ResponsiveGridProps) {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    setWidth((current) => (current === next ? current : next));
  }, []);

  const columns = gridColumns(width, minCardWidth, maxColumns);
  const itemWidthPercent = 100 / columns;

  return (
    <View testID={testID} style={styles.row} onLayout={onLayout}>
      {Children.map(children, (child, index) => (
        <View key={index} style={{ width: `${itemWidthPercent}%` }}>
          {child}
        </View>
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
