
"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { User, AuthContextType } from '../types/auth';
import { EditorDraftProvider } from './editor-draft-provider';
import { AiMessageDraftProvider } from './ai-message-draft-provider';
import { clearUserScopedStorageOnSignOut, removeLegacySharedStorage, setStorageUserScope } from '@/lib/storage';
import { dropOthersCaches, resetSessionCaches, setSessionCacheScope } from '@/lib/session-cache-registry';
import { openAfresh } from '@/lib/fresh-page';
import { handOverStartUp, readStartUpAnswer } from '@/lib/start-up';
import { setSharedListAccess } from '@/lib/shared-list-store';
import { alertsAfterSignIn, leaveAlerts } from '@/components/alerts/this-device';

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const API_URL = '/api';
// Signing out waits this long at most for the server to say that the session has ended.
const LONGEST_GOODBYE_MS = 4_000;

const fetchMe = async (): Promise<User | null> => {
    try {
        const res = await fetch(`${API_URL}/auth/me`);
        return res.ok ? await res.json() : null;
    } catch (e) {
        console.error('[Auth] Failed to fetch user profile:', e);
        return null;
    }
};

// WP-10: an administrator-set temporary password must be replaced before anything else. The server enforces it on every
// API; this only takes the browser to the page that does it. Its own small part, because it has to follow the address:
// read in AuthProvider, every step inside the CRM would draw the whole page again (FE-17, audit of January 2027).
function PasswordFirst({ needed }: { needed: boolean }) {
    const router = useRouter();
    const pathname = usePathname();
    useEffect(() => {
        if (needed && pathname !== '/change-password') router.replace('/change-password');
    }, [needed, pathname, router]);
    return null;
}

const identityOf = (person: User | null) => JSON.stringify([person?.tenantId, person?.id, person?.isImpersonating]);
const scopeOf = (person: User | null) => ({ tenantId: person?.tenantId, userId: person?.id, impersonating: !!person?.isImpersonating });

// F06 fix (WP05): this provider used to read/write the session token itself via js-cookie
// (`Cookies.get('token')`, jwt-decode'd client-side as a fallback) and hand raw token values
// around for impersonation. The session is now an HttpOnly cookie the server sets directly on
// login/impersonate/exit-impersonate responses -- the browser attaches it automatically to
// every same-origin request, and no client-side code ever sees or stores the raw value.
// `login()`/`refreshUser()` (same function) just asks the server who's currently authenticated.
export function AuthProvider({ children }: { children: React.ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    // isLoading starts true and only becomes false AFTER the profile fetch settles
    const [isLoading, setIsLoading] = useState(true);
    // Signing out: on the way to the sign-in page nothing of the CRM is drawn. A page drawn for nobody asks the server, is
    // refused, and sends the browser there a second time as if the session had expired.
    const [leaving, setLeaving] = useState(false);
    const initRef = useRef(false);
    // Per-person browser storage (round-2 plan N3). Set while rendering so children read the
    // right slot on their first render.
    setStorageUserScope(user?.tenantId, user?.id);
    // In-memory caches key their entries by this scope from this render on.
    setSessionCacheScope(scopeOf(user));

    // Lists shared between tabs start afresh when the server says this person's access changed.
    setSharedListAccess(user);

    useEffect(() => {
        if (initRef.current) return;
        initRef.current = true;

        removeLegacySharedStorage();
        const init = async () => {
            const start = await readStartUpAnswer();
            // Nobody: to the sign-in page at once, with the waiting frame as it is. The page to choose a password does it itself.
            if (start && !start.user && window.location.pathname !== '/change-password') {
                openAfresh(start.signInAt);
                return;
            }
            const profile = start ? start.user : await fetchMe();
            // The browser's memory may be another person's: this provider starts again with each area (sign-in has none).
            setSessionCacheScope(scopeOf(profile));
            dropOthersCaches();
            if (start?.user) handOverStartUp(start.answers);
            setUser(profile);
            setIsLoading(false);
        };

        init();
    }, []);

    // Reads "who am I now" from the server again, for the same person: a new name, two-factor just set up. Another
    // person, workspace or visit starts with a full page load instead (lib/fresh-page.ts).
    const login = useCallback(async () => {
        const profile = await fetchMe();
        setUser(profile);
        void alertsAfterSignIn(profile);
    }, []);

    // Round-2 plan P1: the tree below used to be keyed on the user's identity, so the first
    // "who am I" answer (nobody -> you) remounted the whole app and every page loaded twice.
    // It now starts a fresh tree only when the identity changes after that first answer
    // (signing in or out, starting or ending impersonation).
    const identity = identityOf(user);
    const settledIdentity = useRef<string | null>(null);
    const [generation, setGeneration] = useState(0);
    useEffect(() => {
        if (isLoading) return;
        if (settledIdentity.current === null) {
            settledIdentity.current = identity;
            return;
        }
        if (settledIdentity.current !== identity) {
            settledIdentity.current = identity;
            resetSessionCaches();
            setGeneration((current) => current + 1);
        }
    }, [identity, isLoading]);

    // The browser can show a page again as it was when it was left (Back after a full page load). Not to somebody else.
    useEffect(() => {
        const shownAgain = async (event: PageTransitionEvent) => {
            if (!event.persisted) return;
            const now = await fetchMe();
            if (leaving || identityOf(now) !== identity) window.location.reload();
        };
        window.addEventListener('pageshow', shownAgain);
        return () => window.removeEventListener('pageshow', shownAgain);
    }, [identity, leaving]);

    const impersonating = !!user?.isImpersonating;
    // The page goes at once. The browser moves on when the server has ended the session: a new sign-in that overtook the
    // end of the old one would be ended with it.
    const logout = useCallback(() => {
        setLeaving(true);
        clearUserScopedStorageOnSignOut();
        // No more alerts on this device. While signed in as somebody else they are the visitor's own, and stay.
        const alertsDevice = impersonating ? null : leaveAlerts();
        const ended = fetch(`${API_URL}/auth/logout`, { method: 'POST', keepalive: true, ...(alertsDevice ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alertsDevice }) } : {}) }).catch(() => undefined);
        void Promise.race([ended, new Promise((resolve) => setTimeout(resolve, LONGEST_GOODBYE_MS))]).then(() => openAfresh('/login'));
    }, [impersonating]);

    const value = useMemo(() => ({ user, login, logout, isAuthenticated: !!user, isLoading, isImpersonating: impersonating }), [user, login, logout, isLoading, impersonating]);

    return (
        <AuthContext.Provider value={value}>
            <PasswordFirst needed={!!user?.passwordChangeRequired} />
            <AiMessageDraftProvider key={generation}>
                <EditorDraftProvider>
                    {leaving ? <p role="status" className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">Signing out…</p> : children}
                </EditorDraftProvider>
            </AiMessageDraftProvider>
        </AuthContext.Provider>
    );
}

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};
