import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { ThemedText } from '@/components/themed-text';
import { Colors } from '@/constants/theme';
import type { CategorySelection } from '@/features/categories/picker';
import { useColorScheme } from '@/hooks/use-color-scheme';

export function RatingCategoryField({ selection, suggestion, error, onBrowse, onClear, onSelectSeed }: {
  selection: CategorySelection | null;
  suggestion: CategorySelection | null;
  error: string | null;
  onBrowse: () => void;
  onClear: () => void;
  onSelectSeed: (seed: Extract<CategorySelection, { kind: 'seed' }>) => void;
}) {
  const colors = Colors[useColorScheme()];
  return (
    <View style={styles.categoryRow} testID="category-row">
      <ThemedText style={[styles.categoryLabel, { color: colors.icon }]}>Category</ThemedText>
      <View style={styles.categoryChipsRow}>
        {selection ? (
          <>
            <TouchableOpacity
              testID="category-chip-selected"
              style={[
                styles.categoryChip,
                { borderColor: colors.tint, backgroundColor: colors.tint + '18' },
              ]}
              onPress={onBrowse}
            >
              <Text style={[styles.categoryChipText, { color: colors.tint }]}>
                🏷 {selection.name}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              testID="category-chip-remove"
              accessibilityLabel="Remove category"
              hitSlop={8}
              style={styles.categoryRemoveBtn}
              onPress={onClear}
            >
              <Text style={[styles.categoryRemoveText, { color: colors.icon }]}>✕</Text>
            </TouchableOpacity>
          </>
        ) : suggestion?.kind === 'seed' ? (
          <TouchableOpacity
            testID="category-chip-suggestion"
            style={[styles.categoryChip, { borderColor: colors.tint }]}
            onPress={() => onSelectSeed(suggestion)}
          >
            <Text style={[styles.categoryChipText, { color: colors.tint }]}>
              + {suggestion.name}
            </Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            testID="category-chip-add"
            style={[styles.categoryChip, { borderColor: colors.icon + '55' }]}
            onPress={onBrowse}
          >
            <Text style={[styles.categoryChipText, { color: colors.icon }]}>+ Add category</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          testID="category-change-link"
          onPress={onBrowse}
        >
          <Text style={[styles.categoryChangeLink, { color: colors.tint }]}>
            {selection ? 'Change' : 'Browse'}
          </Text>
        </TouchableOpacity>
      </View>
      {error ? (
        <ThemedText testID="category-action-error" style={styles.errorText}>
          {error}
        </ThemedText>
      ) : null}
    </View>
  );
}

export const categoryFieldStyles = StyleSheet.create({
  categoryRow: {
    alignSelf: 'stretch',
    marginTop: 20,
    gap: 6,
  },
  categoryLabel: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  categoryChipsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
  },
  categoryChip: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  categoryChipText: {
    fontSize: 14,
    fontWeight: '600',
  },
  categoryRemoveBtn: {
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  categoryRemoveText: {
    fontSize: 15,
  },
  categoryChangeLink: {
    fontSize: 13,
    fontWeight: '600',
  },
  errorText: { color: '#e05c5c', fontSize: 14, textAlign: 'center', marginTop: 8 },
});
const styles = categoryFieldStyles;
