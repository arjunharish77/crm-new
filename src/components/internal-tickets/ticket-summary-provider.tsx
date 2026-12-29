"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { useModuleAccess } from "@/hooks/use-module-access";
import { apiFetch } from "@/lib/api";
import type { TicketSummary } from "@/lib/internal-tickets/types";
import { INTERNAL_TICKETS_MODULE_KEY } from "@/lib/module-availability";
import { isPartnerUser } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";

// The numbers of Internal Tickets, asked for once for the whole dashboard and kept fresh by the live signals.

type Context = {
    summary: TicketSummary | null;
    /** Reads the numbers again. */
    refresh: () => void;
};
const SummaryContext = createContext<Context>({ summary: null, refresh: () => undefined });
export const useTicketSummary = () => useContext(SummaryContext);

/** Whether Internal Tickets is there for this person, and whether they may raise one: the server's own rule (access.ts). */
export function useTicketAccess(): { open: boolean; canRaise: boolean } {
    const { user } = useAuth();
    const moduleOn = useModuleEnabled(INTERNAL_TICKETS_MODULE_KEY);
    const can = useModuleAccess();
    const open = !!user && moduleOn && !isPartnerUser(user as any) && can("internalTickets");
    return { open, canRaise: open && can("internalTickets", "write") };
}

export function TicketSummaryProvider({ children }: { children: React.ReactNode }) {
    const { user } = useAuth();
    const active = useTicketAccess().open && !!user?.tenantId;
    // Whose numbers they are: another person's are never shown, also not for a moment.
    const owner = active ? `${user?.tenantId}:${user?.id}` : null;
    const [state, setState] = useState<{ owner: string; summary: TicketSummary } | null>(null);

    const load = useCallback(() => {
        if (!owner) return;
        // A failed refresh keeps the last known numbers; the next signal tries again.
        apiFetch<TicketSummary>("/internal-tickets/summary").then((summary) => setState({ owner, summary }), () => undefined);
    }, [owner]);
    useEffect(() => { load(); }, [load]);

    const summary = state && state.owner === owner ? state.summary : null;
    // Only for a change to one of their own tickets. The list reads the numbers of the other tabs again itself.
    useChatSignal(summary?.refs.mine ?? null, load);

    const value = useMemo(() => ({ summary, refresh: load }), [summary, load]);
    return <SummaryContext.Provider value={value}>{children}</SummaryContext.Provider>;
}
