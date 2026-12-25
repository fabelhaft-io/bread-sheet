import { fireEvent, render } from '@testing-library/react-native';
import { View } from 'react-native';

import { ResponsiveGrid } from './responsive-grid';

function grid(ids: string[]) {
  return (
    <ResponsiveGrid testID="grid" gap={12}>
      {ids.map((id) => <View key={id} testID={id} />)}
    </ResponsiveGrid>
  );
}

it('reserves both gutters and minimum card width before adding a column', async () => {
  const { getByTestId } = await render(grid(['first', 'second']));
  const row = getByTestId('grid');
  expect(row).toHaveStyle({ gap: 12 });

  const layout = (width: number) => fireEvent(row, 'layout', { nativeEvent: { layout: { width } } });
  await layout(571);
  expect(row.children[0]).toHaveStyle({ width: '100%' });
  await layout(572);
  expect(row.children[0]).toHaveStyle({ width: 280 });
  expect(row.children[1]).toHaveStyle({ width: 280 });
});

it('keeps each keyed card mounted when reordered', async () => {
  const { getByTestId, rerender } = await render(grid(['first', 'second']));
  const first = getByTestId('first');
  const second = getByTestId('second');
  await rerender(grid(['second', 'first']));
  expect(getByTestId('first')).toBe(first);
  expect(getByTestId('second')).toBe(second);
});
