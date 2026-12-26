import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from 'react-native';

import { CategoryChipButton } from '@/components/category-chip-button';
import { EmptyState, SectionHeader } from '@/components/home/list-elements';
import { RatingCard, cardStyles } from '@/components/rating-card';
import { ResponsiveGrid } from '@/components/responsive/responsive-grid';
import { SegmentedControl, type SegmentedControlOption } from '@/components/segmented-control';
import { SPACING_COMPACT } from '@/constants/spacing';
import { Colors } from '@/constants/theme';
import {
  ALL_FILTER, UNCATEGORIZED_CHIP_ID, buildCategoryChips, isSelectionVisible,
  type CategoryChip, type CategoryFilterSelection,
} from '@/features/categories/filter';
import type { GroupProduct } from '@/features/groups/types';
import { groupRatedRows, selectRatedRows, type HomeRatedRow, type HomeScope, type HomeSort } from '@/features/home/rated-products';
import { roundAverage } from '@/features/ratings/round-average';
import type { RatingEntry } from '@/features/ratings/types';
import { formatApiError } from '@/lib/format-error';
import { categoryFilterCache, homeSortCache, type ResourceCache } from '@/lib/offline/caches';

function CategoryChipRow({
  chips,
  selection,
  onSelect,
  compact,
}: {
  chips: CategoryChip[];
  selection: CategoryFilterSelection;
  onSelect: (next: CategoryFilterSelection) => void;
  compact: boolean;
}) {
  return (
    <ScrollView
      testID="category-chip-row"
      horizontal
      showsHorizontalScrollIndicator={false}
      style={[chipRowStyles.container, compact && chipRowStyles.compact]}
      contentContainerStyle={chipRowStyles.content}
    >
      <CategoryChipButton testID="category-chip-all" selected={selection.kind === 'all'} onPress={() => onSelect(ALL_FILTER)}>
        All
      </CategoryChipButton>
      {chips.map((chip) => {
        const isUncategorized = chip.id === UNCATEGORIZED_CHIP_ID;
        const next: CategoryFilterSelection = isUncategorized
          ? { kind: 'uncategorized' }
          : { kind: 'category', id: chip.id, name: chip.name };
        const selected =
          (isUncategorized && selection.kind === 'uncategorized') ||
          (selection.kind === 'category' && selection.id === chip.id);
        return (
          <CategoryChipButton key={chip.id}
            testID={isUncategorized ? 'category-chip-uncategorized' : `category-chip-${chip.id}`}
            selected={selected} onPress={() => onSelect(next)}>
            {`${chip.name} (${chip.count})`}
          </CategoryChipButton>
        );
      })}
    </ScrollView>
  );
}

const chipRowStyles = StyleSheet.create({
  // Sits between the "My ratings" heading (which brings its own bottom gap) and the first card.
  container: {
    marginBottom: 12,
  },
  compact: { marginBottom: SPACING_COMPACT.tightGap },
  content: {
    paddingHorizontal: 16,
    gap: 8,
    flexDirection: 'row',
  },
});

const SORT_OPTIONS: SegmentedControlOption<HomeSort>[] = [
  { value: 'newest', label: 'Newest', testID: 'home-sort-newest' },
  { value: 'best', label: 'Best', testID: 'home-sort-best' },
];
const PAGE_SIZE = 30;

function usePreference<T>(cache: ResourceCache<T>, fallback: T) {
  const [value, setValue] = useState(() => cache.peek() ?? fallback);
  useEffect(() => {
    let active = true;
    void cache.read().then(() => {
      if (active) setValue(cache.peek() ?? fallback);
    });
    return () => { active = false; };
  }, [cache, fallback]);
  const update = useCallback((next: T) => {
    setValue(next);
    void cache.write(next);
  }, [cache]);
  return [value, update] as const;
}

interface RatedListProps {
  scope: HomeScope;
  ratings: RatingEntry[] | null;
  groupProducts: GroupProduct[] | undefined;
  query: string;
  loadingRatings: boolean;
  ratingsError: unknown;
  offline: boolean;
  compact: boolean;
  theme: keyof typeof Colors;
  isQueued: (id: string) => boolean;
  openAll: () => void;
  openProduct: (id: string) => void;
}

