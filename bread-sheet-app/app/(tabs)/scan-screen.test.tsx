import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AppState, Dimensions, Linking, StyleSheet } from 'react-native';

import ScanScreen from './scan';

/**
 * TICKET-P6-006: the scan tab must offer a way in that does not depend on the
 * camera at all, and a code that reads but is not a barcode we can look up must
 * become an editable field rather than an error.
 */

const mockPermission = jest.fn();
const requestPermission = jest.fn();
const recheckPermission = jest.fn();

/**
 * Router params the mocked `expo-router` hands back (TICKET-P9-003).
 *
 * `setParams` really mutates this object and re-renders every component that
 * read it, because that is what the real router does — and the injection seam
 * under test clears its own `?inject=` param. A mock that froze the params
 * would keep the seam's effect from ever re-running, so it would pass no matter
 * what the seam did; that is exactly how the "seam cancels its own scan" defect
 * reached a green suite.
 */
let mockParamsState: Record<string, string | undefined> = {};
const mockParamsSubscribers = new Set<() => void>();

function applyMockParams(next: Record<string, string | undefined>) {
  mockParamsState = { ...mockParamsState, ...next };
  for (const key of Object.keys(mockParamsState)) {
    if (mockParamsState[key] === undefined) delete mockParamsState[key];
  }
  mockParamsSubscribers.forEach((notify) => notify());
}

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  setParams: jest.fn(applyMockParams),
};

// Captured so the test can drive the scan callback and assert on the
// symbologies the camera was configured with.
let cameraProps: Record<string, any> = {};

jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  return {
    useRouter: () => mockRouter,
    // The screen only uses the focus effect to reset its scan lock.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run-once mock, deps intentionally empty
    useFocusEffect: (cb: () => unknown) => React.useEffect(() => cb(), []),
    // Subscribes so a `setParams` call re-renders the caller, like the real hook.
    useLocalSearchParams: () => {
      const [, forceRender] = React.useReducer((n: number) => n + 1, 0);
      React.useEffect(() => {
        mockParamsSubscribers.add(forceRender);
        return () => {
          mockParamsSubscribers.delete(forceRender);
        };
      }, [forceRender]);
      return mockParamsState;
    },
  };
});

jest.mock('expo-camera', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  return {
    useCameraPermissions: () => mockPermission(),
    CameraView: (props: Record<string, any>) => {
      cameraProps = props;
      return <View testID="camera-view" />;
    },
  };
});

