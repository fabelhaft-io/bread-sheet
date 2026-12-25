import { Alert, Platform } from 'react-native';

/**
 * `Alert.alert` does nothing on web (TICKET-P6-002 Slice B — the group
 * detail screen's admin actions are the first place this pattern is needed
 * more than twice: delete group, leave group, remove member, remove admin,
 * and the "regenerate invalidates the old code" warning). Shared here rather
 * than copy-pasted again, following the existing `window.confirm` /
 * `Alert.alert` branch already used by `app/(tabs)/profile.tsx`'s sign-out
 * confirmation and `app/(app)/manage-categories.tsx`'s delete confirmation —
 * neither is touched by this change, so their behaviour is unaffected.
 */
export interface ConfirmOptions {
  title: string;
  message: string;
  /** Label of the destructive/affirming action. Defaults to `'OK'`. */
  confirmLabel?: string;
  /** Native-only: renders the confirm button in red. Defaults to `true`. */
  destructive?: boolean;
}

export function confirmAction(options: ConfirmOptions, onConfirm: () => void): void {
  const { title, message, confirmLabel = 'OK', destructive = true } = options;
  if (Platform.OS === 'web') {
    // window.confirm has no separate title — fold it into the message, same
    // convention as the two existing call sites this replaces.
    if (window.confirm(`${title}\n\n${message}`)) onConfirm();
    return;
  }
  Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: confirmLabel, style: destructive ? 'destructive' : 'default', onPress: onConfirm },
  ]);
}
