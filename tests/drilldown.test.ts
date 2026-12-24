import { describe, expect, it } from "vitest";
import { reportTableCsv } from "@/components/reports/report-table";
import { parseDrilldown, drilldownTitle, reportExportRequest } from "@/lib/drilldown";
import { exportLabel } from "@/lib/export-labels";
import { tableExportRequest } from "@/lib/table-export-keys";
import { mayExportRecords } from "@/lib/template-actions";

const filters = JSON.stringify([{ logic: "AND", conditions: [{ field: "source", operator: "equals", value: "Google & Co" }] }]);

describe("what a report's link opens", () => {
    it("a filtered list opens the same records, and its file asks for the same filter", () => {
        for (const [page, moduleName] of [["leads", "LEADS"], ["opportunities", "OPPORTUNITIES"], ["activities", "ACTIVITIES"]]) {
            expect(parseDrilldown(`/dashboard/${page}?filters=${encodeURIComponent(filters)}`)).toEqual({ kind: "list", list: page, path: `/${page}`, params: { filters }, exportModule: moduleName, exportFilters: { urlFilters: filters } });
        }
    });
    it("tasks and cases use their own addresses", () => {
        expect(parseDrilldown("/dashboard/tasks?owner=u1&view=overdue")).toMatchObject({ params: { due: "overdue", ownerId: "u1" }, exportFilters: { due: "overdue", ownerId: "u1" } });
        expect(parseDrilldown("/dashboard/tasks?owner=all&view=open")).toMatchObject({ params: { open: "1" }, exportFilters: { open: true } });
        expect(parseDrilldown("/dashboard/cases?from=2026-12-01&to=2026-12-23&status=s1&state=open")).toMatchObject({
            params: { from: "2026-12-01", to: "2026-12-23", statusId: "s1", state: "open" }, exportModule: "REPORTS",
            exportFilters: { reportKind: "TABLE", table: "CASES", params: { from: "2026-12-01", to: "2026-12-23", statusId: "s1", state: "open" } },
        });
    });
    it("a call report opens narrowed, or straight at the records a figure counts", () => {
        expect(parseDrilldown("/dashboard/reports/standard/call_log?range=CUSTOM&from=2026-12-01&to=2026-12-02&owner=u1")).toMatchObject({ kind: "report", key: "call_log", list: undefined });
        expect(parseDrilldown("/dashboard/reports/standard/call_log?range=ALL_TIME&list=calls&show=connected")).toMatchObject({ list: "calls", show: "connected" });
    });
    it("one record, another page or another site is an ordinary link", () => {
        for (const href of ["/dashboard/leads/abc", "/dashboard/tasks?taskId=t1", "/dashboard/leads", "/dashboard/reports/standard/forecast?from=2026-12-01", "/dashboard/settings", "https://example.com/dashboard/cases", "not a link"]) expect(parseDrilldown(href), href).toBeNull();
    });
    it("names the window after what was opened", () => {
        expect(drilldownTitle("Open the records for Google", "Records")).toBe("Records for Google");
        expect(drilldownTitle("Open Asha's open tasks", "Records")).toBe("Asha's open tasks");
        expect(drilldownTitle(undefined, "Records")).toBe("Records");
    });
});

describe("files", () => {
    it("names lists that travel as report exports", () => {
        expect(exportLabel("LEADS")).toBe("Leads");
        expect(exportLabel("REPORTS", tableExportRequest("CASES"))).toBe("Cases");
        expect(exportLabel("REPORTS", reportExportRequest("call_log", "list=calls&records=1"))).toBe("Report records");
        expect(exportLabel("REPORTS", reportExportRequest("call_log", ""))).toBe("Reports");
    });
    it("leaves the page number and empty choices out of the request", () => {
        expect(tableExportRequest("CASES", new URLSearchParams("page=3&limit=25&q=&state=open")).params).toEqual({ state: "open" });
    });
    it("a report's table keeps figures as numbers and has every row and its total", () => {
        const rows = Array.from({ length: 40 }, (_, index) => ({ id: String(index), cells: { name: `P${index}`, calls: index } }));
        const file = reportTableCsv({ key: "t", title: "T", columns: [{ key: "name", label: "Person", type: "text" }, { key: "calls", label: "Calls", type: "count" }], rows, totals: { calls: 780 } });
        expect(file).toHaveLength(42);
        expect(file[0]).toEqual(["Person", "Calls"]);
        expect(file[40]).toEqual(["P39", 39]);
        expect(file[41]).toEqual(["Total", 780]);
    });
});

describe("the template's Export action for files that mix records", () => {
    const user = (actions: object) => ({ permissionTemplates: [{ permissions: { actions } }] });
    it("needs Export for every kind of record in the file", () => {
        expect(mayExportRecords(user({}), ["lead", "opportunity"])).toBe(true);
        expect(mayExportRecords(user({ lead: { view: true, export: false } }), ["activity", "lead"])).toBe(false);
        expect(mayExportRecords(user({ lead: { view: true, export: false } }), ["opportunity", "stage"])).toBe(true);
        expect(mayExportRecords(user({ "opportunity:mba": { view: true, export: false } }), ["opportunity"])).toBe(false);
    });
    it("never limits an admin", () => {
        expect(mayExportRecords({ isTenantAdmin: true, ...user({ lead: { view: true, export: false } }) }, ["lead"])).toBe(true);
    });
});
