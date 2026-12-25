import { act, fireEvent, render } from '@testing-library/react-native';
import { Dimensions, type LayoutChangeEvent } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { TasteSlider } from './taste-slider';
import { WINDOW_CLASS_MEDIUM_MIN } from '@/hooks/use-window-class';

// TICKET-P9-017: the track used to be a hardcoded 280 px. At `compact` it
// must stay exactly that — pixel-identical to pre-ticket — regardless of
// anything `onLayout` reports; at medium/expanded it should measure the
// real available width instead.

function setWindow(width: number, height: number) {
  Dimensions.set({
    window: { width, height, scale: 1, fontScale: 1 },
    screen: { width, height, scale: 1, fontScale: 1 },
  });
}

const rowLayoutEvent = (width: number) =>
  ({ nativeEvent: { layout: { x: 0, y: 0, width, height: 64 } } }) as LayoutChangeEvent;

function flatWidth(style: unknown): number | undefined {
  const flattened = (Array.isArray(style) ? style : [style]).reduce(
    (acc, s) => ({ ...acc, ...(s ?? {}) }),
    {} as Record<string, unknown>,
  );
  return flattened.width as number | undefined;
}

describe('TasteSlider — responsive track width (TICKET-P9-017)', () => {
  const originalWindow = Dimensions.get('window');
  const originalScreen = Dimensions.get('screen');

  afterEach(async () => {
    await act(async () => {
      Dimensions.set({ window: originalWindow, screen: originalScreen });
    });
  });

  it('ignores a layout event entirely at compact — track stays the literal default width', async () => {
    setWindow(412, 915);
    const { getByTestId } = await render(
      <GestureHandlerRootView>
        <TasteSlider value={7} onChange={jest.fn()} theme="light" />
      </GestureHandlerRootView>,
    );

    expect(flatWidth(getByTestId('taste-track').props.style)).toBe(280);

    // onLayout isn't even wired up at compact, but prove it regardless: a
    // fired event (were one to reach the handler) must not move the width.
    await act(async () => {
      fireEvent(getByTestId('taste-stepper-row'), 'layout', rowLayoutEvent(600));
    });
    expect(flatWidth(getByTestId('taste-track').props.style)).toBe(280);
  });

  it('measures the real available width at medium and reacts to a later resize', async () => {
    setWindow(WINDOW_CLASS_MEDIUM_MIN, 841);
    const { getByTestId } = await render(
      <GestureHandlerRootView>
        <TasteSlider value={7} onChange={jest.fn()} theme="light" />
      </GestureHandlerRootView>,
    );

    // Before the first onLayout, the default guess is still rendered.
    expect(flatWidth(getByTestId('taste-track').props.style)).toBe(280);

    // A wide column: stepperRow reports 500px wide → 500 - 104 = 396,
    // clamped down to MAX_TRACK_WIDTH (420 is above 396, so unclamped).
    await act(async () => {
      fireEvent(getByTestId('taste-stepper-row'), 'layout', rowLayoutEvent(500));
    });
    expect(flatWidth(getByTestId('taste-track').props.style)).toBe(396);

    // Fold to a narrower column mid-session: the same instance re-measures,
    // it isn't remounted (no state loss elsewhere relies on this, but the
    // track itself must still follow the new width).
    await act(async () => {
      fireEvent(getByTestId('taste-stepper-row'), 'layout', rowLayoutEvent(300));
    });
    expect(flatWidth(getByTestId('taste-track').props.style)).toBe(220); // clamped to MIN_TRACK_WIDTH
  });
});
