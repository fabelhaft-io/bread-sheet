import { useEffect, useSyncExternalStore } from 'react';
import { excludedGroupsCache, groupProductsCache, subscribeGroupProducts } from '@/lib/offline/caches';

export function useGroupProduct(userId: string | null, productId: string) {
  const data = useSyncExternalStore(subscribeGroupProducts, groupProductsCache.peek, groupProductsCache.peek);
  const excluded = useSyncExternalStore(subscribeGroupProducts, excludedGroupsCache.peek, excludedGroupsCache.peek);
  useEffect(() => {
    if (userId) void groupProductsCache.read();
  }, [userId]);
  return {
    product: userId ? data?.products.find(({ id }) => id === productId) : undefined,
    excluded: userId ? excluded : null,
  };
}
