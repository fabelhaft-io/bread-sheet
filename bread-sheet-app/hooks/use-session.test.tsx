import React from 'react';
import { act, renderHook } from '@testing-library/react-native';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';

import * as Linking from 'expo-linking';
import { api } from '@/lib/api';
import { getActiveCacheUser } from '@/lib/offline/store';
import { readStoredSession, supabase } from '@/lib/supabase';
import { SessionProvider, useSession } from './use-session';

jest.mock('@/lib/supabase', () => ({
  readStoredSession: jest.fn(),
  supabase: { auth: { onAuthStateChange: jest.fn(), exchangeCodeForSession: jest.fn() } },
}));
jest.mock('expo-linking', () => ({
  getInitialURL: jest.fn().mockResolvedValue(null),
  addEventListener: () => ({ remove: jest.fn() }),
  parse: jest.fn(),
}));
jest.mock('@/lib/api', () => ({ api: { post: jest.fn().mockResolvedValue({}) } }));

const guest = { access_token: 'expired', expires_at: 1, user: { id: 'A', is_anonymous: true } } as Session;
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SessionProvider>{children}</SessionProvider>
);
const unsubscribe = jest.fn();
let emit: (event: AuthChangeEvent, session: Session | null) => void;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(readStoredSession).mockResolvedValue(null);
  jest.mocked(supabase.auth.onAuthStateChange).mockImplementation((callback) => {
    emit = callback;
    return { data: { subscription: { id: 'test', callback, unsubscribe } } };
  });
});

it('opens the stored guest account without waiting for auth, then keeps it through a failed refresh', async () => {
  jest.mocked(readStoredSession).mockResolvedValue(guest);
  const { result, unmount } = await renderHook(() => ({ ...useSession(), cacheUser: getActiveCacheUser() }), { wrapper });
  expect(result.current).toMatchObject({ session: guest, isLoading: false, isAnonymous: true, cacheUser: 'A' });

  // auth-js emits this when the refresh ends with a retryable fetch error.
  await act(() => emit('INITIAL_SESSION', null));
  expect(result.current).toMatchObject({ session: guest, cacheUser: 'A' });

  const refreshed = { ...guest, access_token: 'fresh' };
  await act(() => emit('TOKEN_REFRESHED', refreshed));
  expect(result.current).toMatchObject({ session: refreshed, cacheUser: 'A' });

  const upgraded = { ...refreshed, user: { ...guest.user, is_anonymous: false } };
  await act(() => emit('USER_UPDATED', upgraded));
  expect(result.current).toMatchObject({ isAnonymous: false, cacheUser: 'A' });

  // An offline sign-out failure emits no SIGNED_OUT; an ended login does.
  await act(() => emit('SIGNED_OUT', null));
  expect(result.current).toMatchObject({ session: null, cacheUser: null });

  const other = { ...upgraded, user: { ...upgraded.user, id: 'B' } };
  await act(() => emit('SIGNED_IN', other));
  expect(result.current).toMatchObject({ session: other, cacheUser: 'B' });
  await unmount();
  expect(unsubscribe).toHaveBeenCalled();
});

it('finishes loading with no login on first offline start, even before INITIAL_SESSION', async () => {
  const { result } = await renderHook(() => useSession(), { wrapper });
  expect(result.current).toEqual({ session: null, isLoading: false, isAnonymous: false });
  expect(getActiveCacheUser()).toBeNull();
});

it.each(['SIGNED_OUT', 'SIGNED_IN'] as const)('does not let a delayed disk read overwrite %s', async (event) => {
  let restore!: (session: Session) => void;
  jest.mocked(readStoredSession).mockReturnValue(new Promise(resolve => { restore = resolve; }));
  const { result } = await renderHook(() => useSession(), { wrapper });
  expect(result.current.isLoading).toBe(true);

  const next = event === 'SIGNED_IN' ? { ...guest, user: { ...guest.user, id: 'B' } } : null;
  await act(() => emit(event, next));
  await act(() => restore(guest));
  expect(result.current.session).toEqual(next);
  expect(result.current.isLoading).toBe(false);
  expect(getActiveCacheUser()).toBe(next?.user.id ?? null);
});

it('does not hold the stored login for a hanging deep-link exchange or user sync', async () => {
  jest.useFakeTimers();
  try {
    const hang = () => new Promise<never>(() => {});
    jest.mocked(readStoredSession).mockResolvedValue(guest);
    jest.mocked(Linking.getInitialURL).mockResolvedValueOnce('breadsheet://auth/callback?code=test');
    jest.mocked(Linking.parse).mockReturnValueOnce({ scheme: 'breadsheet', hostname: 'auth', path: 'callback', queryParams: { code: 'test' } });
    jest.mocked(supabase.auth.exchangeCodeForSession).mockImplementationOnce(hang);
    jest.mocked(api.post).mockImplementationOnce(hang);
    const { result, unmount } = await renderHook(() => useSession(), { wrapper });
    expect(supabase.auth.exchangeCodeForSession).toHaveBeenCalledWith('test');
    expect(result.current).toMatchObject({ session: guest, isLoading: false });
    await act(() => emit('TOKEN_REFRESHED', guest));
    expect(api.post).not.toHaveBeenCalled();
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(api.post).toHaveBeenCalledWith('/api/users/sync', {}, { expectedUserId: 'A' });
    expect(result.current).toMatchObject({ session: guest, isLoading: false });
    await unmount();
  } finally {
    jest.useRealTimers();
  }
});
