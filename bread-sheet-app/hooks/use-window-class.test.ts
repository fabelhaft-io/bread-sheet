import { act, renderHook, waitFor } from '@testing-library/react-native';
import { Dimensions } from 'react-native';

import {
  gridColumns,
  useWindowClass,
  windowClassForWidth,
  WINDOW_CLASS_MEDIUM_MIN,
  WINDOW_CLASS_EXPANDED_MIN,
} from './use-window-class';

function setWindow(width: number, height: number) {
  Dimensions.set({
    window: { width, height, scale: 1, fontScale: 1 },
    screen: { width, height, scale: 1, fontScale: 1 },
  });
}

describe('windowClassForWidth', () => {
  it('classes below 600 as compact', () => {
    expect(windowClassForWidth(0)).toBe('compact');
    expect(windowClassForWidth(320)).toBe('compact');
    expect(windowClassForWidth(412)).toBe('compact');
    expect(windowClassForWidth(WINDOW_CLASS_MEDIUM_MIN - 1)).toBe('compact');
  });

  it('classes 600-839 as medium', () => {
    expect(windowClassForWidth(WINDOW_CLASS_MEDIUM_MIN)).toBe('medium');
    expect(windowClassForWidth(673)).toBe('medium');
    expect(windowClassForWidth(WINDOW_CLASS_EXPANDED_MIN - 1)).toBe('medium');
  });

  it('classes 840+ as expanded', () => {
    expect(windowClassForWidth(WINDOW_CLASS_EXPANDED_MIN)).toBe('expanded');
    expect(windowClassForWidth(1280)).toBe('expanded');
  });
});

describe('gridColumns', () => {
  it('never returns fewer than 1 column', () => {
    expect(gridColumns(0, 280, 3)).toBe(1);
    expect(gridColumns(100, 280, 3)).toBe(1);
    expect(gridColumns(-50, 280, 3)).toBe(1);
  });

  it("reproduces the brief's 2 columns at medium, 3 at expanded, with a 280 dp card", () => {
    expect(gridColumns(320, 280, 3)).toBe(1); // compact phone
    expect(gridColumns(WINDOW_CLASS_MEDIUM_MIN, 280, 3)).toBe(2); // medium
    expect(gridColumns(839, 280, 3)).toBe(2); // just under expanded
    expect(gridColumns(WINDOW_CLASS_EXPANDED_MIN, 280, 3)).toBe(3); // expanded
  });

  it('never exceeds maxColumns even when the container is very wide', () => {
    expect(gridColumns(3000, 280, 3)).toBe(3);
  });

  it('respects a narrower container than the full window (e.g. beside a side rail)', () => {
    expect(gridColumns(680, 280, 3)).toBe(2);
  });
});

describe('useWindowClass', () => {
  const originalWindow = Dimensions.get('window');
  const originalScreen = Dimensions.get('screen');

  afterEach(async () => {
    await act(async () => {
      Dimensions.set({ window: originalWindow, screen: originalScreen });
    });
  });

  it.each([
    [412, 915, 'compact', false, false],
    [673, 841, 'medium', true, false],
    [1280, 800, 'expanded', true, true],
  ])('reports the layout options at %i × %i', async (width, height, windowClass, wide, isLandscape) => {
    setWindow(width, height);
    const { result } = await renderHook(() => useWindowClass());
    expect(result.current).toMatchObject({
      windowClass, useSideRail: wide, useDialogPresentation: wide, isLandscape,
    });
  });

  it('updates when the window reports a new size (fold/unfold, resize)', async () => {
    setWindow(412, 915);
    const { result } = await renderHook(() => useWindowClass());
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current.windowClass).toBe('compact');

    await act(async () => {
      setWindow(841, 673);
    });
    await waitFor(() => expect(result.current.windowClass).toBe('expanded'));
    expect(result.current.isLandscape).toBe(true);
  });
});
