import { act, renderHook, waitFor } from '@testing-library/react-native';
import { Dimensions } from 'react-native';

import {
  gridColumns,
  useWindowClass,
  windowClassForWidth,
  WINDOW_CLASS_MEDIUM_MIN,
  WINDOW_CLASS_EXPANDED_MIN,
} from './use-window-class';

// `useWindowDimensions()` itself is real RN code that reads `Dimensions.get`
// and subscribes to `Dimensions`' change event (see
// `node_modules/react-native/Libraries/Utilities/useWindowDimensions.js`) —
// `Dimensions.set` is RN's own test seam for driving it, so these tests
// exercise the hook exactly as a real fold/unfold/resize would.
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
    // A 900dp window with a 220dp rail leaves 680dp for the grid — still 2
    // columns at a 280dp card, not 3, because the grid reads its own
    // measured width, not the window class.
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

  it('reports compact, no side rail, no dialog presentation at phone width', async () => {
    setWindow(412, 915);
    const { result } = await renderHook(() => useWindowClass());
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current.windowClass).toBe('compact');
    expect(result.current.useSideRail).toBe(false);
    expect(result.current.useDialogPresentation).toBe(false);
    expect(result.current.isLandscape).toBe(false);
  });

  it('reports medium with a side rail and dialog presentation at fold-unfolded width', async () => {
    setWindow(673, 841);
    const { result } = await renderHook(() => useWindowClass());
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current.windowClass).toBe('medium');
    expect(result.current.useSideRail).toBe(true);
    expect(result.current.useDialogPresentation).toBe(true);
  });

  it('reports expanded at tablet width and isLandscape when wider than tall', async () => {
    setWindow(1280, 800);
    const { result } = await renderHook(() => useWindowClass());
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current.windowClass).toBe('expanded');
    expect(result.current.isLandscape).toBe(true);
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
