import { Pressable, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { ThemedText } from '@/components/themed-text';
import { Colors } from '@/constants/theme';
import type { RatingsSummary } from '@/features/ratings/types';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { scoreTextColor } from '@/lib/score-color';

export function ProductRatingsSummary({ summary }: { summary: RatingsSummary | null }) {
  const router = useRouter();
  const theme = useColorScheme() ?? 'light';
  const colors = Colors[theme];
  const global = summary?.global;
  if (!summary || (global?.average == null && !summary.groups.length)) return null;
  const stats = (average: number, count?: number) => (
    <ThemedText>
      <ThemedText style={{ color: scoreTextColor(average, theme, 'small') }}>{average.toFixed(1)}/10</ThemedText>
      {count !== undefined && ` · ${count} ${count === 1 ? 'rating' : 'ratings'}`}
    </ThemedText>
  );
  return (
    <View style={[styles.card, { borderColor: colors.icon + '44' }]} testID="product-ratings-summary">
      <ThemedText type="defaultSemiBold">Ratings</ThemedText>
      {summary.groups.map((group) => <Pressable key={group.id} style={styles.row} accessibilityRole="button"
        onPress={() => router.push({ pathname: '/(app)/group/[id]', params: { id: group.id } })}>
        <View style={styles.stats}>
          <ThemedText type="defaultSemiBold">{group.name}</ThemedText>
          {stats(group.average, group.count)}
        </View>
        {group.top && <ThemedText>Highest: {group.top.taste} · {group.top.username ?? 'Unnamed member'}</ThemedText>}
      </Pressable>)}
      {global?.average != null && <View style={styles.row}>
        <View style={styles.stats}>
          <ThemedText type="defaultSemiBold">Everyone</ThemedText>
          {stats(global.average, global.count)}
        </View>
      </View>}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignSelf: 'stretch', marginTop: 20, borderWidth: 1, borderRadius: 12, padding: 12 },
  stats: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 8 },
  row: { minHeight: 44, paddingVertical: 4, justifyContent: 'center' },
});
