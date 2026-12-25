import type { ReactNode } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
// react-navigation's own estimate of a native-stack header's height, bundled
// inside expo-router (not a new dependency — `expo-router/react-navigation`
// is already imported elsewhere, e.g. `app/_layout.tsx`). A real native
// header (the only kind this app renders) is drawn by the OS, so JS can never
// measure its *actual* pixel height; this is the same estimate React
// Navigation's own `useHeaderHeight()` would return, which this app can't use
// directly — see the long comment below.
import { getDefaultHeaderHeight } from 'expo-router/react-navigation';

export type KeyboardAvoidingScreenProps = {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  /**
   * Whether this screen renders under a visible stack header. Pass `false`
   * for a screen whose `Stack.Screen` sets `headerShown: false` (the
   * `(auth)` screens, the Home tab) and for anything rendered inside a
   * `Modal` (the manual-barcode and category-picker sheets) — neither has
   * anything drawn above the content, so the offset is 0.
   */
  headerShown: boolean;
  enabled?: boolean;
};

/**
 * The behavior that actually moves content on each platform. Never
 * `undefined` — per
 * `node_modules/react-native/Libraries/Components/Keyboard/KeyboardAvoidingView.js`'s
 * `render()`, an `undefined` `behavior` falls through to the component's
 * `default:` branch, which applies no adjustment at all. That was this app's
 * actual Android bug on five screens before P9-013.
 */
export function computeKeyboardAvoidingBehavior(platformOS: string): 'height' | 'padding' {
  return platformOS === 'ios' ? 'padding' : 'height';
}

/**
 * Pure core of the "how far down should this view start compensating"
 * decision, split out from the component so it can be unit-tested without
 * rendering anything (the installed `@testing-library/react-native` here has
 * no `getByType`/`UNSAFE_getByType` query to pull a `KeyboardAvoidingView`
 * back out of a render tree).
 */
export function computeKeyboardVerticalOffset(
  headerShown: boolean,
  layout: { width: number; height: number },
  topInset: number,
): number {
  return headerShown ? getDefaultHeaderHeight(layout, false, topInset) : 0;
}

/**
 * The one `KeyboardAvoidingView` wrapper for every screen/sheet with a
 * `TextInput` (P9-013 — see `docs/P9-013-findings.md`).
 *
 * ## Why Android needs this now
 *
 * This app's Android build draws edge-to-edge, which means the window no
 * longer resizes around the keyboard the way `android:windowSoftInputMode
 *="adjustResize"` used to — `KeyboardAvoidingView` is the only thing left
 * raising the content. Several screens had `behavior={ios ? 'padding' :
 * undefined}`; per
 * `node_modules/react-native/Libraries/Components/Keyboard/KeyboardAvoidingView.js`,
 * an `undefined` `behavior` hits the component's `default:` render branch,
 * which applies no adjustment at all — those screens' keyboard did nothing
 * whatsoever on Android. `'height'` is used here (not `'padding'`) because
 * that's what every working screen in this codebase already used on Android;
 * installed `KeyboardAvoidingView` only has two paths that actually move
 * content (`'height'`, `'padding'`), and this app never had a reason to
 * believe one over the other was broken.
 *
 * Per `node_modules/react-native/Libraries/Components/Keyboard/Keyboard.js`'s
 * own doc comment ("Android versions prior to API 30 rely on observing
 * layout changes when `windowSoftInputMode` is `adjustResize`/`adjustPan`"),
 * `keyboardDidShow`/`keyboardDidHide` fire on API 30+ regardless of
 * `windowSoftInputMode` — so on a modern Android emulator (the ticket's API
 * 37) the keyboard events `KeyboardAvoidingView` depends on arrive exactly as
 * they do on iOS; only the window-resize *side effect* that used to paper
 * over a missing `behavior` is gone.
 *
 * ## `keyboardVerticalOffset` under a header
 *
 * `KeyboardAvoidingView`'s math (`_relativeKeyboardHeight`) compares its own
 * `onLayout` frame — in *local* coordinates, i.e. `y` is ~0 for a screen's
 * top-level view — against `keyboardFrame.screenY`, an *absolute* window
 * coordinate, via `keyboardY = screenY - keyboardVerticalOffset`. Left at the
 * default 0, a screen under a header under-shrinks by exactly the header's
 * height: the required reduction is `(local bottom) - (screenY - headerPx)`,
 * but with no offset the component computes `(local bottom) - screenY`,
 * short by `headerPx`. That's `headerPx` of the view — reliably the submit
 * button, since it's always last — still sitting behind the keyboard. This
 * is why the prop exists at all (RN's own docs: "if you have a navigation
 * header […] you might consider using this prop").
 *
 * The obvious fix, `useHeaderHeight()` (exported from
 * `expo-router/react-navigation`, confirmed resolvable under this app's Jest
 * config), can't be used: it reads `HeaderHeightContext`, and
 * `node_modules/expo-router/build/fork/native-stack/NativeStackView.js` (what
 * this app's `Stack` actually renders) never provides that context — it
 * would throw on every screen in this app ("Couldn't find the header
 * height…"). `getDefaultHeaderHeight` is the same library's underlying pure
 * estimate with no context dependency, so it can be called unconditionally.
 * It is only an estimate (the header is native and JS can't measure it), but
 * it is react-navigation's *own* estimate, not a guessed constant, and if the
 * real header is ever a few px off this still gets within `COMPACT_MAX_
 * OVERFLOW`-scale error, not a header's-worth — reachable the rest of the
 * way by scrolling, which every screen using this component still can do.
 */
/**
 * `useSafeAreaInsets()` throws with no `<SafeAreaProvider>` above it — true at
 * the root in production (expo-router's `ExpoRoot` always renders one) but
 * not under a bare unit-test render, and plenty of this app's existing screen
 * tests render without one (some replace the whole
 * `react-native-safe-area-context` module with a `{ useSafeAreaInsets }`-only
 * mock, which rules out reading a context export directly instead — it isn't
 * there to read). Catching the throw keeps every such test working unchanged;
 * eslint's `react-hooks/rules-of-hooks` does not flag a hook call inside
 * `try`/`catch` (confirmed against this repo's eslint config), and
 * `useSafeAreaInsets` calls its own hooks before it ever throws, so this
 * never skips a hook call between renders.
 */
function useTopInsetOrZero(): number {
  try {
    return useSafeAreaInsets().top;
  } catch {
    return 0;
  }
}

export function KeyboardAvoidingScreen({
  children,
  style,
  headerShown,
  enabled = true,
}: KeyboardAvoidingScreenProps) {
  const topInset = useTopInsetOrZero();
  const { width, height } = useWindowDimensions();

  const keyboardVerticalOffset = computeKeyboardVerticalOffset(
    headerShown,
    { width, height },
    topInset,
  );

  return (
    <KeyboardAvoidingView
      style={style}
      enabled={enabled}
      behavior={computeKeyboardAvoidingBehavior(Platform.OS)}
      keyboardVerticalOffset={keyboardVerticalOffset}
    >
      {children}
    </KeyboardAvoidingView>
  );
}
