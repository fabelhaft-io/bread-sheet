import AsyncStorage from '@react-native-async-storage/async-storage';
import { isAuthRetryableFetchError } from '@supabase/supabase-js';

import { api, NetworkError } from './api';
import { getNetworkOffline, setNetworkOffline } from './network-status';
import { enqueueRating, flushOutbox, readOutbox } from './offline/outbox';
import { setActiveCacheUser } from './offline/store';
import { supabase } from './supabase';

jest.mock('expo-file-system/legacy', () => ({ documentDirectory: null }));
// Expo's Babel preset reads public variables through this module in development.
jest.mock('expo/virtual/env', () => ({ env: {
  EXPO_PUBLIC_SUPABASE_URL: 'https://auth.example.test',
  EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY: 'test-key',
} }));

const storageKey = 'sb-auth-auth-token';
const expired = {
  user: { id: 'u1' }, access_token: 'expired', refresh_token: 'refresh', expires_at: 1,
};
const saved = {
  id: 'r1', taste: 8, product: { id: 'p1' },
};
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeAll(async () => {
  await supabase.auth.stopAutoRefresh();
  await supabase.auth.getSession();
  setActiveCacheUser('u1');
});

beforeEach(async () => {
  jest.useFakeTimers();
  setNetworkOffline(false);
  await AsyncStorage.setItem(storageKey, JSON.stringify(expired));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('gives up a hanging shared refresh, then sends the queued rating with fresh credentials', async () => {
  const tokenSignals: AbortSignal[] = [];
  let reachable = false;
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).includes('/token?')) {
      tokenSignals.push(init!.signal!);
      if (!reachable) return new Promise<Response>(() => {});
      return json({ ...expired, access_token: 'fresh', expires_at: Math.floor(Date.now() / 1000) + 3600, expires_in: 3600 });
    }
    return json(init?.method === 'POST' ? saved : [saved]);
  });

  await enqueueRating({ productId: 'p1', taste: 8, comment: null });
  const refresh = supabase.auth.getSession();
  const send = flushOutbox();
  await jest.advanceTimersByTimeAsync(8_000);
  expect((await send).remaining).toHaveLength(1);
  expect(getNetworkOffline()).toBe(true);
  expect(tokenSignals).toHaveLength(1);

  await jest.advanceTimersByTimeAsync(2_000);
  expect(tokenSignals[0].aborted).toBe(true);
  // Allow auth-js's own retry window to close while the connection still hangs.
  await jest.advanceTimersByTimeAsync(22_000);
  expect(isAuthRetryableFetchError((await refresh).error)).toBe(true);
  expect(tokenSignals.every(signal => signal.aborted)).toBe(true);

  reachable = true;
  // auth-js caches retryable failures briefly, then a new caller can refresh.
  await jest.advanceTimersByTimeAsync(60_000);
  expect((await flushOutbox()).synced).toEqual(['p1']);
  expect(await readOutbox()).toEqual([]);
  const credentials = expect.objectContaining({ Authorization: 'Bearer fresh' });
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/ratings$/),
    expect.objectContaining({ method: 'POST', headers: credentials }));
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/users\/me\/ratings$/),
    expect.objectContaining({ headers: credentials }));
  expect(getNetworkOffline()).toBe(false);
});

it('settles signOut even if the shared token refresh never answers', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(() => new Promise(() => {}));
  const refresh = supabase.auth.getSession();
  await jest.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  const signOut = supabase.auth.signOut();
  await jest.advanceTimersByTimeAsync(32_000);
  expect(isAuthRetryableFetchError((await refresh).error)).toBe(true);
  expect(isAuthRetryableFetchError((await signOut).error)).toBe(true);
});

it('reports being offline at the first failed refresh, while auth-js keeps retrying', async () => {
  jest.spyOn(global, 'fetch').mockRejectedValue(new TypeError('Network request failed'));
  const first = api.get('/api/users/me').catch(error => error);
  await jest.advanceTimersByTimeAsync(0);
  expect(await first).toBeInstanceOf(NetworkError);
  const second = api.get('/api/users/me').catch(error => error);
  await jest.advanceTimersByTimeAsync(1_000);
  expect(await second).toBeInstanceOf(NetworkError);
  await jest.advanceTimersByTimeAsync(30_000);
});
