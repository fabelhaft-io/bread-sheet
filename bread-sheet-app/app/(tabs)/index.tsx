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
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { AddChoiceSheet } from '@/components/add-choice-sheet';
import { EmptyState, SectionHeader } from '@/components/home/list-elements';
import { RatedList } from '@/components/home/rated-list';
import type { HomeScope } from '@/features/home/rated-products';
import { useGroupProducts, useHasGroups } from '@/hooks/use-group-product';
import { ManualBarcodeSheet } from '@/components/manual-barcode-sheet';
import { SegmentedControl, type SegmentedControlOption } from '@/components/segmented-control';
import { CenteredColumn } from '@/components/responsive/centered-column';
import { ResponsiveGrid } from '@/components/responsive/responsive-grid';
import { GRID_CONTENT_MAX_WIDTH } from '@/hooks/use-window-class';
import { SPACING_COMPACT } from '@/constants/spacing';
import { Colors } from '@/constants/theme';
import type { RatingEntry } from '@/features/ratings/types';
import { isSearchableQuery, type ProductSearchResult } from '@/features/search/api';
import { useCachedResource } from '@/hooks/use-cached-resource';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useFitToScreen } from '@/hooks/use-fit-to-screen';
import { useOutbox } from '@/hooks/use-outbox';
import { useProductSearch } from '@/hooks/use-product-search';
import { useSession } from '@/hooks/use-session';
import { useRecentProducts, RecentProduct } from '@/hooks/use-recent-products';
import { refreshGroupProducts } from '@/lib/offline/group-products';
import { fetchAndReconcileRatings, visibleRatingsCache } from '@/lib/offline/outbox';
import { formatApiError, OFFLINE_MESSAGE } from '@/lib/format-error';
import { cardStyles, ProductThumb, relativeTime } from '@/components/rating-card';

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

const CARD_GAP = 8;



// ─── Search (TICKET-P6-008) ────────────────────────────────────────────────────

/**
 * One search bar for local and global scopes. "Mine" (default) filters the already-loaded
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
  hasGroups,
}: {
  query: string;
  onChangeQuery: (value: string) => void;
  scope: HomeScope;
  onChangeScope: (scope: HomeScope) => void;
  colors: typeof Colors.light;
  compact: boolean;
  inputRef: RefObject<TextInputInstance | null>;
  hasGroups: boolean;
}) {
  return (
    <View style={[searchStyles.container, compact && compactStyles.searchContainer]}>
      <TextInput
        testID="home-search-input"
        ref={inputRef}
        value={query}
        onChangeText={onChangeQuery}
        placeholder={scope === 'mine' ? 'Search your ratings' : scope === 'groups' ? 'Search group products' : 'Search all products'}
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
        options={hasGroups ? GROUP_SCOPE_OPTIONS : SCOPE_OPTIONS}
        value={scope}
        onChange={onChangeScope}
        tint={colors.tint}
        iconColor={colors.icon}
        backgroundColor={colors.icon + '14'}
      />
    </View>
  );
}

const SCOPE_OPTIONS: SegmentedControlOption<HomeScope>[] = [
  { value: 'mine', label: 'Mine', testID: 'home-search-scope-mine' },
  { value: 'all', label: 'All products', testID: 'home-search-scope-all' },
];

const GROUP_SCOPE_OPTIONS: SegmentedControlOption<HomeScope>[] = [
  SCOPE_OPTIONS[0],
  { value: 'groups', label: 'Groups', testID: 'home-search-scope-groups' },
  SCOPE_OPTIONS[1],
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
  // must survive this fetch; read the disk-backed queue at response time.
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
    cache: visibleRatingsCache,
    fetcher: () => {
      if (!isAnonymous) void refreshGroupProducts(userId);
      return fetchAndReconcileRatings(userId);
    },
    persist: false,
  });

  // Optimistic writes and sync outcomes both update Home from disk.
  const seenRatingsVersion = useRef(ratingsVersion);
  useEffect(() => {
    if (seenRatingsVersion.current === ratingsVersion) return;
    seenRatingsVersion.current = ratingsVersion;
    reseed(true);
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
  const [requestedScope, setRequestedScope] = useState<HomeScope>('mine');
  const groupUserId = isAnonymous ? null : userId;
  const { data: groupData } = useGroupProducts(groupUserId);
  const hasMembership = useHasGroups(groupUserId);
  const hasGroups = hasMembership || !!groupData?.products.length;
  const searchScope = requestedScope === 'groups' && !hasGroups ? 'mine' : requestedScope;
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
    setRequestedScope('all');
    router.setParams({ focusSearch: undefined });
    searchInputRef.current?.focus();
  }, [focusSearch, router]);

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

      {/* Search (TICKET-P6-008) — one bar, defaulting to Mine. */}
      <SearchBar
        query={searchQuery}
        onChangeQuery={setSearchQuery}
        scope={searchScope}
        hasGroups={hasGroups}
        onChangeScope={setRequestedScope}
        colors={colors}
        compact={compact}
        inputRef={searchInputRef}
      />

      {/* Offline / sync-failure notices */}
      {isOffline && searchScope !== 'all' ? (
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

      <RatedList
        key={userId}
        scope={searchScope}
        ratings={ratings}
        groupProducts={groupData?.products}
        query={searchQuery}
        loadingRatings={loadingRatings}
        ratingsError={ratingsError}
        offline={isOffline}
        compact={compact}
        theme={colorScheme}
        isQueued={isQueued}
        openAll={() => setRequestedScope('all')}
        openProduct={(id) => router.push(`/(app)/product/${id}`)}
      />

      {searchScope === 'mine' ? (
        <>
          {/* Recently Opened */}
          <SectionHeader title="Recently Opened" compact={compact} />

          {recentProducts.length === 0 ? (
            <EmptyState
              icon="🔍"
              message={"Products you open will appear here.\nTry scanning a barcode!"}
              color={colors.icon}
            />
          ) : (
            <ResponsiveGrid gap={CARD_GAP} style={styles.cardGrid} testID="home-recent-grid">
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
      ) : null}

      {searchScope === 'all' ? (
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
                onPress: () => setRequestedScope('mine'),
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
              <ResponsiveGrid gap={CARD_GAP} style={styles.cardGrid} testID="home-search-results-grid">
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
      ) : null}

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
  cardGrid: { marginHorizontal: 16, marginBottom: CARD_GAP },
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
  noResultsActions: {
    marginTop: SPACING_COMPACT.tightGap,
  },
});
