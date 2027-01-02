"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { PhoneCall, X } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { lazyWindow } from "@/components/common/lazy-window";
import { emitRecordsChanged } from "@/lib/records-events";
import { nextPollDelayMs, shouldPromptOutcome, type TrackedCall } from "@/lib/active-call";

type OutcomeInput = { callLogId?: string | null; leadId?: string | null; opportunityId?: string | null; callStatus?: string | null };
type ActiveCallApi = { trackCall: (call: Omit<TrackedCall, "startedAt">) => void; openOutcome: (input: OutcomeInput) => void; /** A call is watched here, or its outcome window is open: a campaign's next call waits. */ busy: boolean };

// This provider is on every page of the CRM. "Log outcome" (its form, the
// follow-up task fields and their checks) is downloaded when a call first needs it.
// It starts downloading as soon as a call is being watched, so it's there when the call ends.
const loadLogCallOutcome = () => import("@/components/telephony/log-call-outcome-dialog").then((loaded) => loaded.LogCallOutcomeDialog);
const LogCallOutcomeDialog = lazyWindow(loadLogCallOutcome);

const ActiveCallContext = createContext<ActiveCallApi>({ trackCall: () => undefined, openOutcome: () => undefined, busy: false });
export const useActiveCall = () => useContext(ActiveCallContext);

// Watches the call a user just placed and opens "Log outcome" for it when it ends. Also the one
// place other screens open "Log outcome" for a call.
export function ActiveCallProvider({ children }: { children: React.ReactNode }) {
    const [call, setCall] = useState<TrackedCall | null>(null);
    const [outcome, setOutcome] = useState<OutcomeInput | null>(null);
    const prompted = useRef(false);

    const trackCall = useCallback((next: Omit<TrackedCall, "startedAt">) => {
        prompted.current = false;
        setCall({ ...next, startedAt: Date.now() });
    }, []);
    const openOutcome = useCallback((input: OutcomeInput) => setOutcome(input), []);

    const busy = !!call || !!outcome;
    const api = useMemo(() => ({ trackCall, openOutcome, busy }), [trackCall, openOutcome, busy]);

    useEffect(() => {
        if (!call) return;
        void loadLogCallOutcome().catch(() => undefined);
        let timer: number | undefined;
        let cancelled = false;
        const poll = async () => {
            if (cancelled) return;
            const delay = nextPollDelayMs(Date.now() - call.startedAt);
            if (delay === null) { setCall(null); return; }
            try {
                const status = await apiFetch<{ status: string }>(`/integrations/telephony/call-logs/${encodeURIComponent(call.callLogId)}`);
                if (cancelled) return;
                if (shouldPromptOutcome(status?.status, prompted.current)) {
                    prompted.current = true;
                    setOutcome({ callLogId: call.callLogId, leadId: call.leadId, opportunityId: call.opportunityId, callStatus: status.status });
                    setCall(null);
                    return;
                }
            } catch {
                // Not visible or gone: stop watching.
                if (!cancelled) setCall(null);
                return;
            }
            if (!cancelled) timer = window.setTimeout(poll, delay);
        };
        timer = window.setTimeout(poll, nextPollDelayMs(0) ?? 3000);
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [call]);

    return (
        <ActiveCallContext.Provider value={api}>
            {children}
            {call ? (
                <div role="status" className="fixed bottom-4 left-4 z-40 flex max-w-[calc(100vw-32px)] items-center gap-2 rounded-full border bg-card py-1.5 pl-3 pr-1.5 text-sm shadow-dialog">
                    <PhoneCall className="size-4 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 truncate">On a call{call.label ? ` with ${call.label}` : ""}</span>
                    <Button size="sm" variant="outline" onClick={() => { prompted.current = true; setOutcome({ callLogId: call.callLogId, leadId: call.leadId, opportunityId: call.opportunityId }); setCall(null); }}>Disposition</Button>
                    <Button size="icon-sm" variant="ghost" aria-label="Stop watching this call" onClick={() => setCall(null)}><X className="size-4" /></Button>
                </div>
            ) : null}
            {outcome ? (
                <LogCallOutcomeDialog
                    open
                    onClose={() => setOutcome(null)}
                    callLogId={outcome.callLogId}
                    leadId={outcome.leadId}
                    opportunityId={outcome.opportunityId}
                    callStatus={outcome.callStatus}
                    onLogged={() => { emitRecordsChanged("activity"); emitRecordsChanged("task"); }}
                />
            ) : null}
        </ActiveCallContext.Provider>
    );
}
