import { CameraView, useCameraPermissions } from 'expo-camera';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { ManualBarcodeSheet } from '@/components/manual-barcode-sheet';
import { isValidBarcode, sanitizeBarcodeInput } from '@/features/products/barcode';
import { useWindowClass } from '@/hooks/use-window-class';

/**
 * Symbologies the scanner accepts. The four retail codes were always here;
 * `itf14` (case packs) and `code128` (a lot of non-grocery goods) were added
 * with P6-006 — a code the camera refuses to read at all is indistinguishable
 * from a damaged label to the user, and both dead-ended before manual entry.
 * Anything that reads but fails `^\d{8,13}$` opens the manual sheet pre-filled.
 */
const BARCODE_TYPES = ['ean13', 'ean8', 'upc_a', 'upc_e', 'code128', 'itf14'] as const;

/**
 * How long a code we already acted on stays spent while it keeps being seen.
 *
 * Leaving the product screen (or closing the manual sheet) hands the camera
 * back the very label that opened it, and the scanner would re-fire on the
 * first frame — re-opening the screen the user is trying to leave, which makes
 * the scan tab impossible to get out of while the barcode is in view. Each
 * sighting refreshes the timer, so a code parked in front of the lens stays
 * spent indefinitely; taking the camera off it for longer than this re-arms it,
 * which is what a deliberate re-scan of the same product looks like. A
 * *different* code is never delayed.
 */
const RESCAN_GAP_MS = 1500;

