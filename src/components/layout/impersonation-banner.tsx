'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { useAuth } from '@/providers/auth-provider';
import { apiFetch } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FormField } from '@/components/common/form-field';
import { StandardDialog } from '@/components/common/standard-dialog';
import { AlertTriangle, LogOut, ShieldCheck } from 'lucide-react';

type ExitAnswer = { user?: unknown; signedOut?: boolean; codeNeeded?: boolean; message?: string } | null | undefined;
type ExitStep =
    | { step: 'code'; error?: string }
    | { step: 'back'; to: string }
    | { step: 'signIn'; to: string; notice?: string };
type ExitAsk = { kind: 'ask' } | { kind: 'code'; code: string } | { kind: 'end' };

const FORM_ID = 'exit-visit-form';
const CODE_ID = 'exit-visit-code';

/**
 * What the window does with the server's answer (see /api/platform-admin/exit-impersonation): a code is
 * needed, or the one sent was wrong (the window stays, the words go beside the box); the admin is back
 * on their own session; or the visit has ended with nobody signed in and the browser goes to the sign-in
 * page. Anything that isn't exactly the admin's return never counts as one.
 */
export function afterExit(answer: ExitAnswer): ExitStep {
    if (answer?.codeNeeded) return { step: 'code', ...(answer.message ? { error: answer.message } : {}) };
    if (answer?.user && !answer.signedOut) return { step: 'back', to: '/platform-admin/tenants' };
    return { step: 'signIn', to: '/login', ...(answer?.message ? { notice: answer.message } : {}) };
}

/** What is sent: nothing to ask whether a code is needed, the typed code, or the way out that needs none. */
export function exitRequest(ask: ExitAsk): { code?: string; endVisit?: true } {
    if (ask.kind === 'end') return { endVisit: true };
    return ask.kind === 'code' ? { code: ask.code.replace(/\s/g, '') } : {};
}

// The box. Its own state, so a code typed once is gone when the window closes.
function ExitCodeForm({ busy, error, onSubmit }: { busy: boolean; error: string | null; onSubmit: (code: string) => void }) {
    const [code, setCode] = useState('');
    // The authenticator's code is six digits. A backup code has letters, so the keyboard changes for it.
    const [backupCode, setBackupCode] = useState(false);
    // After an answer (a wrong code) the cleared box has the focus again.
    useEffect(() => { if (!busy) document.getElementById(CODE_ID)?.focus(); }, [busy, error]);
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (busy || !code.trim()) return;
        onSubmit(code);
        setCode('');
    };
    return (
        <form id={FORM_ID} onSubmit={submit} className="space-y-2">
            <p className="text-sm text-muted-foreground">To go back to Super Admin, enter the code from your own authenticator app.</p>
            <FormField id={CODE_ID} label={backupCode ? 'Backup code' : 'Two-factor code'} required error={error}>
                <Input
                    inputMode={backupCode ? "text" : "numeric"} autoComplete="one-time-code" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                    maxLength={20} className="w-44 text-center text-lg tracking-widest" disabled={busy} autoFocus
                    value={code} onChange={(event) => setCode(event.target.value)}
                />
            </FormField>
            <Button type="button" variant="link" className="h-auto p-0" disabled={busy} onClick={() => { setBackupCode((on) => !on); document.getElementById(CODE_ID)?.focus(); }}>
                {backupCode ? 'Use the code from your authenticator app' : 'Use a backup code'}
            </Button>
        </form>
    );
}

export function ImpersonationBanner() {
    const { isImpersonating, user, login } = useAuth();
    const router = useRouter();
    const [busy, setBusy] = useState<ExitAsk['kind'] | null>(null);
    const [windowOpen, setWindowOpen] = useState(false);
    const [codeError, setCodeError] = useState<string | null>(null);

    if (!isImpersonating) {
        return null;
    }

    // F06 fix (WP05): previously read the platform admin's own raw session token back out of
    // sessionStorage and reapplied it directly -- a token sitting in sessionStorage is exactly
    // as XSS-exposed as one in a JS-readable cookie, and it was never actually invalidated, just
    // reused. The server now ends the support session and puts the admin back on the session the
    // visit was started from, if that one is still good; it never makes a new one (audit Jan 2027,
    // AUTH-03; see /api/platform-admin/exit-impersonation). It does so only with the admin's own
    // two-factor code (owner decision, 1 Jan 2027): a script in a page of the visited workspace can
    // press Exit, but it has no code. When the admin's own session has ended meanwhile, or the admin
    // chooses "End visit and sign in again", the browser is signed out and goes to the sign-in page.
    const leave = async (ask: ExitAsk) => {
        setBusy(ask.kind);
        try {
            const next = afterExit(await apiFetch('/platform-admin/exit-impersonation', { method: 'POST', body: JSON.stringify(exitRequest(ask)) }));
            if (next.step === 'code') {
                setCodeError(next.error ?? null);
                setWindowOpen(true);
                return;
            }
            if (next.step === 'back') {
                // A full page load on purpose: whatever ran in the visited person's pages must not run on as Super Admin.
                // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                window.location.href = next.to;
                return;
            }
            setWindowOpen(false);
            // Nobody is signed in now: the visited person's pages are dropped.
            await login();
            if (next.notice) toast.info(next.notice, { duration: 15000 });
            router.push(next.to);
        } catch (error: any) {
            // The window stays with what went wrong; the visit is as it was.
            if (ask.kind === 'code') setCodeError(error?.message || "The code couldn't be checked. Try again.");
            else toast.error(error?.message || "The visit couldn't be ended. Try again.");
        } finally {
            setBusy(null);
        }
    };

    return (
        <div className="border-b border-status-warning-foreground/30 bg-status-warning text-status-warning-foreground">
            <div className="container mx-auto px-4 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-3 break-words">
                    <AlertTriangle className="size-5 shrink-0" aria-hidden />
                    <div>
                        <span className="font-semibold">Impersonating:</span>{' '}
                        <span className="font-medium">{user?.name}</span> ({user?.email})
                    </div>
                </div>
                <Button
                    onClick={() => void leave({ kind: 'ask' })}
                    disabled={busy !== null}
                    size="sm"
                    variant="outline"
                    className="bg-yellow-600 hover:bg-yellow-700 text-white border-yellow-700"
                >
                    <LogOut className="h-4 w-4 mr-2" />
                    Exit Impersonation
                </Button>
            </div>
            <StandardDialog
                open={windowOpen}
                // Not while a request is on its way.
                onClose={() => { if (busy !== null) return; setWindowOpen(false); setCodeError(null); }}
                title="Back to Super Admin"
                icon={<ShieldCheck className="size-4" />}
                maxWidth="xs"
                actions={(
                    <>
                        <Button type="button" variant="outline" disabled={busy !== null} isLoading={busy === 'end'} onClick={() => void leave({ kind: 'end' })}>End visit and sign in again</Button>
                        <Button type="submit" form={FORM_ID} disabled={busy !== null} isLoading={busy === 'code'}>Back to Super Admin</Button>
                    </>
                )}
            >
                <ExitCodeForm busy={busy !== null} error={codeError} onSubmit={(code) => void leave({ kind: 'code', code })} />
            </StandardDialog>
        </div>
    );
}
