import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readDashboardStartingFilter } from "@/lib/dashboard-filter-default";
import { moduleRequirementForRequest } from "@/lib/module-access";
import { REPORT_KEY } from "@/lib/report-favourites";
import { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";

// The three report extras (owner decision, 23 Dec 2026): starred reports on every device, a filter
// dashboards start with, and a metric's own list of versions.

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiFetch }));

describe("the filter dashboards start with", () => {
    it("keeps dates, and everyone or a person's own records", () => {
        expect(readDashboardStartingFilter({ range: "LAST_30_DAYS", from: "2026-01-01", to: "", owner: "", team: "" })).toEqual({ range: "LAST_30_DAYS", from: "", to: "", owner: "" });
        expect(readDashboardStartingFilter({ range: "THIS_MONTH", owner: "me" })).toEqual({ range: "THIS_MONTH", from: "", to: "", owner: "me" });
        expect(readDashboardStartingFilter({ range: "CUSTOM", from: "2026-12-01" })).toEqual({ range: "CUSTOM", from: "2026-12-01", to: "", owner: "" });
    });
    it("refuses one person, one team, and dates that aren't real or are the wrong way round", () => {
        for (const bad of [null, [], "LAST_30_DAYS", {}, { range: "SOMETIME" }, { range: "TODAY", owner: "user-1" }, { range: "TODAY", team: "team-1" }, { range: "CUSTOM" },
            { range: "CUSTOM", from: "2026-02-30" }, { range: "CUSTOM", from: "2026-13-01" }, { range: "CUSTOM", from: 5 }, { range: "CUSTOM", from: "2026-12-31", to: "2026-12-01" }]) {
            expect(readDashboardStartingFilter(bad), JSON.stringify(bad)).toBeNull();
        }
    });
});

describe("who may use them", () => {
    it("lets a view-only role star reports, but not change anything else in Reports", () => {
        expect(moduleRequirementForRequest("POST", "/api/reports/favourites")).toMatchObject({ module: { key: "reports" }, need: "read" });
        expect(moduleRequirementForRequest("POST", "/api/reports/custom")).toMatchObject({ need: "write" });
    });
    it("keeps the starting filter inside the dashboard module", () => {
        expect(moduleRequirementForRequest("GET", "/api/dashboard-filters")).toMatchObject({ module: { key: "dashboard" }, need: "read" });
        expect(moduleRequirementForRequest("PUT", "/api/dashboard-filters")).toMatchObject({ module: { key: "dashboard" }, need: "write" });
    });
    it("accepts every standard report's key", () => {
        for (const option of INBUILT_REPORT_OPTIONS) expect(option.value).toMatch(REPORT_KEY);
        expect("custom:00000000-0000-4000-8000-000000000001").toMatch(REPORT_KEY);
        expect("custom:<b>").not.toMatch(REPORT_KEY);
    });
});

describe("stars this browser kept before", () => {
    const store = new Map<string, string>();
    const kept = () => JSON.parse(store.get("crm.favoriteRecords@signed-out") ?? "[]").map((record: { type: string }) => record.type);
    beforeEach(() => {
        apiFetch.mockReset();
        store.clear();
        store.set("crm.favoriteRecords@signed-out", JSON.stringify([{ type: "report", id: "r-1", label: "Mine" }, { type: "lead", id: "l-1", label: "Asha" }]));
        vi.stubGlobal("window", { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) } });
    });

    it("move to the server once, and other favourites stay", async () => {
        const { loadReportFavourites } = await import("@/hooks/use-report-favourites");
        apiFetch.mockResolvedValue({ standard: [], saved: [{ id: "r-1", name: "Mine" }] });
        await loadReportFavourites();
        expect(apiFetch.mock.calls).toEqual([["/reports/favourites", { method: "POST", body: JSON.stringify({ add: ["custom:r-1"] }) }]]);
        expect(kept()).toEqual(["lead"]);
        await loadReportFavourites();
        expect(apiFetch.mock.calls[1]).toEqual(["/reports/favourites"]);
    });
    it("stay in the browser when the server can't be reached", async () => {
        const { loadReportFavourites } = await import("@/hooks/use-report-favourites");
        apiFetch.mockRejectedValue(new Error("offline"));
        await expect(loadReportFavourites()).rejects.toThrow("offline");
        expect(kept()).toEqual(["report", "lead"]);
    });
});

it("migration 0210 adds one tenant table, and one empty column to the report schedules", () => {
    const sql = readFileSync("migrations/0210_metric_versions.sql", "utf8").replace(/^--.*$/gm, "");
    expect(sql.match(/create table[^(]*/g)).toEqual(['create table if not exists public."MetricVersion" ']);
    expect([...new Set([...sql.matchAll(/alter table public\."(\w+)"/g)].map((match) => match[1]))].sort()).toEqual(["MetricVersion", "ReportSchedule"]);
    expect(sql.match(/alter table public\."ReportSchedule"[^;]*/g)).toEqual(['alter table public."ReportSchedule" add column if not exists "fileApproval" jsonb']);
    expect(sql).toContain("enable row level security");
    expect(sql).toContain("tenant_scope");
});
