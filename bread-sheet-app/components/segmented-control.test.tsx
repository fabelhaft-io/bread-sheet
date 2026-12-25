import React from 'react';
import { render, fireEvent } from '@testing-library/react-native';

import { SegmentedControl } from './segmented-control';

describe('SegmentedControl (TICKET-P9-015)', () => {
  const options = [
    { value: 'mine' as const, label: 'Mine', testID: 'seg-mine' },
    { value: 'all' as const, label: 'All products', testID: 'seg-all' },
  ];

  it('marks the selected segment via accessibilityState, not the other one', async () => {
    const { getByTestId } = await render(
      <SegmentedControl
        options={options}
        value="mine"
        onChange={jest.fn()}
        tint="#0a7ea4"
        iconColor="#687076"
        backgroundColor="#eee"
      />,
    );
    expect(getByTestId('seg-mine').props.accessibilityState).toEqual({ selected: true });
    expect(getByTestId('seg-all').props.accessibilityState).toEqual({ selected: false });
    expect(getByTestId('seg-mine').props.accessibilityRole).toBe('button');
  });

  it('calls onChange with the pressed segment\'s value', async () => {
    const onChange = jest.fn();
    const { getByTestId } = await render(
      <SegmentedControl
        options={options}
        value="mine"
        onChange={onChange}
        tint="#0a7ea4"
        iconColor="#687076"
        backgroundColor="#eee"
      />,
    );
    await fireEvent.press(getByTestId('seg-all'));
    expect(onChange).toHaveBeenCalledWith('all');
  });

  it('gives every segment at least a 44px touch height', async () => {
    const { getByTestId } = await render(
      <SegmentedControl
        options={options}
        value="mine"
        onChange={jest.fn()}
        tint="#0a7ea4"
        iconColor="#687076"
        backgroundColor="#eee"
      />,
    );
    for (const testID of ['seg-mine', 'seg-all']) {
      const flatStyle = [getByTestId(testID).props.style].flat();
      const minHeight = flatStyle.reduce(
        (acc: number | undefined, s: { minHeight?: number } | false | null | undefined) =>
          s && typeof s === 'object' && 'minHeight' in s && typeof s.minHeight === 'number' ? s.minHeight : acc,
        undefined,
      );
      expect(minHeight).toBeGreaterThanOrEqual(44);
    }
  });
});