export function RatedList(props: RatedListProps) {
  const { scope, ratings, groupProducts, query, loadingRatings, ratingsError, offline, compact, theme, openAll } = props;
  const colors = Colors[theme];
  const { fontScale } = useWindowDimensions();
  const [sort, setSort] = usePreference<HomeSort>(homeSortCache, 'newest');
  const [storedSelection, setSelection] = usePreference(categoryFilterCache, ALL_FILTER);
  const groups = scope === 'groups';
  const rows = useMemo(() => groups ? (groupProducts && groupRatedRows(groupProducts)) : ratings, [groups, groupProducts, ratings]);
  const chips = useMemo(() => buildCategoryChips(rows ?? []), [rows]);
  const selection = isSelectionVisible(storedSelection, chips) ? storedSelection : ALL_FILTER;
  useEffect(() => {
    if ((groups || (scope === 'mine' && rows)) && selection !== storedSelection) setSelection(ALL_FILTER);
  }, [groups, scope, rows, selection, storedSelection, setSelection]);
  const results = useMemo(() => selectRatedRows(rows ?? [], query, selection, sort), [rows, query, selection, sort]);
  if (scope === 'all') return null;

  const title = groups ? 'Group Ratings' : 'My Ratings';
  let content;
  if (!groups && loadingRatings) {
    content = <ActivityIndicator style={styles.loading} size="small" color={colors.tint} />;
  } else if (!groups && ratingsError && !ratings) {
    content = <EmptyState icon="⚠️" message={formatApiError(ratingsError, 'Could not load your ratings.')} color={colors.icon} />;
  } else if (offline && !rows) {
    content = <EmptyState icon="📴" message="You're offline and haven't opened this list on this device yet." color={colors.icon} />;
  } else if (!rows && groups) {
    content = <EmptyState testID="home-groups-loading" icon="👥" color={colors.icon}
      message={'Loading group ratings…\nPull down to try again.'} />;
  } else if (!rows?.length) {
    content = <EmptyState icon="⭐" color={colors.icon}
      testID={groups ? 'home-groups-empty' : 'home-search-nothing-rated'}
      message={groups ? "Nothing shared yet. Choose what you share on your group's page." : "You haven't rated anything yet.\nScan a barcode to get started!"} />;
  } else if (!results.length) {
    content = <EmptyState testID="home-search-no-match" icon="🔍" color={colors.icon}
      message={`No matches in ${groups ? 'group ratings' : 'your ratings'} for “${query.trim()}”.`}
      action={{ testID: 'home-search-switch-to-all', label: 'Search all products →', color: colors.tint, onPress: openAll }} />;
  } else {
    const categoryKey = selection.kind === 'category' ? selection.id : selection.kind;
    content = <RatedGrid key={JSON.stringify([scope, query, categoryKey, sort])} {...props} results={results} />;
  }

  return (
    <>
      <View style={[styles.heading, compact && styles.headingCompact]}>
        <SectionHeader title={title} compact={compact} inline />
        <View style={[styles.sort, { width: 160 * fontScale }]} accessibilityLabel={`Sort ${title.toLowerCase()}`}>
          <SegmentedControl options={SORT_OPTIONS} value={sort} onChange={setSort}
            tint={colors.tint} iconColor={colors.icon} backgroundColor={colors.icon + '14'} />
        </View>
      </View>
      {!!rows?.length && <CategoryChipRow chips={chips} selection={selection} onSelect={setSelection} compact={compact} />}
      {content}
    </>
  );
}

function RatedGrid({ results, scope, theme, openProduct, isQueued }: Pick<RatedListProps, 'scope' | 'theme' | 'openProduct' | 'isQueued'> & { results: HomeRatedRow[] }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const colors = Colors[theme];
  return (
    <>
      <ResponsiveGrid gap={8} style={styles.grid} testID={scope === 'groups' ? 'home-groups-grid' : 'home-ratings-grid'}>
        {results.slice(0, limit).map((entry) => {
          const visibleGroups = entry.groups?.slice(0, 2);
          const more = (entry.groups?.length ?? 0) - (visibleGroups?.length ?? 0);
          const label = visibleGroups?.map((group) => `${group.name} ${roundAverage(group.average).toFixed(1)} (${group.count})`).join(' · ');
          const a11yGroups = visibleGroups?.map((group) => `${group.name}, ${roundAverage(group.average).toFixed(1)} out of 10, ${group.count} ${group.count === 1 ? 'rating' : 'ratings'}`);
          const score = entry.groups ? roundAverage(entry.score) : entry.score;
          return <RatingCard key={entry.id} entry={{ ...entry, score }} bg={colors.background} textColor={colors.text}
            iconColor={colors.icon} theme={theme} onPress={() => openProduct(entry.product.id)}
            pendingSync={!entry.groups && isQueued(entry.product.id)}
            detail={label && <Text style={[cardStyles.brand, { color: colors.icon }]}>{label}{more > 0 ? ` +${more}` : ''}</Text>}
            accessibilityLabel={a11yGroups && [entry.product.name, entry.product.brand, `Best average ${score.toFixed(1)} out of 10`, ...a11yGroups, more > 0 && `${more} more ${more === 1 ? 'group' : 'groups'}`].filter(Boolean).join('. ')} />;
        })}
      </ResponsiveGrid>
      {limit < results.length && <TouchableOpacity accessibilityRole="button" style={styles.more}
        onPress={() => setLimit(limit + PAGE_SIZE)}>
        <Text style={{ color: colors.tint }}>Show more</Text>
      </TouchableOpacity>}
    </>
  );
}

const styles = StyleSheet.create({
  heading: { marginHorizontal: 16, marginTop: 24, marginBottom: 8, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  headingCompact: { marginTop: SPACING_COMPACT.sectionPaddingV },
  sort: { maxWidth: '100%' },
  grid: { marginHorizontal: 16, marginBottom: 8 },
  loading: { paddingVertical: 16 },
  more: { minHeight: 44, alignSelf: 'center', justifyContent: 'center', paddingHorizontal: 16 },
});
