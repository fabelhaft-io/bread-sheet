import { listMyGroups } from '@/features/groups/api';
import type { GroupSummary } from '@/features/groups/types';
import { excludedGroupsCache, groupsCache, setGroupExcluded } from '@/lib/offline/caches';
import { refreshGroupProducts } from '@/lib/offline/group-products';
import { getActiveCacheUser } from '@/lib/offline/store';

import { useCachedResource } from './use-cached-resource';

/** How long the list counts as fresh when the tab is opened again. */
const FRESH_MS = 60_000;
let loadedAt = 0;

/** Call after anything that changes a group, so the list reloads on its next visit. */
export function invalidateMyGroups(): void {
  loadedAt = 0;
}

export function isMyGroupsFresh(): boolean {
  return Date.now() - loadedAt < FRESH_MS;
}

async function fetchMyGroups(): Promise<GroupSummary[]> {
  const userId = getActiveCacheUser();
  const excluded = (await excludedGroupsCache.read()) ?? [];
  const groups = await listMyGroups();
  loadedAt = Date.now();
  // Left on this device before this request, listed again: rejoined on another device.
  const rejoined = groups.filter(({ id }) => excluded.includes(id));
  for (const { id } of rejoined) await setGroupExcluded(id, false, userId);
  if (rejoined.length) void refreshGroupProducts(userId, 'joined');
  return groups;
}

/**
 * The caller's own groups (TICKET-P6-002 Slice B), stale-while-revalidate
 * over the on-disk cache — same pattern as `use-my-categories.ts`. `null`
 * `userId` (signed out) idles the hook entirely.
 */
export function useMyGroups(userId: string | null) {
  const { data, isLoading, isOffline, error, refresh, reseed } = useCachedResource<GroupSummary[]>({
    key: userId ? `groups:${userId}` : null,
    cache: groupsCache,
    fetcher: fetchMyGroups,
  });

  return { groups: data ?? [], groupsKnown: data !== null, isLoading, isOffline, error, refresh, reseed };
}
