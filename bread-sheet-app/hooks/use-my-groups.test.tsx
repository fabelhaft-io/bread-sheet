import { renderHook, waitFor } from '@testing-library/react-native';

import { api } from '@/lib/api';
import { excludedGroupsCache, setGroupExcluded } from '@/lib/offline/caches';
import { setActiveCacheUser } from '@/lib/offline/store';

import { useMyGroups } from './use-my-groups';

jest.mock('@/lib/api');

test('a group left here and rejoined on another device is shown again', async () => {
  await setActiveCacheUser('user');
  await setGroupExcluded('rejoined', true);
  await setGroupExcluded('left', true);
  jest.mocked(api.get).mockResolvedValue([{ id: 'rejoined', name: 'Family' }]);

  const { result } = await renderHook(() => useMyGroups('user'));

  await waitFor(() => expect(result.current.groups).toHaveLength(1));
  await waitFor(() => expect(excludedGroupsCache.peek()).toEqual(['left']));
});
