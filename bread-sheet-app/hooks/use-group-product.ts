import { useEffect, useSyncExternalStore } from 'react';
import { excludedGroupsCache, groupProductsCache, groupsCache, subscribeGroupProducts } from '@/lib/offline/caches';

export function useGroupProducts(userId: string | null) {
  const data = useSyncExternalStore(subscribeGroupProducts, groupProductsCache.peek, groupProductsCache.peek);
  const excluded = useSyncExternalStore(subscribeGroupProducts, excludedGroupsCache.peek, excludedGroupsCache.peek);
  useEffect(() => {
    if (userId) void groupProductsCache.read();
  }, [userId]);
  return { data: userId ? data : null, excluded: userId ? excluded : null };
}

export function useGroupProduct(userId: string | null, productId: string) {
  const { data, excluded } = useGroupProducts(userId);
  return { product: data?.products.find(({ id }) => id === productId), excluded };
}

export function useHasGroups(userId: string | null) {
  const groups = useSyncExternalStore(subscribeGroupProducts, groupsCache.peek, groupsCache.peek);
  useEffect(() => {
    if (userId) void groupsCache.read();
  }, [userId]);
  return !!userId && !!groups?.length;
}