export default function ScanScreen() {
  // The third element (`recheckPermission`) only *reads* the current OS
  // status, with no prompt — `useCameraPermissions` fetches it once on mount,
  // but never again, so a grant made from the Settings app (see below) would
  // otherwise stay invisible to this screen until a full app restart.
  const [permission, requestPermission, recheckPermission] = useCameraPermissions();
  const router = useRouter();

  // TICKET-P9-017 — the viewfinder used to be a hardcoded 260px square, and
  // the torch/manual-entry controls always sat below it. At `compact` both
  // stay exactly as before (the literal `VIEWFINDER_DEFAULT`, controls below
  // the frame) — a resize must not be observable there. From `medium` up the
  // frame is sized off the window's own shorter side (clamped so it never
  // reads as a postage stamp or an oversized banner), and when the window is
  // wider than it is tall the controls move beside the frame — into the dim
  // strip `overlayMiddle`'s row layout already leaves to its right — instead
  // of below it, where landscape leaves comparatively little vertical room.
  const { width, height, windowClass, isLandscape } = useWindowClass();
  const isCompact = windowClass === 'compact';
  const shorterSide = Math.min(width, height);
  const viewfinderSize = isCompact
    ? VIEWFINDER_DEFAULT
    : Math.max(VIEWFINDER_MIN, Math.min(VIEWFINDER_MAX, Math.round(shorterSide * 0.6)));
  const controlsBesideFrame = !isCompact && isLandscape;
  const scanLock = useRef(false);
  // The code we last acted on and when we last saw it. Refreshed by the camera
  // (which re-reports a visible code every frame) and by re-entering the screen.
  const spentScan = useRef<{ data: string; seenAt: number } | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [scanningActive, setScanningActive] = useState(true);
  const [manualVisible, setManualVisible] = useState(false);
  // Pre-fill for the sheet: the digits of a code that scanned but is not a
  // barcode we can look up (P6-006).
  const [manualSeed, setManualSeed] = useState('');
  const [manualSubtitle, setManualSubtitle] = useState<string | undefined>(undefined);

  // Whether this tab is the one currently focused. Needed by the AppState
  // listener below, which fires regardless of which tab is focused — it must
  // not re-check permission (or risk stepping on a screen that is not this
  // one) while the user has navigated elsewhere.
  const isFocusedRef = useRef(false);

  useFocusEffect(
    useCallback(() => {
      isFocusedRef.current = true;
      setScanningActive(true);
      scanLock.current = false;
      // Returning counts as a sighting: the code we just navigated to is still
      // in frame, and must not fire again the moment the camera wakes up.
      if (spentScan.current) spentScan.current.seenAt = Date.now();
      // BUG 3 (P9-013): a grant flipped on from the system Settings screen
      // (the only way out once Android stops offering the in-app dialog, see
      // the permission-denied branch below) must be noticed the moment the
      // user comes back to this tab — not only on a cold app restart.
      void recheckPermission();
      return () => {
        isFocusedRef.current = false;
        setScanningActive(false);
        scanLock.current = false;
      };
    }, [recheckPermission])
  );

  // BUG 3 (P9-013) — the gap `useFocusEffect` above cannot cover: returning
  // from the Settings app is an app-foreground event, not a navigation-focus
  // event. If this tab was already the focused one when the user backgrounded
  // the app to grant the permission, no blur/focus transition ever happens —
  // React Navigation never knew the app left — so the focus effect does not
  // re-run and the grant stays unnoticed until a cold restart. `recheckPermission`
  // only reads the current OS status (see the hook above); it cannot itself
  // open a prompt or feed the camera a frame, so re-running it here can
  // neither re-trigger a scan nor pop a permission dialog.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active' && isFocusedRef.current) {
        void recheckPermission();
      }
    });
    return () => subscription.remove();
  }, [recheckPermission]);

  const openManualEntry = useCallback(() => {
    setManualSeed('');
    setManualSubtitle(undefined);
    setManualVisible(true);
  }, []);

  const closeManualEntry = useCallback(() => {
    setManualVisible(false);
    scanLock.current = false;
    // Dismissing the sheet re-enables the camera on the same unreadable code;
    // count it as a sighting so the sheet doesn't spring straight back open.
    if (spentScan.current) spentScan.current.seenAt = Date.now();
  }, []);

  // What happens when a barcode is read, whether the camera decoded it or a
  // dev-only test seam injected it (TICKET-P9-003). Both callers go through
  // here so the two paths can never drift apart.
  const processScan = useCallback(
    (data: string, deliberate = false) => {
      // A code we already acted on that never left the frame — ignore it rather
      // than navigating back on top of the screen the user just came from. This
      // is checked BEFORE the burst lock: a suppressed sighting still has to
      // refresh the timer, or the code would re-arm itself while the lock is
      // swallowing the very frames that prove it is still in view.
      //
      // `deliberate` callers — today only the dev injection seam below — are
      // exempt: the suppression filters a label the camera keeps re-reporting,
      // and someone asking for a code by name is not that.
      const now = Date.now();
      const spent = spentScan.current;
      const isSpent = spent !== null && spent.data === data;
      if (!deliberate && isSpent && now - spent.seenAt < RESCAN_GAP_MS) {
        spent.seenAt = now;
        return;
      }

      if (scanLock.current) return;

      scanLock.current = true;
      // Either a new code, or one that was out of frame long enough to count as
      // a deliberate re-scan.
      spentScan.current = { data, seenAt: now };

      // A code the server would reject with `400 Invalid barcode format` — an
      // ITF-14 case code, a CODE-128 label, a partial read. Hand the user the
      // digits we did get in an editable field instead of a raw error (P6-006).
      if (!isValidBarcode(data)) {
        setManualSeed(sanitizeBarcodeInput(data));
        setManualSubtitle(
          "That code isn't a product barcode we can look up. Check the number under the barcode and correct it below."
        );
        setManualVisible(true);
        return;
      }

      router.push(`/(app)/product/gtin/${data}`);
      // Release the burst lock after navigation. Re-scanning the same code is
      // governed by RESCAN_GAP_MS above, not by this timer.
      setTimeout(() => { scanLock.current = false; }, 2000);
    },
    [router]
  );

  // TICKET-P9-003 — dev-only scan injection seam for the Maestro E2E suite.
  //
  // Maestro cannot control what the emulator camera sees, so the pixel-decode
  // step (CameraX → ML Kit) is the one link in the scan chain an on-device E2E
  // test cannot drive. Opening `breadsheet://scan?inject=<barcode>` in a __DEV__
  // build feeds the exact same `processScan` path the camera's onBarcodeScanned
  // callback uses — validation, navigation to `/(app)/product/gtin/<barcode>`
  // (TICKET-P6-009's resolver), and every downstream product-screen state are
  // exercised for real. The seam is dead in release builds (`__DEV__` is false
  // there), and the param is consumed on arrival so a later re-focus cannot
  // re-fire the same scan.
  const { inject } = useLocalSearchParams<{ inject?: string }>();
  const consumedInject = useRef<string | null>(null);
  const injectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The pending injection timer is cleared on UNMOUNT ONLY. Clearing it from the
  // injection effect's cleanup is what made the seam cancel its own scan:
  // `setParams` changes `inject`, which re-runs the effect, whose cleanup killed
  // the timer before it ever fired.
  useEffect(
    () => () => {
      if (injectTimer.current) clearTimeout(injectTimer.current);
    },
    []
  );

  useEffect(() => {
    if (!__DEV__) return;
    if (typeof inject !== 'string' || inject.length === 0) {
      // The param is gone (normally because we just cleared it) — re-arm so a
      // second injection of the same barcode in one session still fires.
      consumedInject.current = null;
      return;
    }
    // Guard re-entry for the case where clearing the param is a no-op: a scan is
    // injected once per arrival of the param, never once per render.
    if (consumedInject.current === inject) return;
    consumedInject.current = inject;
    router.setParams({ inject: undefined });
    // Defer out of the effect body so processScan's state updates aren't a
    // synchronous cascading render, and past the router's deep-link update.
    injectTimer.current = setTimeout(() => {
      injectTimer.current = null;
      processScan(inject, true);
    }, 0);
  }, [inject, processScan, router]);

  // "Can't scan this?" (TICKET-P6-008) — search by name is the other way out
  // of an unreadable label, alongside manual code entry. There is no route
  // for "Home, All-products scope, focused" so a param is the clean
  // mechanism: the Home tab reads `focusSearch` once, switches scope, and
  // clears it (see app/(tabs)/index.tsx).
  const openSearchByName = useCallback(() => {
    router.push({ pathname: '/(tabs)', params: { focusSearch: 'all' } });
  }, [router]);

  // Rendered in every permission state — manual entry must not require the
  // camera, which is the point of the ticket (web, denied permission, no
  // hardware at all).
  const manualEntry = (
    <>
      <TouchableOpacity
        testID="scan-manual-entry"
        style={styles.manualButton}
        onPress={openManualEntry}
      >
        <Text style={styles.manualButtonText}>⌨️  Enter code manually</Text>
      </TouchableOpacity>
      <TouchableOpacity
        testID="scan-search-by-name"
        style={styles.manualButton}
        onPress={openSearchByName}
      >
        <Text style={styles.manualButtonText}>🔎  Search by name</Text>
      </TouchableOpacity>
      <ManualBarcodeSheet
        visible={manualVisible}
        onClose={closeManualEntry}
        initialValue={manualSeed}
        subtitle={manualSubtitle}
      />
    </>
  );

  if (!permission) {
    return (
      <View style={styles.container}>
        <View style={styles.manualDock}>{manualEntry}</View>
      </View>
    );
  }

  if (!permission.granted) {
    // BUG 3 (P9-013): once the user has denied the in-app prompt enough times,
    // Android stops showing it at all — `canAskAgain` goes false, and calling
    // `requestPermission()` again just silently re-resolves to the same denied
    // status with no dialog, so "Allow Camera" looked like a dead button. The
    // only way back in at that point is the system Settings screen.
    const canAskAgain = permission.canAskAgain !== false;
    return (
      <View style={styles.container}>
        <Text style={styles.message} testID="scan-permission-message">
          {canAskAgain
            ? 'Camera access is needed to scan barcodes.'
            : "Camera access is turned off. You can allow it in your phone's settings."}
        </Text>
        <TouchableOpacity
          testID="scan-permission-action"
          style={styles.button}
          onPress={canAskAgain ? requestPermission : () => void Linking.openSettings()}
        >
          <Text style={styles.buttonText}>{canAskAgain ? 'Allow Camera' : 'Open settings'}</Text>
        </TouchableOpacity>
        <View style={styles.manualDock}>{manualEntry}</View>
      </View>
    );
  }

  function handleBarcodeScanned({ data }: { data: string }) {
    processScan(data);
  }

  return (
    <View style={styles.container}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        enableTorch={torchOn}
        onBarcodeScanned={scanningActive && !manualVisible ? handleBarcodeScanned : undefined}
        barcodeScannerSettings={{ barcodeTypes: [...BARCODE_TYPES] }}
      />

      {/* Dimmed overlay with viewfinder cutout */}
      <View style={[styles.overlay, { pointerEvents: 'none' }]}>
        <View style={styles.overlayTop} />
        <View style={[styles.overlayMiddle, { height: viewfinderSize }]}>
          <View style={styles.overlaySide} />
          <View testID="scan-viewfinder" style={[styles.viewfinder, { width: viewfinderSize, height: viewfinderSize }]}>
            <View style={[styles.corner, styles.cornerTL]} />
            <View style={[styles.corner, styles.cornerTR]} />
            <View style={[styles.corner, styles.cornerBL]} />
            <View style={[styles.corner, styles.cornerBR]} />
          </View>
          <View style={styles.overlaySide} />
        </View>
        <View style={styles.overlayBottom} />
      </View>

      <Text style={styles.hint}>Align barcode within the frame</Text>

      {/*
        BUG 4 (P9-013): the torch button and the manual-entry dock used to be
        two independently `position: 'absolute'`-ed views, each pinned by a
        guessed `bottom` offset — correct only as long as neither view's real
        height (which grows with the font scale, and the dock's with how many
        buttons it holds) exceeded the gap the two guesses happened to leave
        between them. One `bottomControls` column puts both in the same
        layout flow instead, so Yoga stacks them by their actual measured
        height and they structurally cannot overlap, at any font scale or
        screen size.
      */}
      <View
        testID="scan-bottom-controls"
        style={[styles.bottomControls, controlsBesideFrame && styles.controlsBesideFrame]}
      >
        <TouchableOpacity
          testID="scan-torch"
          style={styles.torchButton}
          onPress={() => setTorchOn(v => !v)}
        >
          <Text style={styles.torchText}>{torchOn ? '🔦 Off' : '🔦 On'}</Text>
        </TouchableOpacity>

        {manualEntry}
      </View>
    </View>
  );
}

