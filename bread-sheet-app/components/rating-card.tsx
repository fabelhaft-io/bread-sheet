import type { ReactNode } from 'react';
import { Image } from 'expo-image';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { RatingEntry } from '@/features/ratings/types';
import { scoreTextColor, type ScoreTheme } from '@/lib/score-color';

// Displays a compact taste score badge, e.g. "7.5". TICKET-P9-015: colour
// comes from the shared `scoreTextColor` (the same function the product
// screen's slider badge uses) so both places stay WCAG-safe against the
// card background they actually sit on (`colors.background`).
export function ScoreBadge({ score, theme }: { score: number; theme: ScoreTheme }) {
  const label = score % 1 === 0 ? score.toFixed(1) : score.toString();
  const color = scoreTextColor(score, theme, 'small');
  return (
    <View style={[badgeStyles.pill, { borderColor: color }]}>
      <Text style={[badgeStyles.text, { color }]}>{label}</Text>
      <Text style={badgeStyles.outOf}>/10</Text>
    </View>
  );
}

const badgeStyles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    borderWidth: 1.5,
    borderRadius: 8,
    paddingHorizontal: 6,
    paddingVertical: 2,
    gap: 1,
  },
  text: { fontSize: 14, fontWeight: '700', lineHeight: 18 },
  outOf: { fontSize: 10, color: '#aaa', marginBottom: 1 },
});

export function ProductThumb({ image }: { image: string | null }) {
  if (image) {
    // `expo-image` with a memory+disk policy is what makes thumbnails survive
    // an offline launch — RN's own Image has no persistent cache (P8-002).
    return (
      <Image
        source={{ uri: image }}
        style={thumbStyles.image}
        contentFit="cover"
        cachePolicy="memory-disk"
      />
    );
  }
  return (
    <View style={thumbStyles.placeholder}>
      <Text style={thumbStyles.emoji}>🍞</Text>
    </View>
  );
}

const thumbStyles = StyleSheet.create({
  image: { width: 56, height: 56, borderRadius: 10 },
  placeholder: {
    width: 56,
    height: 56,
    borderRadius: 10,
    backgroundColor: '#f0ece4',
    alignItems: 'center',
    justifyContent: 'center',
  },
  emoji: { fontSize: 26 },
});

export function relativeTime(dateStr: string | Date): string {
  const date = typeof dateStr === 'string' ? new Date(dateStr) : dateStr;
  const diffMs = Date.now() - date.getTime();
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function RatingCard({
  entry,
  bg,
  borderColor,
  textColor,
  iconColor,
  pendingSync,
  memberName,
  detail,
  accessibilityLabel,
  theme,
  onPress,
}: {
  entry: Pick<RatingEntry, 'product' | 'score' | 'createdAt' | 'comment'>;
  memberName?: string;
  detail?: ReactNode;
  accessibilityLabel?: string;
  bg: string;
  borderColor?: string;
  textColor: string;
  iconColor: string;
  /** The rating is still sitting in the offline outbox (P8-004). */
  pendingSync?: boolean;
  theme: ScoreTheme;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity style={[cardStyles.card, { backgroundColor: bg }, borderColor && { borderColor, borderWidth: 1 }]} onPress={onPress} accessibilityRole="button" accessibilityLabel={accessibilityLabel} activeOpacity={0.7}>
      <ProductThumb image={entry.product.image} />
      <View style={cardStyles.info}>
        <Text style={[cardStyles.name, { color: textColor }]} numberOfLines={1}>
          {entry.product.name}
        </Text>
        {entry.product.brand ? (
          <Text style={[cardStyles.brand, { color: iconColor }]} numberOfLines={1}>
            {entry.product.brand}
          </Text>
        ) : null}
        {memberName !== undefined && <Text style={[cardStyles.brand, { color: iconColor }]}>{memberName}</Text>}
        <View style={cardStyles.scoreRow}>
          <ScoreBadge score={entry.score} theme={theme} />
          {!detail && <Text style={[cardStyles.time, { color: iconColor }]}>{relativeTime(entry.createdAt)}</Text>}
          {pendingSync ? (
            <Text testID={`rating-pending-sync-${entry.product.id}`} style={cardStyles.pendingSync}>
              ⏳ Not synced yet
            </Text>
          ) : null}
        </View>
        {detail}
        {entry.comment ? (
          <Text style={[cardStyles.comment, { color: iconColor }]} numberOfLines={2}>
            {'"'}{entry.comment}{'"'}
          </Text>
        ) : null}
      </View>
    </TouchableOpacity>
  );
}

export const cardStyles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 12,
    gap: 12,
  },
  info: { flex: 1, gap: 3 },
  name: { fontSize: 15, fontWeight: '600' },
  brand: { fontSize: 13 },
  scoreRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2, flexWrap: 'wrap' },
  time: { fontSize: 12 },
  pendingSync: { fontSize: 12, color: '#c98a1a', fontWeight: '600' },
  comment: { fontSize: 13, fontStyle: 'italic', marginTop: 2 },
  unverifiedBadge: { fontSize: 12, fontWeight: '600', marginTop: 2 },
});
