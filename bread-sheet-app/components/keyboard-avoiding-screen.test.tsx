import { render } from '@testing-library/react-native';
import { Platform, Text } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import {
  computeKeyboardAvoidingBehavior,
  computeKeyboardVerticalOffset,
  KeyboardAvoidingScreen,
} from './keyboard-avoiding-screen';

describe('computeKeyboardAvoidingBehavior', () => {
  it('is padding on iOS', () => {
    expect(computeKeyboardAvoidingBehavior('ios')).toBe('padding');
  });

  it('is height — never undefined — on Android', () => {
    // This is the bug: `behavior={ios ? 'padding' : undefined}` on five
    // screens meant Android got no keyboard adjustment at all (confirmed
    // from KeyboardAvoidingView's `render()`: an undefined `behavior` hits
    // the `default:` branch, which applies no height/padding change).
    expect(computeKeyboardAvoidingBehavior('android')).toBe('height');
    expect(computeKeyboardAvoidingBehavior('android')).not.toBeUndefined();
  });
});

describe('computeKeyboardVerticalOffset', () => {
  const layout = { width: 390, height: 844 };

  it('is 0 with no header, regardless of inset', () => {
    expect(computeKeyboardVerticalOffset(false, layout, 0)).toBe(0);
    expect(computeKeyboardVerticalOffset(false, layout, 48)).toBe(0);
  });

  it('is positive under a header — this is what makes the submit button clear the keyboard', () => {
    expect(computeKeyboardVerticalOffset(true, layout, 0)).toBeGreaterThan(0);
  });

  it('grows by exactly the safe-area top inset under a header', () => {
    const base = computeKeyboardVerticalOffset(true, layout, 0);
    const withInset = computeKeyboardVerticalOffset(true, layout, 48);
    expect(withInset).toBe(base + 48);
  });
});

describe('KeyboardAvoidingScreen', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  function setPlatform(os: 'ios' | 'android') {
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
  }

  it('renders its children on both platforms', async () => {
    for (const os of ['ios', 'android'] as const) {
      setPlatform(os);
      const { findByText } = await render(
        <KeyboardAvoidingScreen headerShown={false}>
          <Text>hello</Text>
        </KeyboardAvoidingScreen>,
      );
      expect(await findByText('hello')).toBeTruthy();
    }
  });

  it('does not throw with no SafeAreaProvider above it (the common case in this app’s screen tests)', async () => {
    await expect(
      render(
        <KeyboardAvoidingScreen headerShown>
          <Text>hello</Text>
        </KeyboardAvoidingScreen>,
      ),
    ).resolves.toBeTruthy();
  });

  it('still renders correctly with a real safe-area inset provided', async () => {
    const { findByText } = await render(
      <SafeAreaInsetsContext.Provider value={{ top: 48, bottom: 0, left: 0, right: 0 }}>
        <KeyboardAvoidingScreen headerShown>
          <Text>hello</Text>
        </KeyboardAvoidingScreen>
      </SafeAreaInsetsContext.Provider>,
    );
    expect(await findByText('hello')).toBeTruthy();
  });

  it('does not throw under a test file that replaces the whole safe-area module with a bare `useSafeAreaInsets` (no Context export) — the shape several existing screen tests already use', async () => {
    // Regression guard: an earlier version of this component read
    // `SafeAreaInsetsContext` directly via `useContext`, which crashed
    // `app/(tabs)/home-screen.test.tsx` (`jest.mock('react-native-safe-area-
    // context', () => ({ useSafeAreaInsets: () => ({...}) }))` — that mock
    // object has no `SafeAreaInsetsContext` key, so `useContext(undefined)`
    // threw. `jest.isolateModules` re-requires this component against that
    // exact mock shape without disturbing every other test in this file.
    const isolated: { Screen?: typeof KeyboardAvoidingScreen } = {};
    jest.isolateModules(() => {
      jest.doMock('react-native-safe-area-context', () => ({
        useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
      }));
      // jest.isolateModules needs a dynamic re-require here; a static `import` would
      // resolve once, before `jest.doMock` above has any effect.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const freshModule = require('./keyboard-avoiding-screen');
      isolated.Screen = freshModule.KeyboardAvoidingScreen;
    });
    const IsolatedScreen = isolated.Screen!;

    const { findByText } = await render(
      <IsolatedScreen headerShown>
        <Text>hello</Text>
      </IsolatedScreen>,
    );
    expect(await findByText('hello')).toBeTruthy();
  });
});
