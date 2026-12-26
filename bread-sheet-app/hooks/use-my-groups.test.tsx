import { renderHook, waitFor } from '@testing-library/react-native';

import { api } from '@/lib/api';
import { excludedGroupsCache, groupProductsCache, setGroupExcluded } from '@/lib/offline/caches';
import { setActiveCacheUser } from '@/lib/offline/store';

import { useMyGroups } from './use-my-groups';

jest.mock('@/lib/api');

test('a group left here and rejoined on another device is shown again', async () => {
  await setActiveCacheUser('user');
  await setGroupExcluded('rejoined', true);
  const product = { id: 'p', groups: [{ id: 'rejoined', count: 1 }] };
  jest.mocked(api.get).mockImplementation(async (path) => {
    if (path === '/api/groups/products') return { products: [product] };
    // Left while the list is on its way: this answer is already out of date.
    await setGroupExcluded('just-left', true);
    return [{ id: 'rejoined' }, { id: 'just-left' }];
  });

  await renderHook(() => useMyGroups('user'));

  await waitFor(() => expect(groupProductsCache.peek()?.products).toEqual([product]));
  expect(excludedGroupsCache.peek()).toEqual(['just-left']);
});
