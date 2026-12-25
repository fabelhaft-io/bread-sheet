import { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';
import { CategoryChipButton } from '@/components/category-chip-button';
import { ScoreBadge } from '@/components/rating-card';
import { SegmentedControl } from '@/components/segmented-control';
import { Colors } from '@/constants/theme';
import { buildCategoryChips, UNCATEGORIZED_CHIP_ID } from '@/features/categories/filter';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { ThemedText } from '@/components/themed-text';
import { shareRatings, unshareRating, updateShareSettings, type ShareSelection } from '@/features/groups/api';
import { formatGroupError, isNotGroupMemberAnymore } from '@/features/groups/errors';
import { cacheRatingShares } from '@/features/groups/sharing';
import type { AutoShare, GroupDetail, ShareSettings } from '@/features/groups/types';
import type { RatingEntry } from '@/features/ratings/types';
import { useCachedResource } from '@/hooks/use-cached-resource';
import { useFitToScreen } from '@/hooks/use-fit-to-screen';
import { useMyCategories } from '@/hooks/use-my-categories';
import { invalidateMyGroups } from '@/hooks/use-my-groups';
import { useSession } from '@/hooks/use-session';
import { api } from '@/lib/api';
import { confirmAction } from '@/lib/confirm';
import { OFFLINE_MESSAGE } from '@/lib/format-error';
import { groupDetailCache, groupsCache } from '@/lib/offline/caches';
import { getActiveCacheUser } from '@/lib/offline/store';
import { readRatingsWithOutbox, visibleRatingsCache } from '@/lib/offline/outbox';
import { SharingButton, SharingSwitch } from './sharing-controls';

const settingsOptions = [
  { value: 'NONE', label: 'Nothing', testID: 'share-setting-none' },
  { value: 'ALL', label: 'Everything', testID: 'share-setting-all' },
  { value: 'CATEGORIES', label: 'Chosen categories', testID: 'share-setting-categories' },
] as const;
const isSaved = (rating: RatingEntry) => !rating.id.startsWith('local:');

export function GroupSharing({ group, onMembershipLost, onSettingsSaved }: {
  group: GroupDetail; onMembershipLost: () => void; onSettingsSaved: () => void;
}) {
  const { id } = group;
  const theme = useColorScheme() ?? 'light';
  const colors = Colors[theme];
  const userId = useSession().session?.user.id ?? null;
  const { categories } = useMyCategories(userId);
  const { data, error: loadError, isLoading, isRevalidating, isOffline, reseed } = useCachedResource({
    key: userId && `group-ratings:${userId}`, cache: visibleRatingsCache,
    fetcher: async () => {
      const fresh = await api.get<RatingEntry[]>('/api/users/me/ratings', { expectedUserId: userId ?? undefined });
      return (await readRatingsWithOutbox(fresh)) ?? fresh;
    },
  });
  const { scrollProps } = useFitToScreen();
  const [draft, setDraft] = useState<ShareSettings>();
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<{ matches: (rating: RatingEntry) => boolean; shared: boolean }>();
  const settings = draft ?? { autoShare: group.autoShare ?? 'NONE', autoShareCategories: group.autoShareCategories ?? [] };
  const sharesBusy = busy || isRevalidating;
  const mode = choosing ? 'CATEGORIES' : settings.autoShare;

  const run = async (action: (owner: string) => Promise<void>) => {
    if (busy || !userId) return;
    setBusy(true);
    setError(undefined);
    try {
      await action(userId);
    } catch (err) {
      if (isNotGroupMemberAnymore(err)) onMembershipLost();
      else setError(formatGroupError(err, 'Could not change sharing.'));
    } finally {
      setBusy(false);
    }
  };

  const saveSettings = (autoShare: AutoShare, autoShareCategories: string[]) => run(async (owner) => {
    const next = { autoShare, autoShareCategories };
    setChoosing(false);
    setDraft(next);
    try {
      const saved = await updateShareSettings(id, next);
      if (getActiveCacheUser() !== owner) return;
      const detailCache = groupDetailCache(id);
      const [detail, list] = await Promise.all([detailCache.read(), groupsCache.read()]);
      if (getActiveCacheUser() !== owner) return;
      await Promise.all([
        detailCache.write({ ...(detail ?? group), ...saved }),
        list && groupsCache.write(list.map((item) => item.id === id ? { ...item, ...saved } : item)),
      ]);
      invalidateMyGroups();
      onSettingsSaved();
    } finally {
      setDraft(undefined);
    }
  });

  const changeShares = (matches: (rating: RatingEntry) => boolean, shared: boolean, write: () => Promise<unknown>) =>
    run(async (owner) => {
      setPending({ matches, shared });
      try {
        await write();
        await cacheRatingShares(owner, id, matches, shared);
        reseed();
      } finally {
        setPending(undefined);
      }
    });

  const bulk = (label: string, selection: ShareSelection, matches: (rating: RatingEntry) => boolean) => {
    confirmAction({ title: label, message: `People in ${group.name} will see these ratings.`, confirmLabel: 'Share', destructive: false },
      () => void changeShares((rating) => isSaved(rating) && matches(rating), true, () => shareRatings(id, selection)));
  };

  const selectMode = (option: AutoShare) => {
    if (busy || option === mode) return;
    if (option === 'CATEGORIES') {
      setError(undefined);
      setChoosing(true);
    } else if (option === settings.autoShare) {
      setChoosing(false);
    } else void saveSettings(option, []);
  };
  const ratedCategories = buildCategoryChips(data ?? []).filter(({ id }) => id !== UNCATEGORIZED_CHIP_ID);

  return (
    <ScrollView {...scrollProps} contentContainerStyle={styles.content}>
      <View style={styles.section}>
        <ThemedText type="subtitle">Share new ratings automatically</ThemedText>
        <ThemedText>Applies to ratings you add from now on. Ratings you already have don&apos;t change.</ThemedText>
        <SegmentedControl options={[...settingsOptions]} value={mode} onChange={selectMode}
          tint={colors.tint} iconColor={colors.icon} backgroundColor={colors.icon + '12'} />
        {mode === 'CATEGORIES' && (categories.length ? <>
          {choosing && <ThemedText>Choose at least one category.</ThemedText>}
          <View style={styles.actions}>
            {categories.map((category) => {
              const ids = settings.autoShareCategories;
              const selected = ids.includes(category.id);
              return <CategoryChipButton key={category.id} selected={selected} disabled={busy || (selected && ids.length === 1)}
                onPress={() => void saveSettings('CATEGORIES', selected ? ids.filter((cid) => cid !== category.id) : [...ids, category.id])}>
                {category.name}
              </CategoryChipButton>;
            })}
          </View>
        </> : <ThemedText>You don&apos;t have categories yet. You pick one when you rate something.</ThemedText>)}
      </View>
      <View style={styles.section}>
        <ThemedText type="subtitle">Your ratings</ThemedText>
        <ThemedText>A group sees a rating only if you share it there.</ThemedText>
        {isLoading && <ActivityIndicator />}
        {error && <ThemedText accessibilityRole="alert">{error}</ThemedText>}
        {isOffline && !error && <ThemedText>{OFFLINE_MESSAGE}</ThemedText>}
        {!!loadError && <ThemedText>{formatGroupError(loadError, 'Could not load your ratings.')}</ThemedText>}
        {data?.length === 0 && <ThemedText>You haven&apos;t rated anything yet.</ThemedText>}
        {!!data?.length && <View style={styles.actions}>
          <SharingButton disabled={sharesBusy} onPress={() => bulk('Share all', { mode: 'ALL' }, () => true)}>Share all</SharingButton>
          {ratedCategories.map((category) => <SharingButton key={category.id} disabled={sharesBusy}
            onPress={() => bulk(`Share all ${category.name}`, { mode: 'CATEGORIES', categories: [category.id] },
              (rating) => rating.category?.id === category.id)}>Share all {category.name}</SharingButton>)}
        </View>}
        {data?.map((rating) => <SharingSwitch key={rating.id} label={rating.product.name}
          badge={<ScoreBadge score={rating.score} theme={theme} />}
          accessibilityLabel={`Share ${rating.product.name} with ${group.name}`} disabled={sharesBusy || !isSaved(rating)}
          value={pending?.matches(rating) ? pending.shared : rating.sharedGroupIds?.includes(id) ?? false}
          onChange={(shared) => void changeShares((entry) => entry.id === rating.id, shared, () => shared
            ? shareRatings(id, { mode: 'SELECTED', ratingIds: [rating.id] }) : unshareRating(id, rating.id))} />)}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 24 },
  section: { gap: 10 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
