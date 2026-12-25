import { Alert, Platform } from 'react-native';

import { confirmAction } from './confirm';

/**
 * TICKET-P6-002 Slice B pulled this out of the two existing copy-pasted
 * `window.confirm` / `Alert.alert` branches (`profile.tsx`'s sign-out,
 * `manage-categories.tsx`'s delete) into one shared helper, since the group
 * detail screen needed it more than twice (delete group, leave, kick,
 * remove admin, regenerate code).
 */

describe('confirmAction', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { get: () => originalOS });
    jest.restoreAllMocks();
  });

  // jest-expo's `window` is not a real browser global — it has no
  // `confirm` method to spy on, so one is installed directly (and removed
  // after each test).
  function stubWindowConfirm(result: boolean) {
    const fn = jest.fn().mockReturnValue(result);
    (window as unknown as { confirm: typeof fn }).confirm = fn;
    return fn;
  }

  it('calls onConfirm when the user confirms on web', () => {
    Object.defineProperty(Platform, 'OS', { get: () => 'web' });
    const confirmSpy = stubWindowConfirm(true);
    const onConfirm = jest.fn();

    confirmAction({ title: 'Delete group', message: 'Gone for good.' }, onConfirm);

    expect(confirmSpy).toHaveBeenCalledWith('Delete group\n\nGone for good.');
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('does not call onConfirm when the user cancels on web', () => {
    Object.defineProperty(Platform, 'OS', { get: () => 'web' });
    stubWindowConfirm(false);
    const onConfirm = jest.fn();

    confirmAction({ title: 'Delete group', message: 'Gone for good.' }, onConfirm);

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('routes through Alert.alert with Cancel + the confirm label on native', () => {
    Object.defineProperty(Platform, 'OS', { get: () => 'ios' });
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const onConfirm = jest.fn();

    confirmAction({ title: 'Remove member', message: 'They keep their ratings.', confirmLabel: 'Remove' }, onConfirm);

    expect(alertSpy).toHaveBeenCalledWith(
      'Remove member',
      'They keep their ratings.',
      expect.arrayContaining([
        expect.objectContaining({ text: 'Cancel', style: 'cancel' }),
        expect.objectContaining({ text: 'Remove', style: 'destructive' }),
      ]),
    );

    // Pressing the non-cancel button runs onConfirm.
    const buttons = alertSpy.mock.calls[0][2] as { text: string; onPress?: () => void }[];
    buttons.find((b) => b.text === 'Remove')?.onPress?.();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('uses style "default" (not red) when destructive is false', () => {
    Object.defineProperty(Platform, 'OS', { get: () => 'android' });
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

    confirmAction(
      { title: 'Make admin', message: 'They can manage members.', confirmLabel: 'Make admin', destructive: false },
      jest.fn(),
    );

    const buttons = alertSpy.mock.calls[0][2] as { text: string; style?: string }[];
    expect(buttons.find((b) => b.text === 'Make admin')?.style).toBe('default');
  });
});