// TICKET-P9-017: `VIEWFINDER_DEFAULT` is the literal, pre-ticket value — kept
// exactly as-is at `compact`. `VIEWFINDER_MIN`/`MAX` bound the shorter-side-
// derived size from `medium` up (see `viewfinderSize` above) so the frame
// never reads as too small to usefully aim at, or so large it crowds out
// the dim margin the corner markers need to read against.
const VIEWFINDER_DEFAULT = 260;
const VIEWFINDER_MIN = 200;
const VIEWFINDER_MAX = 340;
const OVERLAY_COLOR = 'rgba(0,0,0,0.55)';
const CORNER_SIZE = 24;
const CORNER_THICKNESS = 3;
const CORNER_COLOR = '#fff';

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
    alignItems: 'center',
    justifyContent: 'center',
  },
  message: {
    color: '#fff',
    fontSize: 16,
    textAlign: 'center',
    marginHorizontal: 32,
    marginBottom: 24,
  },
  button: {
    backgroundColor: '#0a7ea4',
    paddingHorizontal: 28,
    paddingVertical: 14,
    borderRadius: 10,
  },
  buttonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },

  // Overlay
  overlay: {
    ...StyleSheet.absoluteFill,
    flexDirection: 'column',
  },
  overlayTop: {
    flex: 1,
    backgroundColor: OVERLAY_COLOR,
  },
  overlayMiddle: {
    // height is overridden inline with the computed `viewfinderSize`.
    flexDirection: 'row',
  },
  overlaySide: {
    flex: 1,
    backgroundColor: OVERLAY_COLOR,
  },
  viewfinder: {
    // width/height are overridden inline with the computed `viewfinderSize`.
  },
  overlayBottom: {
    flex: 1,
    backgroundColor: OVERLAY_COLOR,
  },

  // Corner markers
  corner: {
    position: 'absolute',
    width: CORNER_SIZE,
    height: CORNER_SIZE,
  },
  cornerTL: {
    top: 0,
    left: 0,
    borderTopWidth: CORNER_THICKNESS,
    borderLeftWidth: CORNER_THICKNESS,
    borderColor: CORNER_COLOR,
  },
  cornerTR: {
    top: 0,
    right: 0,
    borderTopWidth: CORNER_THICKNESS,
    borderRightWidth: CORNER_THICKNESS,
    borderColor: CORNER_COLOR,
  },
  cornerBL: {
    bottom: 0,
    left: 0,
    borderBottomWidth: CORNER_THICKNESS,
    borderLeftWidth: CORNER_THICKNESS,
    borderColor: CORNER_COLOR,
  },
  cornerBR: {
    bottom: 0,
    right: 0,
    borderBottomWidth: CORNER_THICKNESS,
    borderRightWidth: CORNER_THICKNESS,
    borderColor: CORNER_COLOR,
  },

  hint: {
    position: 'absolute',
    bottom: '30%',
    color: 'rgba(255,255,255,0.7)',
    fontSize: 13,
  },
  // BUG 4 (P9-013): the torch button and the manual-entry dock used to be
  // two separately `position: 'absolute'`-ed views, each pinned by its own
  // guessed `bottom` offset — the camera-permission-granted branch now
  // stacks both inside one `bottomControls` column instead (see scan.tsx),
  // so neither guesses at the other's height and they structurally cannot
  // overlap, at any font scale or screen size. `torchButton` itself is no
  // longer separately positioned; it is laid out in the normal flow of that
  // column, same as the manual-entry buttons it sits above.
  bottomControls: {
    position: 'absolute',
    bottom: 14,
    alignSelf: 'center',
    alignItems: 'center',
    gap: 8,
  },
  // TICKET-P9-017 — medium/expanded + landscape only. `overlayMiddle` is
  // already a row (`overlaySide | viewfinder | overlaySide`) at every size,
  // so the dim strip to the right of the frame already exists; this just
  // docks the controls into it instead of below the frame, where landscape
  // leaves little vertical room. `bottom`/`alignSelf` are cleared (not
  // merely left set) so this genuinely replaces the bottom-center anchor
  // rather than fighting it.
  controlsBesideFrame: {
    bottom: undefined,
    alignSelf: undefined,
    top: 0,
    right: 14,
    height: '100%',
    justifyContent: 'center',
  },
  torchButton: {
    backgroundColor: 'rgba(255,255,255,0.15)',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 20,
  },
  torchText: {
    color: '#fff',
    fontSize: 14,
  },

  // Manual entry (P6-006). Sits below the torch so it is present in every
  // permission state, including the ones with no viewfinder at all. Still
  // used by itself (no torch button alongside it, so no overlap risk) in
  // the two permission states that never render the camera.
  manualDock: {
    position: 'absolute',
    bottom: 14,
    alignSelf: 'center',
    gap: 8,
  },
  manualButton: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.35)',
  },
  manualButtonText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
});
