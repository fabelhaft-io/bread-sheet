import { listGroupProducts, listMyGroups } from '@/features/groups/api';
import { groupProductsCache, groupsCache } from './caches';
import { getActiveCacheUser } from './store';

const REFRESH_INTERVAL = 60_000;
let latest: { userId: string; time: number } | undefined;

/** Normal revalidation is throttled; a confirmed mutation supersedes any older request. */
export async function refreshGroupProducts(userId: string | null, mutation?: 'joined' | 'changed') {
  if (!userId || getActiveCacheUser() !== userId) return;
  const time = Date.now();
  if (!mutation && latest?.userId === userId && time - latest.time < REFRESH_INTERVAL) return;
  const request = { userId, time };
  latest = request;
  const current = () => latest === request && getActiveCacheUser() === userId;
  try {
    // A successful join is already proof of membership. Otherwise consult
    // the existing list (or discover membership when it isn't cached yet).
    let groups = mutation === 'joined' ? null : await groupsCache.read();
    if (mutation !== 'joined' && !groups) {
      groups = await listMyGroups(userId);
      if (!current()) return;
      await groupsCache.write(groups);
    }
    if (!current()) return;
    const result = groups?.length === 0 ? { products: [] } : await listGroupProducts(userId);
    if (current()) await groupProductsCache.write(result);
  } catch {
    // Keep the last download, and let the next refresh try again at once.
    if (latest === request) latest = undefined;
  }
}
