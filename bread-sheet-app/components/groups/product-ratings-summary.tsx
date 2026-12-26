import { Pressable, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { ScoreBadge } from '@/components/rating-card';
import { ThemedText } from '@/components/themed-text';
import { Colors } from '@/constants/theme';
import { roundAverage } from '@/features/ratings/round-average';
import type { RatingEntry, RatingsSummary } from '@/features/ratings/types';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { SharingButton } from './sharing-controls';

export function ProductRatingsSummary({ mine, groups, global, pending, onEdit }: {
  mine?: RatingEntry | null;
  groups?: RatingsSummary['groups'];
  global?: RatingsSummary['global'];
  pending?: boolean;
  onEdit?: () => void;
}) {
  const router = useRouter();
  const theme = useColorScheme() ?? 'light';
  const colors = Colors[theme];
  if (!mine && !groups?.length && global?.average == null) return null;

  const stats = (average: number, count?: number) => (
    <View style={styles.stats}>
      <ScoreBadge score={roundAverage(average)} theme={theme} />
      {count !== undefined && <ThemedText>{count} {count === 1 ? 'rating' : 'ratings'}</ThemedText>}
    </View>
  );
  return (
    <View style={[styles.card, { borderColor: colors.icon + '44' }]} testID="product-ratings-summary">
      {mine && <View style={styles.row}>
        <View style={styles.stats}>
          <ThemedText type="defaultSemiBold" accessibilityRole="header">Your rating</ThemedText>
          <ScoreBadge score={mine.taste} theme={theme} />
        </View>
        {mine.comment ? <ThemedText>{mine.comment}</ThemedText> : null}
        <ThemedText style={styles.quiet}>{(mine.updatedAt ? 'Updated ' : '') + new Date(mine.updatedAt ?? mine.createdAt).toLocaleDateString()}</ThemedText>
        {pending && <ThemedText testID="product-pending-sync">Not synced yet</ThemedText>}
      </View>}
      {groups?.map((group) => <Pressable key={group.id} style={styles.row} accessibilityRole="button"
        onPress={() => router.push({ pathname: '/(app)/group/[id]', params: { id: group.id } })}>
        <View style={styles.stats}>
          <ThemedText type="defaultSemiBold">{group.name}</ThemedText>
          {stats(group.average, group.count)}
        </View>
        {group.top && <ThemedText>Highest: {group.top.taste} · {group.top.username ?? 'Unnamed member'}</ThemedText>}
      </Pressable>)}
      {global?.average != null && <View style={[styles.stats, styles.quiet]}>
        <ThemedText>Everyone</ThemedText>
        {stats(global.average, global.count)}
      </View>}
      {onEdit && <SharingButton primary onPress={onEdit}>{mine ? 'Update my rating' : 'Rate this product'}</SharingButton>}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignSelf: 'stretch', margin: 16, borderWidth: 1, borderRadius: 12, padding: 12, gap: 8 },
  stats: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 },
  row: { minHeight: 44, paddingVertical: 4, justifyContent: 'center' },
  quiet: { opacity: 0.75 },
});
