import { TICKET_TABS, type TicketTab } from "@/lib/internal-tickets/types";
import type { TicketFilters } from "@/lib/server/internal-tickets/list";

/** The list's filters from an address. Unknown values are ignored, except a status, which then finds nothing. */
export function ticketFilters(params: URLSearchParams): TicketFilters {
  const text = (name: string) => params.get(name)?.trim().slice(0, 200) || null;
  const tab = text("tab");
  const state = text("state");
  const sort = text("sort");
  // answer.<question id>=<value>
  const answers = Object.fromEntries([...params.entries()].filter(([key, value]) => key.startsWith("answer.") && value.trim()).map(([key, value]) => [key.slice(7), value.trim()]));
  return {
    tab: TICKET_TABS.includes(tab as TicketTab) ? (tab as TicketTab) : undefined, state: state === "open" || state === "closed" ? state : null,
    status: text("status"), categoryId: text("categoryId"), handlerId: text("handlerId"), raiserId: text("raiserId"), priority: text("priority"), q: text("q"),
    late: params.get("late") === "1", unread: params.get("unread") === "1", from: text("from"), to: text("to"),
    leadId: text("leadId"), opportunityId: text("opportunityId"), applicationId: text("applicationId"), caseId: text("caseId"),
    answers: Object.keys(answers).length ? answers : null, sort: sort ? { id: sort, desc: params.get("dir") !== "asc" } : null,
    page: Number(params.get("page")) || undefined, limit: Number(params.get("limit")) || undefined,
  };
}
