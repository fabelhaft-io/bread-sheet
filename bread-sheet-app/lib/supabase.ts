import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient, type Session } from '@supabase/supabase-js';
import { AppState, type AppStateStatus } from 'react-native';

import { setAuthReachable, withRequestTimeout } from './network-request';

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('Supabase URL and Publishable Key are required.');
}

// Keep the SDK default key so existing installs keep their persisted session.
const storageKey = `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`;

/**
 * Session persistence (P8-001).
 *
 * `persistSession` defaults to `true`, but auth-js resolves its storage in the
 * order: explicit `storage` → `globalThis.localStorage` → in-memory fallback.
 * React Native has no `localStorage`, so without an explicit adapter the session
 * lived in memory and died with the process: registered users saw the login
 * screen after every cold start, and anonymous users were handed a brand-new
 * user id (silently orphaning their earlier ratings).
 *
 * AsyncStorage is the adapter Supabase documents and tests. On web it is backed
 * by `localStorage`, so a single code path covers both platforms.
 */
export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  global: {
    // Bound the shared refresh itself, independently of any one API caller.
    fetch: async (input, init) => {
      try {
        const response = await withRequestTimeout(
          signal => fetch(input, { ...init, signal }),
          10_000,
          init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined),
        );
        setAuthReachable(true);
        return response;
      } catch (error) {
        setAuthReachable(false);
        throw error;
      }
    },
  },
  auth: {
    storage: AsyncStorage,
    storageKey,
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false, // handled manually via Linking on native
    flowType: 'pkce',
  },
});

/** Restore local identity for routing and caches only; API credentials still come from auth-js. */
export async function readStoredSession(): Promise<Session | null> {
  try {
    const raw = await AsyncStorage.getItem(storageKey);
    const session: Session | null = raw ? JSON.parse(raw) : null;
    return typeof session?.user?.id === 'string' && session.user.id &&
      typeof session.access_token === 'string' && typeof session.refresh_token === 'string'
      ? session : null;
  } catch {
    return null;
  }
}

/**
 * Drive token refresh off the app lifecycle: auth-js' refresh timer is useless
 * while the app is backgrounded (and on iOS the timer is suspended anyway), so
 * pause it and resume — which also refreshes immediately if the token expired
 * while away — on the next foreground.
 */
// RN 0.88 types `AppState.currentState` as `string | null | undefined`, not AppStateStatus.
function handleAppStateChange(state: AppStateStatus | string | null | undefined): void {
  if (state === 'active') {
    supabase.auth.startAutoRefresh();
  } else {
    supabase.auth.stopAutoRefresh();
  }
}

AppState.addEventListener('change', handleAppStateChange);
// The listener only fires on *changes*; prime it with the state at import time.
handleAppStateChange(AppState.currentState);
