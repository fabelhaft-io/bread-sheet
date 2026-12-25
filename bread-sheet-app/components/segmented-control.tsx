import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

/**
 * TICKET-P9-015 — a small, reusable segmented control.
 *
 * Home's Mine/All-products search scope used two free-floating pills that
 * looked almost identical to the category chip row beneath them, at a touch
 * height well under the 44px minimum. This is a proper segmented control:
 * one joined group, ≥44px tall segments, `accessibilityRole="button"` +
 * `accessibilityState={{ selected }}` per segment (the same pattern this
 * app's category chips already use), and text that's free to wrap rather
 * than clip — tested at font scale 2.0 and a 320px-wide screen.
 */
export interface SegmentedControlOption<T extends string> {
  value: T;
  label: string;
  testID: string;
}

export interface SegmentedControlProps<T extends string> {
  options: SegmentedControlOption<T>[];
  value: T;
  onChange: (value: T) => void;
  tint: string;
  iconColor: string;
  backgroundColor: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  tint,
  iconColor,
  backgroundColor,
}: SegmentedControlProps<T>) {
  return (
    <View style={[styles.container, { backgroundColor }]}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <TouchableOpacity
            key={option.value}
            testID={option.testID}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            style={[styles.segment, selected && { backgroundColor: tint + '22' }]}
            onPress={() => onChange(option.value)}
          >
            <Text
              style={[styles.label, { color: selected ? tint : iconColor }]}
            >
              {option.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    borderRadius: 10,
    padding: 3,
    gap: 3,
  },
  segment: {
    flex: 1,
    minHeight: 44,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
});
