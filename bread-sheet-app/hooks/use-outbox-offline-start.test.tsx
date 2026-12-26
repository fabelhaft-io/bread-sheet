import { AuthRetryableFetchError, type Session } from '@supabase/supabase-js';
import { act, renderHook } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { api, NetworkError } from '@/lib/api';
import { BASE_BACKOFF_MS } from '@/lib/offline/outbox';
import { readStoredSession, supabase } from '@/lib/supabase';
import { OutboxProvider, useOutbox } from './use-outbox';
import { SessionProvider } from './use-session';

jest.mock('@/lib/supabase', () => ({
  readStoredSession: jest.fn(),
  supabase: { auth: { onAuthStateChange: jest.fn(), getSession: jest.fn() } },
}));
// Exercise the real offline store, using its AsyncStorage fallback.
jest.mock('expo-file-system/legacy', () => ({ documentDirectory: null }));

const wrapper = ({ children }: { children: ReactNode }) => (
  <SessionProvider><OutboxProvider>{children}</OutboxProvider></SessionProvider>
);

it('queues while auth is still retrying, then drains and signals reconnection on the next poll', async () => {
  const expired = { user: { id: 'A' }, access_token: 'expired', expires_at: 1 } as Session;
  jest.mocked(readStoredSession).mockResolvedValue(expired);
  type Callback = Parameters<typeof supabase.auth.onAuthStateChange>[0];
  let emit!: Callback;
  jest.mocked(supabase.auth.onAuthStateChange).mockImplementation(callback => {
    emit = callback;
    return { data: { subscription: { id: 'test', callback, unsubscribe: jest.fn() } } };
  });
  type SessionResult = Awaited<ReturnType<typeof supabase.auth.getSession>>;
  let finishRefresh!: (result: SessionResult) => void;
  const refreshing = new Promise<SessionResult>(resolve => { finishRefresh = resolve; });
  const getSession = jest.mocked(supabase.auth.getSession).mockReturnValue(refreshing);
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => [] } as Response);
  jest.useFakeTimers();
  try {
    const { result } = await renderHook(() => useOutbox(), { wrapper });
    const rating = { productId: 'p1', taste: 8, comment: null };
    const onReconnect = jest.fn(() => result.current.reportOffline('ratings', false));
    await act(async () => {
      const save = api.post('/api/ratings', rating).catch(async error => {
        expect(error).toBeInstanceOf(NetworkError);
        await result.current.enqueue(rating);
        result.current.reportOffline('ratings', true, onReconnect);
      });
      await jest.advanceTimersByTimeAsync(2_000);
      await save;
    });
    expect(result.current.isQueued('p1')).toBe(true);
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => {
      finishRefresh({ data: { session: null }, error: new AuthRetryableFetchError('Offline', 0) });
      await emit('INITIAL_SESSION', null);
      await jest.advanceTimersByTimeAsync(BASE_BACKOFF_MS);
    });
    expect(result.current.isQueued('p1')).toBe(true);
    expect(onReconnect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => {
      const fresh = { ...expired, access_token: 'fresh' };
      getSession.mockResolvedValue({ data: { session: fresh }, error: null });
      await emit('TOKEN_REFRESHED', fresh);
      await jest.advanceTimersByTimeAsync(BASE_BACKOFF_MS);
    });
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/ratings$/), expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer fresh' }),
    }));
    expect(result.current.isQueued('p1')).toBe(false);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
    fetch.mockRestore();
  }
});
