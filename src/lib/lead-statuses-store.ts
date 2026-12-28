import { sharedGet } from "@/lib/shared-lists";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";
import type { StatusTone } from "@/lib/display/status";

// The workspace's lead statuses, shared by every status picker, badge and filter. The snapshot
// belongs to one workspace + person; a response that arrives after the identity changed is
// dropped; a failure is reported (error: true) and the next load retries instead of keeping the
// built-in fallback for the rest of the session.
export type LeadStatus = {
    id: string;
    key: string;
    label: string;
    tone: StatusTone;
    category: "OPEN" | "CONVERTED" | "LOST";
    order: number;
    isActive: boolean;
};

export type LeadStatusesSnapshot = { scope: string; statuses: LeadStatus[]; loaded: boolean; error: boolean };

export const LEAD_STATUS_FALLBACK: LeadStatus[] = [
    { id: "NEW", key: "NEW", label: "New", tone: "info", category: "OPEN", order: 10, isActive: true },
    { id: "CONTACTED", key: "CONTACTED", label: "Contacted", tone: "info", category: "OPEN", order: 20, isActive: true },
    { id: "QUALIFIED", key: "QUALIFIED", label: "Qualified", tone: "accent", category: "OPEN", order: 30, isActive: true },
    { id: "CONVERTED", key: "CONVERTED", label: "Converted", tone: "success", category: "CONVERTED", order: 40, isActive: true },
    { id: "LOST", key: "LOST", label: "Lost", tone: "danger", category: "LOST", order: 50, isActive: true },
];

const empty = (scope: string): LeadStatusesSnapshot => ({ scope, statuses: LEAD_STATUS_FALLBACK, loaded: false, error: false });

let snapshot: LeadStatusesSnapshot = empty("signed-out");
let inflight: { scope: string; promise: Promise<void> } | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

registerSessionCache(() => {
    snapshot = empty(sessionCacheScope());
    inflight = null;
    emit();
});

// Idempotent: returns the same object until the scope or the data changes.
export function getLeadStatusesSnapshot(): LeadStatusesSnapshot {
    const scope = sessionCacheScope();
    if (snapshot.scope !== scope) {
        snapshot = empty(scope);
        inflight = null;
    }
    return snapshot;
}

export function subscribeLeadStatuses(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function loadLeadStatuses(force = false): Promise<void> {
    const scope = getLeadStatusesSnapshot().scope;
    if (inflight && inflight.scope === scope && !force) return inflight.promise;
    // A Super Admin outside a workspace has no lead statuses, and the server would refuse the request
    // (UI review 23 Dec 2026, B10): the built-in ones are used without asking.
    if (scope.startsWith("platform:")) {
        if (!snapshot.loaded) {
            snapshot = { ...snapshot, loaded: true };
            emit();
        }
        return Promise.resolve();
    }
    const promise = sharedGet<LeadStatus[]>("/lead-statuses", { fresh: force })
        .then((rows) => {
            if (sessionCacheScope() !== scope) return;
            snapshot = { scope, statuses: Array.isArray(rows) && rows.length ? rows : LEAD_STATUS_FALLBACK, loaded: true, error: false };
        })
        .catch(() => {
            if (sessionCacheScope() !== scope) return;
            snapshot = { ...getLeadStatusesSnapshot(), loaded: true, error: true };
        })
        .finally(() => {
            if (inflight?.promise === promise) inflight = null;
            emit();
        });
    inflight = { scope, promise };
    return promise;
}
