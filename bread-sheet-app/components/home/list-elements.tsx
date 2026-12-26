import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { SPACING_COMPACT } from '@/constants/spacing';

export function SectionHeader({ title, compact, inline }: { title: string; compact: boolean; inline?: boolean }) {
  return (
    <Text accessibilityRole="header" style={[sectionStyles.header, compact && sectionStyles.headerCompact, inline && sectionStyles.inline]}>
      {title.toUpperCase()}
    </Text>
  );
}

const sectionStyles = StyleSheet.create({
  header: {
    fontSize: 13,
    fontWeight: '500',
    color: '#8E8E93',
    marginHorizontal: 16,
    marginTop: 24,
    marginBottom: 8,
    letterSpacing: 0.4,
  },
  inline: { marginHorizontal: 0, marginTop: 0, marginBottom: 0, flexShrink: 1 },
  headerCompact: {
    marginTop: SPACING_COMPACT.sectionPaddingV,
    marginBottom: SPACING_COMPACT.tightGap,
  },
});

export function EmptyState({
  icon,
  message,
  color,
  testID,
  action,
}: {
  icon: string;
  message: string;
  color: string;
  testID?: string;
  /** Optional next-step CTA, e.g. "Search all products →" (TICKET-P6-008). */
  action?: { testID: string; label: string; onPress: () => void; color: string };
}) {
  return (
    <View style={emptyStyles.container} testID={testID}>
      <Text style={emptyStyles.icon}>{icon}</Text>
      <Text style={[emptyStyles.text, { color }]}>{message}</Text>
      {action ? (
        <TouchableOpacity testID={action.testID} onPress={action.onPress}>
          <Text style={[emptyStyles.actionText, { color: action.color }]}>{action.label}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const emptyStyles = StyleSheet.create({
  container: {
    marginHorizontal: 16,
    paddingVertical: 24,
    alignItems: 'center',
    gap: 8,
  },
  icon: { fontSize: 36 },
  text: { fontSize: 14, textAlign: 'center', lineHeight: 20, opacity: 0.7 },
  actionText: { fontSize: 14, fontWeight: '600', marginTop: 4 },
});
