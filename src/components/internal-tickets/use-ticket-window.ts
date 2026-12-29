"use client";

import { useCallback, useRef } from "react";
import { useUrlState } from "@/hooks/use-url-state";

// Apart from ticket-window.tsx, so a record page has the address without downloading the chat.

/** The open ticket of a record page, kept in its address (?ticket=…): a link opens it and Back closes it. */
export function useTicketWindow() {
    const [ticketId, push] = useUrlState<string>("ticket", "", { push: true });
    const [, replace] = useUrlState<string>("ticket", "");
    const opened = useRef(false);
    const open = useCallback((id: string) => {
        // From one ticket to another in the window, Back still goes to the page.
        if (ticketId) replace(id);
        else { opened.current = true; push(id); }
    }, [ticketId, push, replace]);
    const close = useCallback(() => {
        if (!ticketId) return;
        // Opened by a click here: Back undoes that step. Opened from a link: there is no step to undo.
        if (opened.current) { opened.current = false; window.history.back(); }
        else replace("");
    }, [ticketId, replace]);
    return { ticketId: ticketId || null, open, close };
}
