import { listMyGroups } from '@/features/groups/api';
import type { GroupSummary } from '@/features/groups/types';
import { groupsCache } from '@/lib/offline/caches';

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
  const groups = await listMyGroups();
  loadedAt = Date.now();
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
