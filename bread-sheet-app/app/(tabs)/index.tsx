import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  ActivityIndicator,
  NativeScrollEvent,
  NativeSyntheticEvent,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TextInputInstance,
  TouchableOpacity,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { AddChoiceSheet } from '@/components/add-choice-sheet';
import { ManualBarcodeSheet } from '@/components/manual-barcode-sheet';
import { SegmentedControl, type SegmentedControlOption } from '@/components/segmented-control';
import { CenteredColumn } from '@/components/responsive/centered-column';
import { ResponsiveGrid } from '@/components/responsive/responsive-grid';
import { GRID_CONTENT_MAX_WIDTH } from '@/hooks/use-window-class';
import { SPACING_COMPACT } from '@/constants/spacing';
import { Colors } from '@/constants/theme';
import {
  ALL_FILTER,
  UNCATEGORIZED_CHIP_ID,
  buildCategoryChips,
  categoryPredicateFor,
  isSelectionVisible,
  type CategoryChip,
  type CategoryFilterSelection,
} from '@/features/categories/filter';
import type { RatingEntry } from '@/features/ratings/types';
import { isSearchableQuery, type ProductSearchResult } from '@/features/search/api';
import { filterRatingsByQuery } from '@/features/search/match';
import { useCachedResource } from '@/hooks/use-cached-resource';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useFitToScreen } from '@/hooks/use-fit-to-screen';
import { useOutbox } from '@/hooks/use-outbox';
import { useProductSearch } from '@/hooks/use-product-search';
import { useSession } from '@/hooks/use-session';
import { useRecentProducts, RecentProduct } from '@/hooks/use-recent-products';
import { api } from '@/lib/api';
import { categoryFilterCache, ratingsCache, reconcileRatingsWithOutbox } from '@/lib/offline/caches';
import { peekOutbox } from '@/lib/offline/outbox';
import { formatApiError, OFFLINE_MESSAGE } from '@/lib/format-error';
import { scoreTextColor, type ScoreTheme } from '@/lib/score-color';

/** TICKET-P6-008 — the search bar's scope toggle. Defaults to "Mine". */
type SearchScope = 'mine' | 'all';

// ─── Small helpers ────────────────────────────────────────────────────────────

