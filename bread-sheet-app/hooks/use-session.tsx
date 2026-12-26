import { api } from '@/lib/api';
import { setActiveCacheUser } from '@/lib/offline/store';
import { readStoredSession, supabase } from '@/lib/supabase';
import { AuthChangeEvent, Session } from '@supabase/supabase-js';
import * as Linking from 'expo-linking';
import { type ReactNode, createContext, useContext, useEffect, useState } from 'react';

const SessionContext = createContext<{
    session: Session | null;
    isLoading: boolean;
    isAnonymous: boolean;
}>({
    session: null,
    isLoading: true,
    isAnonymous: false,
});

export function useSession() {
    return useContext(SessionContext);
}

const SYNC_EVENTS: AuthChangeEvent[] = ['INITIAL_SESSION', 'SIGNED_IN', 'USER_UPDATED', 'TOKEN_REFRESHED'];

export function SessionProvider({ children }: { children: ReactNode }) {
    const [session, setSession] = useState<Session | null>(null);
    const [isLoading, setIsLoading] = useState(true);

    useEffect(() => {
        let active = true;
        let receivedAuthState = false;
        const applySession = (session: Session | null) => {
            // Set the cache namespace before any consumers render for this user.
            setActiveCacheUser(session?.user.id ?? null);
            setSession(session);
            setIsLoading(false);
        };

        const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
            if (!active) return;
            // INITIAL_SESSION can be null after a failed refresh, even with a stored login.
            if (event === 'INITIAL_SESSION' && (!session || receivedAuthState)) return;
            receivedAuthState = true;
            applySession(session);
            if (session && SYNC_EVENTS.includes(event)) {
                // Leave the auth callback before calling back into auth-js (getSession).
                setTimeout(() => {
                    if (active) void api.post('/api/users/sync', {}, { expectedUserId: session.user.id }).catch(() => {});
                }, 0);
            }
        });

        void readStoredSession().then(stored => {
            if (active && !receivedAuthState) applySession(stored);
        });

        // Exchange auth code from deep link (email verification callback)
        const handleDeepLink = ({ url }: { url: string }) => {
            if (!active) return;
            const code = Linking.parse(url).queryParams?.code;
            if (typeof code === 'string') void supabase.auth.exchangeCodeForSession(code).catch(() => {});
        };
        void Linking.getInitialURL().then(url => { if (url) handleDeepLink({ url }); }).catch(() => {});
        const linkingSub = Linking.addEventListener('url', handleDeepLink);

        return () => {
            active = false;
            subscription.unsubscribe();
            linkingSub.remove();
        };
    }, []);

    return (
        <SessionContext.Provider value={{ session, isLoading, isAnonymous: session?.user.is_anonymous ?? false }}>
            {children}
        </SessionContext.Provider>
    );
}
