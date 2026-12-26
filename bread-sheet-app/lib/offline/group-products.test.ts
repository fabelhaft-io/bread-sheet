import { listGroupProducts, listMyGroups } from '@/features/groups/api';
import type { GroupProducts } from '@/features/groups/types';
import { groupProductsCache, groupsCache, dropGroupFromCaches, ratingsSummaryCache, excludedGroupsCache } from './caches';
import { refreshGroupProducts } from './group-products';
import { __resetOfflineStoreForTests, setActiveCacheUser } from './store';

jest.mock('@/features/groups/api', () => ({ listGroupProducts: jest.fn(), listMyGroups: jest.fn() }));

const group = { id: 'g1', name: 'Household', average: 8, count: 1 };
const data: GroupProducts = { products: [{ id: 'p1', kind: 'PACKAGED', name: 'Bread',
  brand: null, image: null, gtin: '0000000000001', suggestedCategory: null, sharedAt: '2026-12-01', groups: [group] }] };
const list = jest.mocked(listMyGroups);
const download = jest.mocked(listGroupProducts);

beforeEach(() => {
  __resetOfflineStoreForTests();
  list.mockReset();
  download.mockReset();
});

it('skips guests and registered users with no group', async () => {
  setActiveCacheUser('solo');
  list.mockResolvedValue([]);
  await refreshGroupProducts(null);
  expect(list).not.toHaveBeenCalled();
  await refreshGroupProducts('solo');
  expect(list).toHaveBeenCalledWith('solo');
  expect(download).not.toHaveBeenCalled();
  expect(groupsCache.peek()).toEqual([]);
});

it('throttles periodic refreshes but downloads after a join or share, retaining data on failure', async () => {
  setActiveCacheUser('member');
  list.mockResolvedValue([{ id: 'g1', name: 'Household', memberCount: 2, myRole: 'ADMIN', createdAt: '2026-12-01' }]);
  download.mockResolvedValue(data);
  await refreshGroupProducts('member');
  await refreshGroupProducts('member');
  expect(download).toHaveBeenCalledTimes(1);
  expect(groupsCache.peek()?.map(({ id }) => id)).toEqual(['g1']);
  expect(groupProductsCache.peek()).toEqual(data);
  await refreshGroupProducts('member', 'joined');
  download.mockRejectedValueOnce(new Error('offline'));
  await refreshGroupProducts('member', 'changed');
  expect(download).toHaveBeenCalledTimes(3);
  expect(groupProductsCache.peek()).toEqual(data);
});

it('tries again at once after a failed download', async () => {
  setActiveCacheUser('retry');
  list.mockResolvedValue([{ id: 'g1', name: 'Household', memberCount: 2, myRole: 'ADMIN', createdAt: '2026-12-01' }]);
  download.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(data);
  await refreshGroupProducts('retry');
  await refreshGroupProducts('retry');
  expect(groupProductsCache.peek()).toEqual(data);
});

it('does not restore a departed group from a download already in flight', async () => {
  setActiveCacheUser('leaving');
  await groupProductsCache.write(data);
  await ratingsSummaryCache('p1').write({ groups: [group], mine: null, global: null });
  let finish!: (value: GroupProducts) => void;
  download.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const pending = refreshGroupProducts('leaving', 'joined');
  await dropGroupFromCaches('g1');
  finish(data);
  await pending;
  expect(groupProductsCache.peek()).toEqual({ products: [] });
  expect(excludedGroupsCache.peek()).toEqual(['g1']);
});