beforeEach(() => {
  // The screen re-arms its scan lock on a timer; fake timers keep that from
  // outliving the test run.
  jest.useFakeTimers();
  jest.clearAllMocks();
  cameraProps = {};
  mockParamsState = {};
  mockParamsSubscribers.clear();
  mockPermission.mockReturnValue([{ granted: true }, requestPermission, recheckPermission]);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('ScanScreen', () => {
  it('offers manual entry when camera permission has not been granted', async () => {
    mockPermission.mockReturnValue([{ granted: false, canAskAgain: true }, requestPermission, recheckPermission]);
    await render(<ScanScreen />);

    expect(screen.getByTestId('scan-manual-entry')).toBeTruthy();
    expect(screen.queryByTestId('camera-view')).toBeNull();
  });

  it('offers manual entry before the permission state is known', async () => {
    mockPermission.mockReturnValue([null, requestPermission, recheckPermission]);
    await render(<ScanScreen />);

    expect(screen.getByTestId('scan-manual-entry')).toBeTruthy();
  });

  // TICKET-P6-008: "can't scan this?" offers search by name alongside manual
  // entry, in every permission state — same reasoning as manual entry itself.
  it('offers a "search by name" affordance in every permission state', async () => {
    mockPermission.mockReturnValue([{ granted: false, canAskAgain: true }, requestPermission, recheckPermission]);
    await render(<ScanScreen />);
    expect(screen.getByTestId('scan-search-by-name')).toBeTruthy();
  });

  // BUG 3 (P9-013): denying twice makes Android stop offering the in-app
  // dialog at all — `canAskAgain` goes false — and the only way back in is
  // the system Settings screen.
  describe('camera permission dead end (BUG 3, P9-013)', () => {
    it('asks the OS for the in-app prompt while it can still ask again', async () => {
      mockPermission.mockReturnValue([
        { granted: false, canAskAgain: true },
        requestPermission,
        recheckPermission,
      ]);
      await render(<ScanScreen />);

      expect(screen.getByText('Camera access is needed to scan barcodes.')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('scan-permission-action'));

      expect(requestPermission).toHaveBeenCalledTimes(1);
    });

    it('opens the system settings screen instead, once the OS will not ask again', async () => {
      const openSettingsSpy = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
      mockPermission.mockReturnValue([
        { granted: false, canAskAgain: false },
        requestPermission,
        recheckPermission,
      ]);
      await render(<ScanScreen />);

      expect(
        screen.getByText("Camera access is turned off. You can allow it in your phone's settings.")
      ).toBeTruthy();
      expect(screen.getByText('Open settings')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('scan-permission-action'));

      expect(openSettingsSpy).toHaveBeenCalledTimes(1);
      // Never falls back to the dead-end in-app prompt once settings is the
      // only real way back in.
      expect(requestPermission).not.toHaveBeenCalled();
      openSettingsSpy.mockRestore();
    });

    it('re-checks the OS permission on every focus, so a grant from Settings needs no app restart', async () => {
      mockPermission.mockReturnValue([
        { granted: false, canAskAgain: false },
        requestPermission,
        recheckPermission,
      ]);
      await render(<ScanScreen />);

      // The mocked `useFocusEffect` above runs its callback once on mount —
      // which is a focus — so the re-check already happened by here.
      expect(recheckPermission).toHaveBeenCalled();
    });

    it('re-checks the OS permission on returning from Settings, with no navigation focus event at all', async () => {
      // This is the gap the focus-based recheck above cannot cover: the tab
      // was already focused the whole time (this screen never blurred or
      // re-focused — the mocked `useFocusEffect` only ever runs once, on
      // mount), and the user left the app entirely to grant the permission
      // from the system Settings screen. Coming back is an AppState
      // foreground event, not a React Navigation focus event.
      mockPermission.mockReturnValue([
        { granted: false, canAskAgain: false },
        requestPermission,
        recheckPermission,
      ]);
      await render(<ScanScreen />);
      recheckPermission.mockClear();

      const changeHandler = (AppState.addEventListener as jest.Mock).mock.calls
        .filter(([type]) => type === 'change')
        .map(([, handler]) => handler)
        .at(-1);
      expect(changeHandler).toBeDefined();

      await act(async () => {
        changeHandler('background');
        changeHandler('active');
      });

      expect(recheckPermission).toHaveBeenCalled();
      // Neither re-check mechanism may itself open a prompt or feed a scan —
      // `recheckPermission` only reads the current OS status.
      expect(requestPermission).not.toHaveBeenCalled();
      expect(mockRouter.push).not.toHaveBeenCalled();
    });

    it('does not re-check permission on an app-foreground event while this tab is not focused', async () => {
      // Guards the scope of the fix: the listener must not act on behalf of a
      // screen the user has navigated away from.
      mockPermission.mockReturnValue([
        { granted: false, canAskAgain: false },
        requestPermission,
        recheckPermission,
      ]);
      const { unmount } = await render(<ScanScreen />);
      // Unmounting runs the focus effect's cleanup, which the mocked
      // `useFocusEffect` fires on real unmount — the same signal a real
      // blur would send.
      await unmount();
      recheckPermission.mockClear();

      const changeHandler = (AppState.addEventListener as jest.Mock).mock.calls
        .filter(([type]) => type === 'change')
        .map(([, handler]) => handler)
        .at(-1);

      if (changeHandler) {
        await act(async () => {
          changeHandler('active');
        });
      }

      expect(recheckPermission).not.toHaveBeenCalled();
    });
  });

  // BUG 4 (P9-013): the torch button and the manual-entry dock used to be two
  // independently absolute-positioned views, each pinned by a guessed
  // `bottom` offset that only happened to leave enough of a gap between them
  // at the font scale and screen size someone tested at. Unit tests cannot
  // measure real pixel layout, so these assert the structural guarantee the
  // fix actually relies on: both now live in one flow-laid-out parent, and
  // the torch button is no longer independently absolute-positioned, so Yoga
  // — not a guessed offset — is what keeps them apart, at any font scale.
  describe('torch / manual-entry dock layout (BUG 4, P9-013)', () => {
    it('lays the torch button and manual-entry dock out in the same flow container, not two independently positioned ones', async () => {
      await render(<ScanScreen />);

      const torch = screen.getByTestId('scan-torch');
      const manualEntry = screen.getByTestId('scan-manual-entry');
      const searchByName = screen.getByTestId('scan-search-by-name');

      // Siblings under one shared parent — not each anchored to the screen
      // independently of the other.
      expect(torch.parent).toBe(manualEntry.parent);
      expect(manualEntry.parent).toBe(searchByName.parent);
    });

    it('does not pin the torch button to its own absolute offset', async () => {
      await render(<ScanScreen />);

      const torchStyle = StyleSheet.flatten(screen.getByTestId('scan-torch').props.style);
      // The overlap this bug report described came from this exact pattern:
      // an independent `position: 'absolute'` + a hand-picked `bottom`,
      // sized against a guess about the other view's height rather than its
      // own parent's layout.
      expect(torchStyle.position).not.toBe('absolute');
    });
  });

  it('routes to the Home tab with the All-products scope focused', async () => {
    await render(<ScanScreen />);

    await fireEvent.press(screen.getByTestId('scan-search-by-name'));

    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/(tabs)',
      params: { focusSearch: 'all' },
    });
    // Every existing testID stays reachable — the affordance is additive.
    expect(screen.getByTestId('scan-manual-entry')).toBeTruthy();
  });

  it('opens the manual sheet and routes to the entered code', async () => {
    await render(<ScanScreen />);

    await fireEvent.press(screen.getByTestId('scan-manual-entry'));
    await fireEvent.changeText(screen.getByTestId('manual-barcode-input'), '4006381333931');
    await fireEvent.press(screen.getByTestId('manual-barcode-submit'));

    expect(mockRouter.push).toHaveBeenCalledWith('/(app)/product/gtin/4006381333931');
  });

  it('recognises itf14 and code128 alongside the four retail symbologies', async () => {
    await render(<ScanScreen />);

    expect(cameraProps.barcodeScannerSettings.barcodeTypes).toEqual(
      expect.arrayContaining(['ean13', 'ean8', 'upc_a', 'upc_e', 'code128', 'itf14'])
    );
  });

  it('routes a valid scanned code straight to the product screen', async () => {
    await render(<ScanScreen />);

    await fireEvent(screen.getByTestId('camera-view'), 'onBarcodeScanned', { data: '4006381333931' });

    expect(mockRouter.push).toHaveBeenCalledWith('/(app)/product/gtin/4006381333931');
    expect(screen.queryByTestId('manual-barcode-input')).toBeNull();
  });

  it('opens the manual sheet pre-filled when a scan fails server validation', async () => {
    await render(<ScanScreen />);

    // An ITF-14 case code: reads fine, but is 14 digits and would come back as
    // a bare `400 Invalid barcode format`.
    await fireEvent(screen.getByTestId('camera-view'), 'onBarcodeScanned', { data: '14006381333931' });

    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(screen.getByTestId('manual-barcode-input').props.value).toBe('1400638133393');
  });

  it('stops scanning while the manual sheet is open', async () => {
    await render(<ScanScreen />);

    await fireEvent.press(screen.getByTestId('scan-manual-entry'));

    expect(cameraProps.onBarcodeScanned).toBeUndefined();
  });

  /**
   * The code that has just been acted on must not fire again while it is still
   * in front of the lens. Pressing back from the product screen returns the
   * user to a camera pointed at the barcode they just rated, and re-navigating
   * on sight made the scan tab impossible to leave — which is how "back" from
   * the rating success card appeared to land on the rating screen again.
   */
  describe('re-scan suppression', () => {
    const CODE = '4006381333931';

    async function scan(data: string) {
      await fireEvent(screen.getByTestId('camera-view'), 'onBarcodeScanned', { data });
    }

    it('ignores the same code for as long as it keeps being seen', async () => {
      await render(<ScanScreen />);

      await scan(CODE);
      expect(mockRouter.push).toHaveBeenCalledTimes(1);

      // Each sighting refreshes the suppression window, so a code parked in
      // front of the camera never re-fires — not even once the 2 s burst lock
      // that used to be the only guard has expired.
      for (let i = 0; i < 5; i++) {
        await act(() => {
          jest.advanceTimersByTime(1000);
        });
        await scan(CODE);
      }

      expect(mockRouter.push).toHaveBeenCalledTimes(1);
    });

    it('re-arms the same code once it has been out of frame', async () => {
      await render(<ScanScreen />);

      await scan(CODE);
      expect(mockRouter.push).toHaveBeenCalledTimes(1);

      // No sightings for longer than the re-arm gap: the user took the camera
      // off the label and put it back, which is a deliberate re-scan.
      await act(() => {
        jest.advanceTimersByTime(2000);
      });
      await scan(CODE);

      expect(mockRouter.push).toHaveBeenCalledTimes(2);
    });

    it('never delays a different code', async () => {
      await render(<ScanScreen />);

      await scan(CODE);
      await act(() => {
        jest.advanceTimersByTime(2000);
      });
      await scan('5000112637939');

      expect(mockRouter.push).toHaveBeenNthCalledWith(2, '/(app)/product/gtin/5000112637939');
    });

    it('never suppresses the dev injection seam, which is a deliberate request', async () => {
      // The Maestro flows drive `breadsheet://scan?inject=<barcode>`; asking for
      // a code by name is not the camera re-reporting a label that never left
      // the frame, so it must go through even while that code is suppressed.
      mockParamsState = { inject: CODE };
      await render(<ScanScreen />);
      // The seam defers past the router's deep-link update via setTimeout(0).
      await act(() => {
        jest.advanceTimersByTime(0);
      });
      expect(mockRouter.push).toHaveBeenCalledTimes(1);

      // The camera never stopped looking at it. Each of these sightings is
      // swallowed and refreshes the suppression window, so by the time the
      // burst lock expires the code is still very much suppressed.
      for (let i = 0; i < 5; i++) {
        await act(() => {
          jest.advanceTimersByTime(500);
        });
        await scan(CODE);
      }
      expect(mockRouter.push).toHaveBeenCalledTimes(1);

      await act(() => {
        applyMockParams({ inject: CODE });
      });
      await act(() => {
        jest.runAllTimers();
      });

      expect(mockRouter.push).toHaveBeenCalledTimes(2);
    });

    it('does not re-open the manual sheet for the code that opened it', async () => {
      await render(<ScanScreen />);

      // An ITF-14 case code: the sheet opens pre-filled instead of navigating.
      await scan('14006381333931');
      expect(screen.getByTestId('manual-barcode-input')).toBeTruthy();

      // Dismissing it re-enables the camera, which is still looking at that
      // same unreadable code.
      await fireEvent.press(screen.getByTestId('manual-barcode-backdrop'));
      await act(() => {
        jest.advanceTimersByTime(1000);
      });
      await scan('14006381333931');

      expect(screen.queryByTestId('manual-barcode-input')).toBeNull();
      expect(mockRouter.push).not.toHaveBeenCalled();
    });
  });

  // TICKET-P9-003 — the dev-only injection seam the Maestro E2E flow drives via
  // `breadsheet://scan?inject=<barcode>`: it must go through the same routing as
  // a real camera scan, not a separate test-only code path.
  //
  // These run against a router mock whose `setParams` really mutates the params
  // and re-renders (see the top of this file). That re-render is the seam's own
  // doing, and it must not cancel the scan it just started.
  it('injects a scanned barcode from the dev ?inject= param straight to the product screen', async () => {
    mockParamsState = { inject: '4006381333931' };
    await render(<ScanScreen />);

    // The seam defers past the router's deep-link update via setTimeout(0).
    await act(() => {
      jest.runAllTimers();
    });

    expect(mockRouter.setParams).toHaveBeenCalledWith({ inject: undefined });
    expect(mockRouter.push).toHaveBeenCalledWith('/(app)/product/gtin/4006381333931');
  });

  it('consumes the inject param and still completes the scan it started', async () => {
    mockParamsState = { inject: '4006381333931' };
    await render(<ScanScreen />);

    await act(() => {
      jest.runAllTimers();
    });

    // The param really is gone from the router's state — the seam is spent, so
    // a re-focus cannot replay the scan…
    expect(mockParamsState.inject).toBeUndefined();
    // …and the re-render that clearing it caused did not cancel the pending
    // scan, nor let it fire twice.
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
    expect(mockRouter.setParams).toHaveBeenCalledTimes(1);
  });

  it('routes a dev-injected non-lookupable code to the manual sheet, like a real scan', async () => {
    mockParamsState = { inject: '14006381333931' };
    await render(<ScanScreen />);

    await act(() => {
      jest.runAllTimers();
    });

    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(screen.getByTestId('manual-barcode-input').props.value).toBe('1400638133393');
  });

  it('stays inert when no inject param is present', async () => {
    await render(<ScanScreen />);

    await act(() => {
      jest.runAllTimers();
    });

    expect(mockRouter.setParams).not.toHaveBeenCalled();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  // TICKET-P9-017 — the viewfinder is sized off the window's shorter side
  // from `medium` up, and the controls move beside the frame instead of
  // below it once the window is wider than it is tall. `compact` must stay
  // the literal pre-ticket 260px square regardless of shape.
  describe('viewfinder/controls layout (TICKET-P9-017)', () => {
    function setWindow(width: number, height: number) {
      Dimensions.set({
        window: { width, height, scale: 1, fontScale: 1 },
        screen: { width, height, scale: 1, fontScale: 1 },
      });
    }

    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');

    afterEach(async () => {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen });
      });
    });

    it('keeps the controls below the frame at compact, even in a landscape shape', async () => {
      setWindow(568, 320); // compact (<600) but wider than tall
      await render(<ScanScreen />);
      const controlsStyle = StyleSheet.flatten(screen.getByTestId('scan-bottom-controls').props.style);
      expect(controlsStyle.bottom).toBe(14);
      expect(controlsStyle.right).toBeUndefined();
    });

    it('stays the literal 260px square at compact regardless of shape', async () => {
      setWindow(568, 320);
      await render(<ScanScreen />);
      const viewfinderStyle = StyleSheet.flatten(screen.getByTestId('scan-viewfinder').props.style);
      expect(viewfinderStyle.width).toBe(260);
      expect(viewfinderStyle.height).toBe(260);
    });

    it('sizes the viewfinder off the shorter side from medium up', async () => {
      setWindow(841, 673); // shorter side 673 -> round(673 * 0.6) = 404, clamped to MAX (340)
      await render(<ScanScreen />);
      const viewfinderStyle = StyleSheet.flatten(screen.getByTestId('scan-viewfinder').props.style);
      expect(viewfinderStyle.width).toBe(340);
      expect(viewfinderStyle.height).toBe(340);
    });

    it('moves the controls beside the frame at medium+ when the window is wider than tall', async () => {
      setWindow(841, 673); // expanded, landscape
      await render(<ScanScreen />);
      const controlsStyle = StyleSheet.flatten(screen.getByTestId('scan-bottom-controls').props.style);
      expect(controlsStyle.right).toBe(14);
      expect(controlsStyle.bottom).toBeUndefined();
    });

    it('keeps the controls below the frame at medium+ when the window is taller than wide', async () => {
      setWindow(673, 841); // medium, portrait
      await render(<ScanScreen />);
      const controlsStyle = StyleSheet.flatten(screen.getByTestId('scan-bottom-controls').props.style);
      expect(controlsStyle.bottom).toBe(14);
      expect(controlsStyle.right).toBeUndefined();
    });
  });
});
