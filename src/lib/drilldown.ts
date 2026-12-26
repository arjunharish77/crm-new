import { caseListRequest, parseCaseListUrl } from "@/components/cases/case-list-url";
import { isCallReportKey, type CallReportKey } from "@/lib/call-report-keys";
import { tableExportRequest } from "@/lib/table-export-keys";

// What a link in a report opens. A figure or a row opens its records in a window over the report
// (owner decision, 23 Dec 2026), so this reads the link's address and says which records those are and
// how to ask for the same ones in a file. A link to one record isn't a drill-down and opens as usual.

export type DrillList = "leads" | "opportunities" | "activities" | "tasks" | "cases";
export type Drill =
    | { kind: "report"; key: CallReportKey; search: string; list?: string; show?: string }
    | { kind: "designed"; id: string; search: string }
    | { kind: "list"; list: DrillList; path: string; params: Record<string, string>; exportModule: "LEADS" | "OPPORTUNITIES" | "ACTIVITIES" | "TASKS" | "REPORTS"; exportFilters: Record<string, unknown> };

const FILTERED = { leads: "LEADS", opportunities: "OPPORTUNITIES", activities: "ACTIVITIES" } as const;

/** The request that puts an inbuilt report, with the page's own choices, in a file. */
export function reportExportRequest(reportKey: string, query: string) {
    return { reportKind: "INBUILT", reportKey, reportFilters: Object.fromEntries(new URLSearchParams(query)) };
}

/** The same for a saved report an AI app designed; with `show` in the choices, only the records behind that figure. */
export function designedExportRequest(id: string, query: string) {
    return { reportKind: "CUSTOM", customReportId: id, designed: true, reportFilters: Object.fromEntries(new URLSearchParams(query)) };
}

export function parseDrilldown(href: string): Drill | null {
    let url: URL;
    try {
        url = new URL(href, "http://crm.invalid");
    } catch {
        return null;
    }
    if (url.origin !== "http://crm.invalid") return null;
    const [, dashboard, page, ...rest] = url.pathname.split("/");
    if (dashboard !== "dashboard") return null;
    const params = url.searchParams;
    if (page === "reports" && rest.length === 2 && rest[0] === "standard") {
        const key = decodeURIComponent(rest[1]);
        return isCallReportKey(key) && params.size ? { kind: "report", key, search: params.toString(), list: params.get("list") ?? undefined, show: params.get("show") ?? undefined } : null;
    }
    if (page === "reports" && rest.length === 2 && rest[0] === "custom") return params.get("show") ? { kind: "designed", id: decodeURIComponent(rest[1]), search: params.toString() } : null;
    if (rest.length) return null;
    if (page === "leads" || page === "opportunities" || page === "activities") {
        const filters = params.get("filters");
        // Anything else in the address (a search, a type) is the page's own; only a plain filter link opens here.
        if (!filters || params.size !== 1) return null;
        return { kind: "list", list: page, path: `/${page}`, params: { filters }, exportModule: FILTERED[page], exportFilters: { urlFilters: filters } };
    }
    if (page === "tasks") {
        const view = params.get("view");
        if ((view !== "open" && view !== "overdue") || params.has("taskId")) return null;
        const owner = params.get("owner");
        const person: Record<string, string> = owner && owner !== "all" ? { ownerId: owner } : {};
        return {
            kind: "list", list: "tasks", path: "/tasks", params: { ...(view === "open" ? { open: "1" } : { due: "overdue" }), ...person },
            exportModule: "TASKS", exportFilters: { ...(view === "open" ? { open: true } : { due: "overdue" }), ...person },
        };
    }
    if (page === "cases") {
        const request = new URLSearchParams(caseListRequest(parseCaseListUrl(url.search)).split("?")[1]);
        request.delete("page");
        request.delete("limit");
        return { kind: "list", list: "cases", path: "/cases", params: Object.fromEntries(request), exportModule: "REPORTS", exportFilters: tableExportRequest("CASES", request) };
    }
    return null;
}

/** "Open the records for Google" reads as "Records for Google" on the window. */
export function drilldownTitle(label: string | undefined, fallback: string): string {
    const text = (label ?? "").replace(/^open (the |these )?/i, "").trim() || fallback;
    return text.charAt(0).toUpperCase() + text.slice(1);
}
