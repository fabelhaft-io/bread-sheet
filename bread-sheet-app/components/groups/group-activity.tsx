import { useEffect, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView } from 'react-native';
import { useRouter } from 'expo-router';
import { RatingCard } from '@/components/rating-card';
import { ResponsiveGrid } from '@/components/responsive/responsive-grid';
import { ThemedText } from '@/components/themed-text';
import { Colors } from '@/constants/theme';
import { getGroupActivity } from '@/features/groups/api';
import { formatGroupError, isNotGroupMemberAnymore } from '@/features/groups/errors';
import type { GroupActivity as ActivityPage } from '@/features/groups/types';
import { useCachedResource } from '@/hooks/use-cached-resource';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useFitToScreen } from '@/hooks/use-fit-to-screen';
import { OFFLINE_MESSAGE } from '@/lib/format-error';
import { groupActivityCache } from '@/lib/offline/caches';
import { SharingButton } from './sharing-controls';

export function GroupActivity({ id, openSharing, onMembershipLost }: {
  id: string; openSharing: () => void; onMembershipLost: () => void;
}) {
  const router = useRouter();
  const theme = useColorScheme() ?? 'light';
  const colors = Colors[theme];
  const { scrollProps } = useFitToScreen();
  const { data, error, isLoading, isOffline, isRevalidating, refresh } = useCachedResource({
    key: id, cache: groupActivityCache(id), fetcher: () => getGroupActivity(id),
  });
  const [more, setMore] = useState<{ first: ActivityPage; page: ActivityPage }>();
  const [paging, setPaging] = useState(false);
  const [pageError, setPageError] = useState<string>();
  // A refreshed first page invalidates the previously appended pages.
  const next = more?.first === data ? more?.page : undefined;
  const cursor = next ? next.nextCursor : data?.nextCursor;

  useEffect(() => {
    if (isNotGroupMemberAnymore(error)) onMembershipLost();
  }, [error, onMembershipLost]);

  const showMore = async () => {
    if (!data || !cursor || paging) return;
    setPaging(true);
    setPageError(undefined);
    try {
      const page = await getGroupActivity(id, cursor);
      setMore({ first: data, page: { ...page, items: [...(next?.items ?? []), ...page.items] } });
    } catch (err) {
      if (isNotGroupMemberAnymore(err)) onMembershipLost();
      else setPageError(formatGroupError(err, 'Could not load more ratings.'));
    } finally {
      setPaging(false);
    }
  };
  const items = [...(data?.items ?? []), ...(next?.items ?? [])];
  const message = isOffline ? OFFLINE_MESSAGE : error ? formatGroupError(error, 'Could not load activity.') : pageError;

  if (isNotGroupMemberAnymore(error)) return null;
  return (
    <ScrollView {...scrollProps} alwaysBounceVertical testID="group-activity" contentContainerStyle={{ padding: 16, gap: 10 }}
      refreshControl={<RefreshControl refreshing={isRevalidating} onRefresh={() => {
        setPageError(undefined);
        void refresh();
      }} />}>
      {message && <ThemedText accessibilityRole="alert">{message}</ThemedText>}
      {isLoading && <ActivityIndicator />}
      {data && !items.length && <>
        <ThemedText>Nothing shared yet. Choose what you share under My sharing.</ThemedText>
        <SharingButton onPress={openSharing}>My sharing</SharingButton>
      </>}
      <ResponsiveGrid gap={10}>
        {items.map((item) => (
          <RatingCard key={item.ratingId} entry={{ ...item, score: item.taste, createdAt: item.sharedAt }}
            memberName={item.username ?? 'Unnamed member'} theme={theme} bg={colors.icon + '12'} borderColor={colors.icon + '22'}
            textColor={colors.text} iconColor={colors.icon}
            onPress={() => router.push({ pathname: '/(app)/product/[id]', params: { id: item.product.id } })} />
        ))}
      </ResponsiveGrid>
      {cursor && <SharingButton onPress={showMore} disabled={paging || isRevalidating}>Show more</SharingButton>}
    </ScrollView>
  );
}
