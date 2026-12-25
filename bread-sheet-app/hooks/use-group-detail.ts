import { getGroup } from '@/features/groups/api';
import type { GroupDetail } from '@/features/groups/types';
import { groupDetailCache } from '@/lib/offline/caches';

import { useCachedResource } from './use-cached-resource';

/**
 * One group's detail (TICKET-P6-002 Slice B) — members, role, and the invite
 * code when the caller is currently `ADMIN`. `null` `groupId` idles the hook.
 */
export function useGroupDetail(groupId: string | null) {
  const { data, isLoading, isOffline, error, refresh, reseed } = useCachedResource<GroupDetail>({
    key: groupId,
    cache: groupId ? groupDetailCache(groupId) : groupDetailCache('__none__'),
    fetcher: () => getGroup(groupId as string),
    enabled: groupId !== null,
  });

  return { group: data, isLoading, isOffline, error, refresh, reseed };
}
