import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Switch, View } from 'react-native';
import { ThemedText } from '@/components/themed-text';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';

export function SharingButton({ children, onPress, selected, disabled }: {
  children: ReactNode; onPress: () => void; selected?: boolean; disabled?: boolean;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }}
      disabled={disabled} onPress={onPress} style={[styles.button, selected && { backgroundColor: colors.tint + '22' }]}>
      <ThemedText style={{ color: colors.tint }}>{children}</ThemedText>
    </Pressable>
  );
}

export function SharingSwitch({ label, accessibilityLabel, value, onChange, disabled }: {
  label: string; accessibilityLabel: string; value: boolean; onChange: (value: boolean) => void; disabled?: boolean;
}) {
  return (
    <View style={styles.row}>
      <ThemedText style={{ flex: 1 }}>{label}</ThemedText>
      <Switch accessibilityLabel={accessibilityLabel} value={value} onValueChange={onChange}
        disabled={disabled} style={{ minWidth: 44, minHeight: 44 }} />
    </View>
  );
}

const styles = StyleSheet.create({
  button: { minHeight: 44, minWidth: 44, justifyContent: 'center', paddingHorizontal: 8, borderRadius: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
});