// Displays a compact taste score badge, e.g. "7.5". TICKET-P9-015: colour
// comes from the shared `scoreTextColor` (the same function the product
// screen's slider badge uses) so both places stay WCAG-safe against the
// card background they actually sit on (`colors.background`).
function ScoreBadge({ score, theme }: { score: number; theme: ScoreTheme }) {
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

function ProductThumb({ image }: { image: string | null }) {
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

function relativeTime(dateStr: string | Date): string {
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

// ─── Section components ───────────────────────────────────────────────────────

function SectionHeader({ title, compact }: { title: string; compact: boolean }) {
  return (
    <Text style={[sectionStyles.header, compact && sectionStyles.headerCompact]}>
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
  headerCompact: {
    marginTop: SPACING_COMPACT.sectionPaddingV,
    marginBottom: SPACING_COMPACT.tightGap,
  },
});

function RatingCard({
  entry,
  bg,
  textColor,
  iconColor,
  pendingSync,
  theme,
  onPress,
}: {
  entry: RatingEntry;
  bg: string;
  textColor: string;
  iconColor: string;
  /** The rating is still sitting in the offline outbox (P8-004). */
  pendingSync: boolean;
  theme: ScoreTheme;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity style={[cardStyles.card, { backgroundColor: bg }]} onPress={onPress} activeOpacity={0.7}>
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
        <View style={cardStyles.scoreRow}>
          <ScoreBadge score={entry.score} theme={theme} />
          <Text style={[cardStyles.time, { color: iconColor }]}>{relativeTime(entry.createdAt)}</Text>
          {pendingSync ? (
            <Text testID={`rating-pending-sync-${entry.product.id}`} style={cardStyles.pendingSync}>
              ⏳ Not synced yet
            </Text>
          ) : null}
        </View>
        {entry.comment ? (
          <Text style={[cardStyles.comment, { color: iconColor }]} numberOfLines={2}>
            {'"'}{entry.comment}{'"'}
          </Text>
        ) : null}
      </View>
    </TouchableOpacity>
  );
}

function RecentCard({
  item,
  bg,
  textColor,
  iconColor,
  onPress,
}: {
  item: RecentProduct;
  bg: string;
  textColor: string;
  iconColor: string;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity style={[cardStyles.card, { backgroundColor: bg }]} onPress={onPress} activeOpacity={0.7}>
      <ProductThumb image={item.image} />
      <View style={cardStyles.info}>
        <Text style={[cardStyles.name, { color: textColor }]} numberOfLines={1}>
          {item.name}
        </Text>
        {item.brand ? (
          <Text style={[cardStyles.brand, { color: iconColor }]} numberOfLines={1}>
            {item.brand}
          </Text>
        ) : null}
        <Text style={[cardStyles.time, { color: iconColor }]}>{relativeTime(item.viewedAt)}</Text>
      </View>
    </TouchableOpacity>
  );
}

const cardStyles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 8,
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

function EmptyState({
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

// ─── Search (TICKET-P6-008) ────────────────────────────────────────────────────

/**
 * One search bar, two scopes. "Mine" (default) filters the already-loaded
 * ratings list in memory; "All products" calls the backend. The same `query`
 * state drives both — switching scope re-interprets what's typed rather than
 * clearing it.
 */
function SearchBar({
  query,
  onChangeQuery,
  scope,
  onChangeScope,
  colors,
  compact,
  inputRef,
}: {
  query: string;
  onChangeQuery: (value: string) => void;
  scope: SearchScope;
  onChangeScope: (scope: SearchScope) => void;
  colors: typeof Colors.light;
  compact: boolean;
  inputRef: RefObject<TextInputInstance | null>;
}) {
  return (
    <View style={[searchStyles.container, compact && compactStyles.searchContainer]}>
      <TextInput
        testID="home-search-input"
        ref={inputRef}
        value={query}
        onChangeText={onChangeQuery}
        placeholder={scope === 'mine' ? 'Search your ratings' : 'Search all products'}
        placeholderTextColor={colors.icon + '88'}
        style={[searchStyles.input, { color: colors.text, borderColor: colors.icon + '33' }]}
        maxLength={100}
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel="Search products"
        returnKeyType="search"
      />
      {/*
        TICKET-P9-015: a proper segmented control, not two free pills that
        used to look almost identical to the category chip row beneath them
        — ≥44px touch height, same testIDs the Playwright/Maestro flows
        already rely on.
      */}
      <SegmentedControl
        options={SCOPE_OPTIONS}
        value={scope}
        onChange={onChangeScope}
        tint={colors.tint}
        iconColor={colors.icon}
        backgroundColor={colors.icon + '14'}
      />
    </View>
  );
}

const SCOPE_OPTIONS: SegmentedControlOption<SearchScope>[] = [
  { value: 'mine', label: 'Mine', testID: 'home-search-scope-mine' },
  { value: 'all', label: 'All products', testID: 'home-search-scope-all' },
];

const searchStyles = StyleSheet.create({
  container: {
    marginHorizontal: 16,
    marginTop: 12,
    gap: 8,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 15,
  },
});

function SearchResultCard({
  result,
  bg,
  textColor,
  iconColor,
  tint,
  onPress,
}: {
  result: ProductSearchResult;
  bg: string;
  textColor: string;
  iconColor: string;
  tint: string;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      testID={`search-result-${result.id}`}
      style={[cardStyles.card, { backgroundColor: bg }]}
      onPress={onPress}
      activeOpacity={0.7}
    >
      <ProductThumb image={result.image} />
      <View style={cardStyles.info}>
        <Text style={[cardStyles.name, { color: textColor }]} numberOfLines={1}>
          {result.name}
        </Text>
        {result.brand ? (
          <Text style={[cardStyles.brand, { color: iconColor }]} numberOfLines={1}>
            {result.brand}
          </Text>
        ) : null}
        {result.unverified ? (
          <Text
            testID={`search-result-unverified-${result.id}`}
            style={[cardStyles.unverifiedBadge, { color: tint }]}
          >
            🔎 Needs review
          </Text>
        ) : null}
      </View>
    </TouchableOpacity>
  );
}

// ─── Category chips (TICKET-P6-003) ───────────────────────────────────────────

/**
 * "All", one chip per category the user has ratings in (most-used first,
 * counts included), then "Uncategorised" when applicable. Purely derived
 * from the already-cached ratings list — no request, works offline — and
 * composes with the Mine-scope search box via `categoryPredicateFor`
 * (TICKET-P6-008's deferred AND-composition point).
 */
function CategoryChipRow({
  chips,
  selection,
  onSelect,
  colors,
  compact,
}: {
  chips: CategoryChip[];
  selection: CategoryFilterSelection;
  onSelect: (next: CategoryFilterSelection) => void;
  colors: typeof Colors.light;
  compact: boolean;
}) {
  return (
    <ScrollView
      testID="category-chip-row"
      horizontal
      showsHorizontalScrollIndicator={false}
      style={[chipRowStyles.container, compact && compactStyles.chipRow]}
      contentContainerStyle={chipRowStyles.content}
    >
      <TouchableOpacity
        testID="category-chip-all"
        accessibilityRole="button"
        accessibilityState={{ selected: selection.kind === 'all' }}
        style={[
          chipRowStyles.chip,
          selection.kind === 'all' && { backgroundColor: colors.tint + '22', borderColor: colors.tint },
        ]}
        onPress={() => onSelect(ALL_FILTER)}
      >
        <Text
          style={[chipRowStyles.chipText, { color: selection.kind === 'all' ? colors.tint : colors.icon }]}
        >
          All
        </Text>
      </TouchableOpacity>
      {chips.map((chip) => {
        const isUncategorized = chip.id === UNCATEGORIZED_CHIP_ID;
        const next: CategoryFilterSelection = isUncategorized
          ? { kind: 'uncategorized' }
          : { kind: 'category', id: chip.id, name: chip.name };
        const selected =
          (isUncategorized && selection.kind === 'uncategorized') ||
          (selection.kind === 'category' && selection.id === chip.id);
        return (
          <TouchableOpacity
            key={chip.id}
            testID={isUncategorized ? 'category-chip-uncategorized' : `category-chip-${chip.id}`}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            style={[
              chipRowStyles.chip,
              selected && { backgroundColor: colors.tint + '22', borderColor: colors.tint },
            ]}
            onPress={() => onSelect(next)}
          >
            <Text style={[chipRowStyles.chipText, { color: selected ? colors.tint : colors.icon }]}>
              {chip.name} ({chip.count})
            </Text>
          </TouchableOpacity>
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
  content: {
    paddingHorizontal: 16,
    gap: 8,
    flexDirection: 'row',
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  chipText: {
    fontSize: 13,
    fontWeight: '600',
  },
});

// ─── Main screen ──────────────────────────────────────────────────────────────

export default function HomeScreen() {
  const colorScheme = useColorScheme() ?? 'light';
  const colors = Colors[colorScheme];
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { session, isAnonymous } = useSession();
  const { recentProducts } = useRecentProducts();
  const { isQueued, failures, dismissFailures, flush, ratingsVersion, reportOffline } = useOutbox();

  const userId = session?.user.id ?? null;

  // A rating still queued — new, or a change to one the server already has —
  // must survive this fetch regardless of request ordering; reads the queue
  // and cache synchronously at response time, not a value captured earlier.
  const fetchRatings = useCallback(async () => {
    const fresh = await api.get<RatingEntry[]>('/api/users/me/ratings');
    return reconcileRatingsWithOutbox(fresh, peekOutbox(), ratingsCache.peek());
  }, []);

  // Anonymous sessions are no longer skipped (P8-003): their ratings live on
  // the server under their anonymous user id, and now that the session survives
  // a restart they are the same ratings tomorrow as they were today.
  const {
    data: ratings,
    isLoading: loadingRatings,
    isOffline,
    error: ratingsError,
    refresh,
    reseed,
  } = useCachedResource<RatingEntry[]>({
    key: userId ? `ratings:${userId}` : null,
    cache: ratingsCache,
    fetcher: fetchRatings,
  });

  // The outbox's own post-flush revalidation already rewrote the cache
  // whenever a flush synced or dropped something — this just notices and
  // re-paints from it, no request of its own. The ref skips the very first
  // render, since a version already nonzero at mount was already picked up
  // by the fetch above.
  const seenRatingsVersion = useRef(ratingsVersion);
  useEffect(() => {
    if (seenRatingsVersion.current === ratingsVersion) return;
    seenRatingsVersion.current = ratingsVersion;
    reseed();
  }, [ratingsVersion, reseed]);

  // P9-013: `flushOutbox()`/a pull-to-refresh alone never notices connectivity
  // returning once the queue is already empty — this is what lets the
  // self-healing poll (`hooks/use-outbox.tsx`) know a probe is worth making
  // while this screen is showing "offline", and stop again once it clears.
  // Registering under a stable id (not the mounted/unmounted lifetime) is
  // what makes "stop reporting" and "unmount" two independent events — this
  // screen stays mounted (it's a tab), so only the `isOffline` flag itself
  // ever flips it off.
  useEffect(() => {
    // The probe rewrites this screen's own cache; `ratingsVersion` only moves
    // when a queued rating was sent, so with an empty queue `reseed` is what
    // clears the banner (and with it, the polling).
    reportOffline('home-ratings', isOffline, reseed);
    return () => reportOffline('home-ratings', false);
  }, [isOffline, reportOffline, reseed]);

  const [refreshing, setRefreshing] = useState(false);
  // Manual barcode entry (P6-006) — an add path that never touches the camera.
  const [manualVisible, setManualVisible] = useState(false);
  // TICKET-P6-007 — the "＋" now asks barcode-vs-custom before anything else.
  const [addChoiceVisible, setAddChoiceVisible] = useState(false);

  // ─── Search (TICKET-P6-008) ─────────────────────────────────────────────
  const [searchScope, setSearchScope] = useState<SearchScope>('mine');
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<TextInputInstance>(null);

  // The scan tab's "Search by name" affordance lands here with
  // `?focusSearch=all` (there is no route for a focused search mode, so a
  // param is the clean mechanism). Consumed once per arrival, mirroring the
  // P9-003 scan-injection seam's pattern, so re-focusing the tab later
  // doesn't re-trigger it.
  const { focusSearch } = useLocalSearchParams<{ focusSearch?: string }>();
  const consumedFocusSearch = useRef<string | null>(null);
  useEffect(() => {
    if (typeof focusSearch !== 'string' || focusSearch.length === 0) {
      consumedFocusSearch.current = null;
      return;
    }
    if (consumedFocusSearch.current === focusSearch) return;
    consumedFocusSearch.current = focusSearch;
    setSearchScope('all');
    router.setParams({ focusSearch: undefined });
    searchInputRef.current?.focus();
  }, [focusSearch, router]);

  // ─── Category chips (TICKET-P6-003) ─────────────────────────────────────
  // The selected chip is a view preference, not a server resource, but is
  // still persisted the same way (user-namespaced, on disk) so it survives a
  // restart. Seeded synchronously from the in-memory mirror so a warm value
  // paints in the first frame, same convention `useCachedResource` uses.
  const [categoryFilter, setCategoryFilterState] = useState<CategoryFilterSelection>(
    () => categoryFilterCache.peek() ?? ALL_FILTER,
  );
  useEffect(() => {
    let cancelled = false;
    categoryFilterCache.read().then((stored) => {
      if (!cancelled && stored) setCategoryFilterState(stored);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setCategoryFilter = useCallback((next: CategoryFilterSelection) => {
    setCategoryFilterState(next);
    void categoryFilterCache.write(next);
  }, []);

  const categoryChips = ratings ? buildCategoryChips(ratings) : [];

  // The category chip row only ever shows what the list in front of the user
  // actually contains — if the selection no longer corresponds to a visible
  // chip (its category was deleted, merged away, or lost its last rating),
  // fall back to "All" rather than silently filtering to nothing. This is a
  // reaction to `ratings` finishing an asynchronous load/revalidation — not
  // something derivable during render — so it belongs in an effect, same as
  // the other "sync against an external, asynchronously-arriving read"
  // effects in this codebase (e.g. `product/[id].tsx`'s pending-edit lookup).
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!ratings) return;
    if (!isSelectionVisible(categoryFilter, categoryChips)) setCategoryFilter(ALL_FILTER);
    // `categoryChips` is derived from `ratings` every render; comparing by
    // `ratings` identity (set by `useCachedResource`) is enough to re-check
    // this exactly when the list itself changes, without an unstable
    // array dependency re-running the effect every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ratings, categoryFilter]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Slice A: filters the already-cached ratings list in memory — no network
  // request, works offline, instant. `null` ratings (nothing loaded yet /
  // errored) stays `null` so the existing loading/error/offline branches
  // below are unaffected by the query. Composes with the category chip via
  // `categoryPredicateFor` — TICKET-P6-008's AND-composition point.
  const mineResults = ratings
    ? filterRatingsByQuery(ratings, searchQuery, categoryPredicateFor(categoryFilter))
    : ratings;
  const trimmedQuery = searchQuery.trim();

  // Slice B: global search, active only in the "All products" scope. Makes
  // zero requests while scoped to "Mine".
  const {
    results: searchResults,
    isLoading: searchLoading,
    isLoadingMore: searchLoadingMore,
    isOffline: searchOffline,
    error: searchError,
    loadMore: searchLoadMore,
    hasSettled: searchHasSettled,
  } = useProductSearch(searchQuery, searchScope === 'all');

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (searchScope !== 'all') return;
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const distanceFromBottom = contentSize.height - contentOffset.y - layoutMeasurement.height;
      if (distanceFromBottom < 120) searchLoadMore();
    },
    [searchScope, searchLoadMore],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    // Drain the outbox *before* refreshing, not concurrently with it, and
    // refresh regardless of whether the flush itself rejects.
    try {
      await flush();
    } catch {
      // refresh() below runs either way.
    }
    await refresh();
    setRefreshing(false);
  }, [refresh, flush]);

  // Greeting based on time of day
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  const containerBg = colorScheme === 'dark' ? '#1C1C1E' : '#F2F2F7';

  const { compact, scrollProps } = useFitToScreen();

  return (
    <ScrollView
      testID="home-screen"
      style={[styles.container, { backgroundColor: containerBg }]}
      keyboardShouldPersistTaps="handled"
      {...scrollProps}
      onScroll={handleScroll}
      scrollEventThrottle={200}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={handleRefresh}
          tintColor={colors.tint}
        />
      }
    >
      {/*
        TICKET-P9-017: caps the whole screen's content width from `medium` up
        so it doesn't stretch edge-to-edge on a tablet. Pure CSS (`maxWidth`
        only ever constrains) — a compact window is narrower than 900dp by
        construction, so this renders byte-for-byte as if it weren't here.
      */}
      <CenteredColumn maxWidth={GRID_CONTENT_MAX_WIDTH}>
      {/* Header */}
      <View
        style={[
          styles.header,
          compact && compactStyles.header,
          { backgroundColor: colors.background, marginTop: insets.top + 12 },
        ]}
      >
        <Text style={[styles.greeting, { color: colors.icon }]}>{greeting}</Text>
        <View style={styles.headlineRow}>
          <Text style={[styles.headline, { color: colors.text }]}>
            {isAnonymous ? 'Welcome, Guest 👋' : `Welcome back 👋`}
          </Text>
          {/* Adding a product without going through the camera tab (P6-006).
              TICKET-P6-007: opens a choice between a barcode (the P6-006
              path) and "something with no barcode" (a custom product). */}
          <TouchableOpacity
            testID="home-add-product"
            accessibilityLabel="Add a product"
            style={[styles.addButton, { backgroundColor: colors.tint + '18' }]}
            onPress={() => setAddChoiceVisible(true)}
          >
            <Text style={[styles.addButtonText, { color: colors.tint }]}>＋</Text>
          </TouchableOpacity>
        </View>
        {isAnonymous && (
          <TouchableOpacity
            testID="guest-upgrade-banner"
            style={[
              styles.guestBanner,
              compact && compactStyles.guestBanner,
              { backgroundColor: colors.tint + '15' },
            ]}
            onPress={() => router.push('/(account)/upgrade')}
          >
            <Text style={[styles.guestBannerText, { color: colors.tint }]}>
              {/* TICKET-P9-015: consistent with the profile tab's guest copy —
                  ratings are already on the server, just reachable only from
                  this phone until there's an account to sign into elsewhere. */}
              Create an account so your ratings can be reached from more than this phone →
            </Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Search (TICKET-P6-008) — one bar, two scopes, defaulting to Mine. */}
      <SearchBar
        query={searchQuery}
        onChangeQuery={setSearchQuery}
        scope={searchScope}
        onChangeScope={setSearchScope}
        colors={colors}
        compact={compact}
        inputRef={searchInputRef}
      />

      {/* Offline / sync-failure notices */}
      {isOffline && searchScope === 'mine' ? (
        <View testID="offline-indicator" style={styles.notice}>
          <Text style={styles.noticeText}>
            📴 You&apos;re offline — showing your last saved data.
          </Text>
        </View>
      ) : null}

      {failures.length ? (
        <TouchableOpacity testID="outbox-failures" style={styles.noticeError} onPress={dismissFailures}>
          <Text style={styles.noticeErrorText}>
            {failures.length === 1
              ? `A rating could not be saved: ${failures[0].message}`
              : `${failures.length} ratings could not be saved.`}
            {'\n'}Tap to dismiss.
          </Text>
        </TouchableOpacity>
      ) : null}

      {searchScope === 'mine' ? (
        <>
          {/* My Ratings — TICKET-P9-015: the category chip row moves under
              this heading (it filters the list below it, not the search
              scope above), so the two chip-shaped rows no longer look like
              one blurred-together control. */}
          <SectionHeader title="My Ratings" compact={compact} />

          {/* Category chips (TICKET-P6-003) — only once there is something to
              filter; an empty list has no categories to show a chip for. */}
          {ratings && ratings.length > 0 ? (
            <CategoryChipRow
              chips={categoryChips}
              selection={categoryFilter}
              onSelect={setCategoryFilter}
              colors={colors}
              compact={compact}
            />
          ) : null}

          {loadingRatings ? (
            <View style={[styles.loadingRow, compact && compactStyles.loadingRow]}>
              <ActivityIndicator size="small" color={colors.tint} />
            </View>
          ) : ratingsError && !ratings ? (
            <EmptyState
              icon="⚠️"
              message={formatApiError(ratingsError, 'Could not load your ratings.')}
              color={colors.icon}
            />
          ) : isOffline && !ratings ? (
            <EmptyState
              icon="📴"
              message={"You're offline and haven't opened this list on this device yet."}
              color={colors.icon}
            />
          ) : !ratings || ratings.length === 0 ? (
            // "Nothing rated yet" — true regardless of what's typed in the
            // search box, which is what distinguishes this from "no match"
            // below (TICKET-P6-008).
            <EmptyState
              testID="home-search-nothing-rated"
              icon="⭐"
              message={"You haven't rated anything yet.\nScan a barcode to get started!"}
              color={colors.icon}
            />
          ) : trimmedQuery && mineResults && mineResults.length === 0 ? (
            // Ratings exist, but none match the query — a different empty
            // state from "nothing rated yet", with a next step into Slice B.
            <EmptyState
              testID="home-search-no-match"
              icon="🔍"
              message={`No matches in your ratings for “${trimmedQuery}”.`}
              color={colors.icon}
              action={{
                testID: 'home-search-switch-to-all',
                label: 'Search all products →',
                color: colors.tint,
                onPress: () => setSearchScope('all'),
              }}
            />
          ) : (
            <ResponsiveGrid testID="home-ratings-grid">
              {(mineResults ?? ratings ?? []).map((entry) => (
                <RatingCard
                  key={entry.id}
                  entry={entry}
                  bg={colors.background}
                  textColor={colors.text}
                  iconColor={colors.icon}
                  pendingSync={isQueued(entry.product.id)}
                  theme={colorScheme}
                  onPress={() => router.push(`/(app)/product/${entry.product.id}`)}
                />
              ))}
            </ResponsiveGrid>
          )}

          {/* Recently Opened */}
          <SectionHeader title="Recently Opened" compact={compact} />

          {recentProducts.length === 0 ? (
            <EmptyState
              icon="🔍"
              message={"Products you open will appear here.\nTry scanning a barcode!"}
              color={colors.icon}
            />
          ) : (
            <ResponsiveGrid testID="home-recent-grid">
              {recentProducts.map((item) => (
                <RecentCard
                  key={item.id}
                  item={item}
                  bg={colors.background}
                  textColor={colors.text}
                  iconColor={colors.icon}
                  onPress={() => router.push(`/(app)/product/${item.id}`)}
                />
              ))}
            </ResponsiveGrid>
          )}
        </>
      ) : (
        <>
          {/* All products (TICKET-P6-008 Slice B) */}
          <SectionHeader title="All products" compact={compact} />

          {!isSearchableQuery(searchQuery) ? (
            <EmptyState
              testID="home-search-hint"
              icon="🔎"
              message="Type at least 2 characters to search all products."
              color={colors.icon}
            />
          ) : searchLoading ? (
            <View style={[styles.loadingRow, compact && compactStyles.loadingRow]}>
              <ActivityIndicator size="small" color={colors.tint} />
            </View>
          ) : searchOffline ? (
            <EmptyState
              testID="home-search-offline"
              icon="📴"
              message={OFFLINE_MESSAGE}
              color={colors.icon}
              action={{
                testID: 'home-search-switch-to-mine',
                label: 'Switch to Mine →',
                color: colors.tint,
                onPress: () => setSearchScope('mine'),
              }}
            />
          ) : searchError ? (
            <EmptyState
              testID="home-search-error"
              icon="⚠️"
              message={formatApiError(searchError, 'Could not search products.')}
              color={colors.icon}
            />
          ) : !searchHasSettled ? (
            // The debounce window after a keystroke: `searchLoading` has
            // gone back to `false` already but the request for *this* query
            // hasn't been sent yet, so `searchResults` is still whatever the
            // previous query left behind. Showing the spinner here (same as
            // `searchLoading` above) rather than falling through to "no
            // results" / the results list is what keeps the "Add" CTA below
            // from ever appearing against a stale or not-yet-settled search
            // (TICKET-P9-015 — mirrors the add-custom-product screen's own
            // `hasSettled` gate, review finding F1).
            <View style={[styles.loadingRow, compact && compactStyles.loadingRow]}>
              <ActivityIndicator size="small" color={colors.tint} />
            </View>
          ) : searchResults.length === 0 ? (
            <View testID="home-search-empty">
              <EmptyState
                icon="🤷"
                message={`No products found for “${trimmedQuery}”.`}
                color={colors.icon}
              />
              {/*
                TICKET-P9-015 — offer a next step rather than a dead end.
                Gated on `searchHasSettled` (guaranteed true in this branch)
                and never shown offline/on error, since those have their own
                branches above this one.
              */}
              <View style={[styles.noResultsActions, compact && compactStyles.noResultsActions]}>
                <TouchableOpacity
                  testID="home-search-add-custom"
                  style={[styles.noResultsButton, { borderColor: colors.tint }]}
                  onPress={() =>
                    router.push({
                      pathname: '/(app)/add-custom-product',
                      params: { query: trimmedQuery },
                    })
                  }
                >
                  <Text style={[styles.noResultsButtonText, { color: colors.tint }]}>
                    Add “{trimmedQuery}”
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  testID="home-search-scan-barcode"
                  style={styles.noResultsSecondary}
                  onPress={() => setManualVisible(true)}
                >
                  <Text style={[styles.noResultsSecondaryText, { color: colors.icon }]}>
                    Scan or enter a barcode
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <>
              <ResponsiveGrid testID="home-search-results-grid">
                {searchResults.map((result) => (
                  <SearchResultCard
                    key={result.id}
                    result={result}
                    bg={colors.background}
                    textColor={colors.text}
                    iconColor={colors.icon}
                    tint={colors.tint}
                    onPress={() => router.push(`/(app)/product/${result.id}`)}
                  />
                ))}
              </ResponsiveGrid>
              {searchLoadingMore ? (
                <View style={[styles.loadingRow, compact && compactStyles.loadingRow]}>
                  <ActivityIndicator size="small" color={colors.tint} />
                </View>
              ) : null}
            </>
          )}
        </>
      )}

      <View style={[styles.bottomPad, compact && compactStyles.bottomPad]} />
      </CenteredColumn>

      <AddChoiceSheet
        visible={addChoiceVisible}
        onClose={() => setAddChoiceVisible(false)}
        onPickBarcode={() => {
          setAddChoiceVisible(false);
          setManualVisible(true);
        }}
        onPickCustom={() => {
          setAddChoiceVisible(false);
          router.push('/(app)/add-custom-product');
        }}
      />
      <ManualBarcodeSheet visible={manualVisible} onClose={() => setManualVisible(false)} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    marginHorizontal: 16,
    marginBottom: 4,
    padding: 20,
    borderRadius: 16,
    gap: 4,
  },
  greeting: {
    fontSize: 14,
  },
  headlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  headline: {
    flex: 1,
    fontSize: 22,
    fontWeight: '700',
  },
  addButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addButtonText: {
    fontSize: 24,
    fontWeight: '600',
    lineHeight: 28,
  },
  guestBanner: {
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  guestBannerText: {
    fontSize: 13,
    fontWeight: '500',
  },
  loadingRow: {
    marginHorizontal: 16,
    paddingVertical: 24,
    alignItems: 'center',
  },
  notice: {
    marginHorizontal: 16,
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#f0c04022',
  },
  noticeText: {
    fontSize: 13,
    color: '#a5761b',
    fontWeight: '500',
  },
  noticeError: {
    marginHorizontal: 16,
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#e05c5c22',
  },
  noticeErrorText: {
    fontSize: 13,
    color: '#c0392b',
    fontWeight: '500',
    lineHeight: 18,
  },
  bottomPad: {
    height: 32,
  },
  // TICKET-P9-015 — the "All products: no results" next-step actions.
  noResultsActions: {
    marginHorizontal: 16,
    marginTop: 4,
    gap: 8,
    alignItems: 'center',
  },
  noResultsButton: {
    alignSelf: 'stretch',
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  noResultsButtonText: {
    fontSize: 15,
    fontWeight: '600',
  },
  noResultsSecondary: {
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  noResultsSecondaryText: {
    fontSize: 14,
    fontWeight: '500',
  },
});

/**
 * Tightened vertical spacing applied when `useFitToScreen()` reports `compact`
 * (P5-006 FE Fixes). Vertical margins/padding/gaps only — no font sizes, and
 * no padding inside a pressable, so touch targets stay at their full size.
 */
const compactStyles = StyleSheet.create({
  header: {
    paddingVertical: SPACING_COMPACT.sectionPaddingV,
  },
  guestBanner: {
    marginTop: SPACING_COMPACT.tightGap,
  },
  loadingRow: {
    paddingVertical: SPACING_COMPACT.sectionPaddingV,
  },
  bottomPad: {
    height: SPACING_COMPACT.screenBottom,
  },
  searchContainer: {
    marginTop: SPACING_COMPACT.tightGap,
  },
  chipRow: {
    marginBottom: SPACING_COMPACT.tightGap,
  },
  noResultsActions: {
    marginTop: SPACING_COMPACT.tightGap,
  },
});
