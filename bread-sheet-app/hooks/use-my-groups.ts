import { listMyGroups } from '@/features/groups/api';
import type { GroupSummary } from '@/features/groups/types';
import { groupsCache } from '@/lib/offline/caches';

import { useCachedResource } from './use-cached-resource';

/**
 * The caller's own groups (TICKET-P6-002 Slice B), stale-while-revalidate
 * over the on-disk cache — same pattern as `use-my-categories.ts`. `null`
 * `userId` (signed out) idles the hook entirely.
 */
export function useMyGroups(userId: string | null) {
  const { data, isLoading, isOffline, error, refresh, reseed } = useCachedResource<GroupSummary[]>({
    key: userId ? `groups:${userId}` : null,
    cache: groupsCache,
    fetcher: listMyGroups,
  });

  return { groups: data ?? [], isLoading, isOffline, error, refresh, reseed };
}
