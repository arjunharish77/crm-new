"use client";

import { useState } from "react";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { lazyWindow } from "@/components/common/lazy-window";
import { useAuth } from "@/providers/auth-provider";

const BookWindow = lazyWindow(() => import("./book-window").then((loaded) => loaded.BookWindow));

/** "Booking" in the Add menu of a lead or an opportunity: staff book a time for the student. */
export function useBookFor(leadId: string | null | undefined, opportunityId: string | null, onBooked: () => unknown) {
    const { user } = useAuth(), calling = useModuleEnabled("TELEPHONY"), [open, setOpen] = useState(false), isPartner = !!(user?.role as { permissions?: { isPartnerRole?: boolean } } | null | undefined)?.permissions?.isPartnerRole;
    return { canBook: calling && !!leadId && !isPartner, book: () => setOpen(true), element: open && leadId ? <BookWindow leadId={leadId} opportunityId={opportunityId} onClose={() => setOpen(false)} onBooked={onBooked} /> : null };
}
