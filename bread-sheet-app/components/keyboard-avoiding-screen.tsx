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
 * `useSafeAreaInsets()` throws with no `<SafeAreaProvider>` above it — true at
 * the root in production but not under a bare unit-test render, and plenty of
 * this app's existing screen tests render without one. Catching the throw
 * keeps those tests working unchanged; `useSafeAreaInsets` calls its own
 * hooks before it ever throws, so this never skips a hook call between
 * renders.
 */
function useTopInsetOrZero(): number {
  try {
    return useSafeAreaInsets().top;
  } catch {
    return 0;
  }
}

/**
 * The one `KeyboardAvoidingView` wrapper for every screen/sheet with a
 * `TextInput` (P9-013 — see `docs/P9-013-findings.md`).
 *
 * This app's Android build draws edge-to-edge, so the window no longer
 * resizes around the keyboard the way `windowSoftInputMode="adjustResize"`
 * used to — `KeyboardAvoidingView` is the only thing left raising the
 * content. Several screens had `behavior={ios ? 'padding' : undefined}`; an
 * `undefined` `behavior` falls through to `KeyboardAvoidingView`'s `default:`
 * render branch, which applies no adjustment at all — those screens did
 * nothing whatsoever on Android (`computeKeyboardAvoidingBehavior` above is
 * never `undefined` for exactly this reason). `'height'` is used on Android
 * (not `'padding'`) because that's what every already-working screen in this
 * codebase used.
 *
 * `keyboardVerticalOffset` compensates for a visible header: `KeyboardAvoidingView`
 * compares its own *local* layout frame against the keyboard's *absolute*
 * window coordinate, so a screen under a header under-shrinks by exactly the
 * header's height unless told about it — the last field (reliably the submit
 * button) stays behind the keyboard otherwise. `useHeaderHeight()` can't
 * supply that number here (it reads a context this app's `Stack` never
 * provides, and throws); `getDefaultHeaderHeight` is the same library's
 * context-free estimate of the same value (`computeKeyboardVerticalOffset`
 * above) — close enough that any remaining error is scrollable, not a whole
 * header's worth.
 */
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
