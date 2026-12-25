import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { ThemedText } from '@/components/themed-text';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';

export function SharingButton({ children, onPress, primary, disabled }: {
  children: ReactNode; onPress: () => void; primary?: boolean; disabled?: boolean;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={[styles.button, { borderColor: colors.tint }, primary && { backgroundColor: colors.tint }, disabled && { opacity: 0.5 }]}>
      <Text style={[styles.buttonText, { color: primary ? colors.background : colors.tint }]}>{children}</Text>
    </Pressable>
  );
}

export function SharingSwitch({ label, badge, accessibilityLabel, value, onChange, disabled }: {
  label: string; badge?: ReactNode; accessibilityLabel: string; value: boolean;
  onChange: (value: boolean) => void; disabled?: boolean;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  return (
    <Pressable style={styles.row} accessibilityRole="switch" accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }} disabled={disabled} onPress={() => onChange(!value)}>
      <ThemedText style={{ flex: 1 }}>{label}</ThemedText>
      {badge}
      <View pointerEvents="none" aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Switch value={value} disabled={disabled} accessible={false} tabIndex={-1} thumbColor="#ffffff"
          trackColor={{ false: colors.icon + '99', true: Colors.light.tint }} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { minHeight: 44, justifyContent: 'center', alignItems: 'center', padding: 12, borderWidth: 1, borderRadius: 10 },
  buttonText: { fontSize: 14, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
});
