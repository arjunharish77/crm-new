import { AsyncLocalStorage } from "node:async_hooks";
import type { TicketViewer } from "@/lib/server/internal-tickets/access";
import type { TicketAlert } from "@/lib/server/internal-tickets/notify";
import type { TicketRow } from "@/lib/server/internal-tickets/store";

// While many tickets are changed at once (bulk.ts): what is kept for the length of one request.

export type WaitingAlert = { userId: string; ticket: TicketRow; alert: TicketAlert };
export type TicketRun = {
  /** Sent at the end, so that a person gets one for all of them. */
  alerts: WaitingAlert[];
  /** What the others may open, asked once for a person and not again for every ticket; null: nothing here. */
  viewers: Map<string, TicketViewer | null>;
};
export const ticketRun = new AsyncLocalStorage<TicketRun>();
