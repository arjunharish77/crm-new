"use client";

import { useState } from "react";
import { TicketView } from "@/components/internal-tickets/ticket-view";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

/** A ticket in a window over a record page: everything its own page has. The whole screen on a phone. */
export function TicketWindow({ ticketId, onClose, onChanged, onOpenTicket }: {
    ticketId: string | null;
    onClose: () => void;
    /** Something on the ticket changed, so a list behind the window may be old. */
    onChanged?: () => void;
    /** Opens another ticket in the same window (a follow-up). Without it, that ticket's own page opens. */
    onOpenTicket?: (id: string) => void;
}) {
    // The last ticket stays in place while the window fades away.
    const [shown, setShown] = useState(ticketId);
    if (ticketId && ticketId !== shown) setShown(ticketId);
    return (
        <Dialog open={!!ticketId} onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent
                showCloseButton={false} aria-describedby={undefined}
                // The chat takes the focus itself on a computer; on a phone that would open the keyboard.
                onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
                className="flex h-[min(52rem,calc(100dvh-2rem))] w-[calc(100dvw-2rem)] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-[min(1000px,calc(100dvw-2rem))] max-sm:h-dvh max-sm:max-h-dvh max-sm:w-dvw max-sm:max-w-none max-sm:rounded-none max-sm:border-0"
            >
                <DialogTitle className="sr-only">Internal ticket</DialogTitle>
                {shown ? <TicketView key={shown} ticketId={shown} inWindow onClose={onClose} onChanged={onChanged} onOpenTicket={onOpenTicket} /> : null}
            </DialogContent>
        </Dialog>
    );
}
