// The Cases list's search, filters, order and page, kept in the address: they survive a reload, and
// going back from a case shows the same list (UI-15).

export const CASE_PAGE_SIZES = [25, 50, 100] as const;
export const CASE_SORTABLE = ["caseNumber", "statusId", "priorityId", "queueId", "ownerId", "resolutionDueAt", "createdAt"] as const;

/** "No queue" and "no owner" in a filter. */
export const CASE_NONE = "none";

// Every one of these can be used in a link, e.g. from a report:
//   q                      search words
//   status, priority, type an id
//   queue                  an id, or `none`
//   owner                  a person's id, `me` or `none`
//   team                   the owner's team id (admins, managers and people who see all records)
//   state                  `open` or `closed`
//   from, to               the days it was created between, YYYY-MM-DD, in the workspace's time zone
//   sort, page, size       the order (`-` first for newest or largest first) and the page
export type CaseListUrl = { q: string; status: string; priority: string; queue: string; type: string; owner: string; team: string; state: "" | "open" | "closed"; from: string; to: string; sort: { id: string; desc: boolean } | null; page: number; size: number };

export function parseCaseListUrl(search: string): CaseListUrl {
    const params = new URLSearchParams(search);
    const page = Number(params.get("page"));
    const size = Number(params.get("size"));
    const sort = params.get("sort") ?? "";
    const sortId = sort.replace(/^-/, "");
    const state = params.get("state");
    const day = (key: string) => { const value = params.get(key) ?? ""; return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : ""; };
    return {
        q: params.get("q") ?? "",
        status: params.get("status") ?? "",
        priority: params.get("priority") ?? "",
        queue: params.get("queue") ?? "",
        type: params.get("type") ?? "",
        owner: params.get("owner") ?? "",
        team: params.get("team") ?? "",
        state: state === "open" || state === "closed" ? state : "",
        from: day("from"),
        to: day("to"),
        sort: (CASE_SORTABLE as readonly string[]).includes(sortId) ? { id: sortId, desc: sort.startsWith("-") } : null,
        page: Number.isInteger(page) && page > 1 ? page - 1 : 0,
        size: (CASE_PAGE_SIZES as readonly number[]).includes(size) ? size : CASE_PAGE_SIZES[0],
    };
}

/** The query string after a change. Anything but the page number goes back to page 1; defaults are left out. */
export function caseListUrlSearch(current: string, patch: Partial<CaseListUrl>): string {
    const next = { ...parseCaseListUrl(current), page: 0, ...patch };
    const params = new URLSearchParams(current);
    const put = (key: string, value: string) => { if (value) params.set(key, value); else params.delete(key); };
    put("q", next.q.trim());
    put("status", next.status);
    put("priority", next.priority);
    for (const key of ["queue", "type", "owner", "team", "state", "from", "to"] as const) put(key, next[key]);
    put("sort", next.sort ? `${next.sort.desc ? "-" : ""}${next.sort.id}` : "");
    put("page", next.page > 0 ? String(next.page + 1) : "");
    put("size", next.size === CASE_PAGE_SIZES[0] ? "" : String(next.size));
    const text = params.toString();
    return text ? `?${text}` : "";
}

export const NO_CASE_FILTERS = { q: "", status: "", priority: "", queue: "", type: "", owner: "", team: "", state: "", from: "", to: "" } as const satisfies Partial<CaseListUrl>;

/** Whether anything narrows the list. */
export const caseListNarrowed = (state: CaseListUrl) => Object.keys(NO_CASE_FILTERS).some((key) => !!state[key as keyof typeof NO_CASE_FILTERS]);

/** The same state as the parameters of GET /api/cases. */
export function caseListRequest(state: CaseListUrl): string {
    const params = new URLSearchParams({ page: String(state.page + 1), limit: String(state.size) });
    if (state.q) params.set("q", state.q);
    if (state.status) params.set("statusId", state.status);
    if (state.priority) params.set("priorityId", state.priority);
    if (state.queue) params.set("queueId", state.queue);
    if (state.type) params.set("typeId", state.type);
    if (state.owner) params.set("ownerId", state.owner);
    if (state.team) params.set("teamId", state.team);
    for (const key of ["state", "from", "to"] as const) if (state[key]) params.set(key, state[key]);
    if (state.sort) { params.set("sort", state.sort.id); params.set("dir", state.sort.desc ? "desc" : "asc"); }
    return `/cases?${params.toString()}`;
}
