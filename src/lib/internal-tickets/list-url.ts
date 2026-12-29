import { TICKET_PRIORITIES } from "@/lib/internal-tickets/category";
import { TICKET_STATUSES, TICKET_TABS, type TicketTab } from "@/lib/internal-tickets/types";

// The Internal tickets page's tab, search, filters, order and page, kept in the address: they survive a reload,
// and a report can link to them. The names are the ones GET /api/internal-tickets takes, except `show`:
//   show     `open` (also when left out), `closed`, `all`, or one or more statuses
//   answer.<question id>   an answer to one of the chosen category's questions

export const TICKET_PAGE_SIZES = [25, 50, 100] as const;
const SORTABLE = ["number", "status", "priority", "solveDueAt", "createdAt", "lastActivityAt"];

export type TicketListUrl = {
    tab: TicketTab | null; show: string; q: string; categoryId: string; handlerId: string; raiserId: string; priority: string; late: boolean; unread: boolean; from: string; to: string;
    answers: Record<string, string>; sort: { id: string; desc: boolean } | null; page: number; size: number;
};
export const NO_TICKET_FILTERS = { show: "open", q: "", categoryId: "", handlerId: "", raiserId: "", priority: "", late: false, unread: false, from: "", to: "", answers: {} } satisfies Partial<TicketListUrl>;

export function parseTicketListUrl(search: string): TicketListUrl {
    const params = new URLSearchParams(search);
    const text = (key: string) => params.get(key)?.trim().slice(0, 200) ?? "";
    const day = (key: string) => (/^\d{4}-\d{2}-\d{2}$/.test(text(key)) ? text(key) : "");
    const tab = text("tab") as TicketTab, sort = text("sort"), page = Number(text("page")), size = Number(text("size"));
    // A link made for the list's own request says `state` and `status`.
    const show = text("show") || text("status") || text("state");
    const statuses = show.split(",").filter((status) => (TICKET_STATUSES as readonly string[]).includes(status));
    return {
        tab: TICKET_TABS.includes(tab) ? tab : null,
        show: show === "closed" || show === "all" ? show : statuses.length ? statuses.join(",") : "open",
        q: text("q"), categoryId: text("categoryId"), handlerId: text("handlerId"), raiserId: text("raiserId"), priority: (TICKET_PRIORITIES as readonly string[]).includes(text("priority")) ? text("priority") : "",
        late: params.get("late") === "1", unread: params.get("unread") === "1", from: day("from"), to: day("to"),
        answers: Object.fromEntries([...params].filter(([key, value]) => key.startsWith("answer.") && value.trim()).map(([key, value]) => [key.slice(7), value.trim()])),
        sort: SORTABLE.includes(sort.replace(/^-/, "")) ? { id: sort.replace(/^-/, ""), desc: sort.startsWith("-") } : null,
        page: Number.isInteger(page) && page > 1 ? page - 1 : 0, size: (TICKET_PAGE_SIZES as readonly number[]).includes(size) ? size : TICKET_PAGE_SIZES[0],
    };
}

/** The query string after a change. Anything but the page goes back to page 1, and another category drops the answers asked for. */
export function ticketListSearch(current: string, patch: Partial<TicketListUrl>): string {
    const before = parseTicketListUrl(current);
    const next = { ...before, page: 0, ...(patch.categoryId !== undefined && patch.categoryId !== before.categoryId ? { answers: {} } : {}), ...patch };
    const params = new URLSearchParams(current);
    for (const key of [...params.keys()]) if (key.startsWith("answer.") || key === "status" || key === "state") params.delete(key);
    const put = (key: string, value: string) => { if (value) params.set(key, value); else params.delete(key); };
    put("tab", next.tab ?? "");
    put("show", next.show === "open" ? "" : next.show);
    put("q", next.q.trim());
    for (const key of ["categoryId", "handlerId", "raiserId", "priority", "from", "to"] as const) put(key, next[key]);
    for (const key of ["late", "unread"] as const) put(key, next[key] ? "1" : "");
    for (const [id, value] of Object.entries(next.answers)) put(`answer.${id}`, value);
    put("sort", next.sort ? `${next.sort.desc ? "-" : ""}${next.sort.id}` : "");
    put("page", next.page > 0 ? String(next.page + 1) : "");
    put("size", next.size === TICKET_PAGE_SIZES[0] ? "" : String(next.size));
    const text = params.toString();
    return text ? `?${text}` : "";
}

/** The same state as the parameters of GET /api/internal-tickets. */
export function ticketListRequest(state: TicketListUrl, tab: TicketTab): URLSearchParams {
    const params = new URLSearchParams({ tab, page: String(state.page + 1), limit: String(state.size) });
    if (state.show === "open" || state.show === "closed") params.set("state", state.show);
    else if (state.show !== "all") params.set("status", state.show);
    for (const key of ["q", "categoryId", "handlerId", "raiserId", "priority", "from", "to"] as const) if (state[key]) params.set(key, state[key]);
    for (const key of ["late", "unread"] as const) if (state[key]) params.set(key, "1");
    if (state.categoryId) for (const [id, value] of Object.entries(state.answers)) params.set(`answer.${id}`, value);
    if (state.sort) { params.set("sort", state.sort.id); params.set("dir", state.sort.desc ? "desc" : "asc"); }
    return params;
}

/** Whether anything narrows the list, apart from showing open tickets. */
export const ticketListNarrowed = (state: TicketListUrl) => (Object.keys(NO_TICKET_FILTERS) as Array<keyof typeof NO_TICKET_FILTERS>).some((key) => (key === "answers" ? Object.keys(state.answers).length > 0 : state[key] !== NO_TICKET_FILTERS[key]));
