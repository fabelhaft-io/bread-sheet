import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';

export function CategoryChipButton({ children, selected, disabled, testID, onPress }: {
  children: string; selected: boolean; disabled?: boolean; testID?: string; onPress: () => void;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  return (
    <TouchableOpacity testID={testID} accessibilityRole="button" accessibilityState={{ selected, disabled }}
      disabled={disabled} onPress={onPress}
      style={[styles.chip, selected && { backgroundColor: colors.tint + '22', borderColor: colors.tint }]}>
      <Text style={[styles.text, { color: selected ? colors.tint : colors.icon }]}>{children}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  chip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 14, borderWidth: 1, borderColor: 'transparent' },
  text: { fontSize: 13, fontWeight: '600' },
});
