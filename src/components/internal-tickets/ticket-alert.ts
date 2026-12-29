import { TICKET_TABS, ticketPath, type TicketTab } from "@/lib/internal-tickets/types";

// Alerts of internal tickets (lib/server/internal-tickets/notify.ts): where a click goes, and when none is needed.

type TicketAlertData = { type: string; ticketId: string };
const isTicketAlert = (data: unknown): data is TicketAlertData =>
    !!data && typeof data === "object" && String((data as TicketAlertData).type).startsWith("INTERNAL_TICKET_") && typeof (data as TicketAlertData).ticketId === "string" && !!(data as TicketAlertData).ticketId;

/** One alert about several tickets: the tab of the list they are in. */
const listLink = (data: unknown): string | null => {
    const { type, tab, show } = (data && typeof data === "object" ? data : {}) as { type?: unknown; tab?: unknown; show?: unknown };
    return type === "INTERNAL_TICKETS" ? `/dashboard/internal-tickets?tab=${TICKET_TABS.includes(tab as TicketTab) ? tab : "all"}${show === "all" ? "&show=all" : ""}` : null;
};

/** The ticket's own page, or the list for several; null when the alert isn't about tickets. */
export const ticketAlertLink = (data: unknown): string | null => (isTicketAlert(data) ? ticketPath(encodeURIComponent(data.ticketId)) : listLink(data));
export const isAboutSeveralTickets = (data: unknown) => listLink(data) !== null;

/** A new message of the ticket on screen, on its page or in its window, needs no pop-up: the chat shows it. */
export function isTicketMessageOnScreen(data: unknown): boolean {
    if (typeof document === "undefined" || document.visibilityState !== "visible" || !isTicketAlert(data) || data.type !== "INTERNAL_TICKET_MESSAGE") return false;
    const { pathname, search } = window.location;
    return pathname === ticketAlertLink(data) || new URLSearchParams(search).get("ticket") === data.ticketId;
}
