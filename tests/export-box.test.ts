import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
const access = vi.hoisted(() => ({ leadsExport: true }));
vi.mock("@/hooks/use-record-access", () => ({ useRecordAccess: () => ({ can: () => access.leadsExport }) }));

import { exportFileTypes, exportScopeFor, exportSummary, FILE_TYPE_LABELS } from "@/components/exports/export-summary";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { designedExportRequest, reportExportRequest } from "@/lib/drilldown";
import { tableExportRequest } from "@/lib/table-export-keys";

// UI review K8 (23 Dec 2026): Export works one way everywhere. The button always opens the same box;
// nothing starts on the first press, and the file type is chosen inside the box.
const source = readFileSync("src/components/exports/queue-export-button.tsx", "utf8");

describe("the export box", () => {
    it("every Export button opens the box: one start button, and no file-type list beside the button", () => {
        // The only call that starts an export is the box's own button.
        expect(source.match(/onClick=\{\(\) => queueExport\(/g)).toHaveLength(1);
        expect(source).toContain("onClick={() => queueExport(chosenScope)}");
        expect(source).toContain("Start export");
        expect(source).not.toContain("hasScopedChoices");
        // One trigger and one file-type list, and that list is inside the box.
        expect(source.match(/<PopoverTrigger asChild>/g)).toHaveLength(1);
        expect(source.match(/File type/g)).toHaveLength(1);
        expect(source.indexOf("File type")).toBeGreaterThan(source.indexOf("<PopoverContent"));
        expect(source).toContain("exportType: supportsAlternateFormat ? exportFormat : undefined");
    });

    it("a report an AI app designed offers every file type and says its filters go along", () => {
        const designed = designedExportRequest("r1", "range=THIS_MONTH");
        expect(exportFileTypes("REPORTS", designed)).toEqual(["CSV", "XLSX", "PDF"]);
        expect(exportSummary({ moduleName: "REPORTS", filters: designed })).toBe("This report, with the filters set now, will go into one file.");
        expect(exportSummary({ moduleName: "REPORTS", filters: designedExportRequest("r1", "range=THIS_MONTH&show=f0"), totalItems: 12 })).toBe("All records in this report that match the current filters will go into one file (12 rows).");
        // One from the report builder keeps its own filters and is a CSV.
        expect(exportFileTypes("REPORTS", { reportKind: "CUSTOM", customReportId: "r1" })).toEqual(["CSV"]);
    });

    it("a list with nothing to choose shows only the button until it is pressed", () => {
        for (const props of [
            { moduleName: "FORMS" as const, filters: { search: null } },
            { moduleName: "USERS" as const, selectedIds: [], totalItems: 12 },
            { moduleName: "REPORTS" as const, filters: tableExportRequest("APPLICATIONS", { search: "" }) },
        ]) {
            const html = renderToStaticMarkup(createElement(QueueExportButton, props));
            expect(html).toMatch(/^<button[^>]*aria-haspopup="dialog"[^>]*>/);
            expect(html).toContain("Export");
            expect(html).not.toContain("combobox");
            expect((html.match(/<button/g) ?? []).length).toBe(1);
        }
    });

    it("keeps the rule that files with lead contacts need the leads export right", () => {
        access.leadsExport = false;
        expect(renderToStaticMarkup(createElement(QueueExportButton, { moduleName: "REPORTS", filters: tableExportRequest("CASES") }))).toBe("");
        expect(renderToStaticMarkup(createElement(QueueExportButton, { moduleName: "REPORTS", filters: tableExportRequest("APPLICATIONS") }))).toContain("Export");
        access.leadsExport = true;
    });

    it("offers the file types the server writes", () => {
        expect(exportFileTypes("LEADS", {})).toEqual(["CSV"]);
        expect(exportFileTypes("USERS")).toEqual(["CSV"]);
        expect(exportFileTypes("REPORTS", tableExportRequest("CASES"))).toEqual(["CSV", "XLSX"]);
        expect(exportFileTypes("REPORTS", reportExportRequest("lead_source", "from=2026-12-01"))).toEqual(["CSV", "XLSX", "PDF"]);
        expect(exportFileTypes("REPORTS", { reportKind: "CUSTOM", customReportId: "r1" })).toEqual(["CSV"]);
        expect(FILE_TYPE_LABELS).toEqual({ CSV: "CSV", XLSX: "Excel", PDF: "PDF" });
    });

    it("says in one line what goes into the file", () => {
        expect(exportSummary({ moduleName: "USERS", totalItems: 12 })).toBe("All users will go into one CSV file (12 rows).");
        expect(exportSummary({ moduleName: "USERS", totalItems: 1 })).toBe("All users will go into one CSV file (1 row).");
        expect(exportSummary({ moduleName: "PARTNERS" })).toBe("All partners will go into one CSV file.");
        expect(exportSummary({ moduleName: "FORMS", filters: { search: null } })).toBe("All forms will go into one CSV file.");
        expect(exportSummary({ moduleName: "FORMS", filters: { search: "open day" } })).toBe("All forms that match the current filters will go into one CSV file.");
        expect(exportSummary({ moduleName: "FORMS", filters: { exportScope: "SUBMISSIONS", formId: "f1" } })).toBe("All submissions to this form will go into one CSV file.");
        expect(exportSummary({ moduleName: "PAYOUTS", filters: { exportScope: "CYCLE_FINANCE", payoutCycleId: "c1" } })).toBe("All payouts in this cycle will go into one CSV file.");
        expect(exportSummary({ moduleName: "REPORTS", filters: tableExportRequest("APPLICATIONS", { search: "" }) })).toBe("All applications will go into one file.");
        expect(exportSummary({ moduleName: "REPORTS", filters: tableExportRequest("CASES", { status: "OPEN" }), totalItems: 87 })).toBe("All cases that match the current filters will go into one file (87 rows).");
        expect(exportSummary({ moduleName: "REPORTS", filters: reportExportRequest("lead_source", "from=2026-12-01") })).toBe("This report, with the filters set now, will go into one file.");
        expect(exportSummary({ moduleName: "REPORTS", filters: reportExportRequest("call_log", "records=1"), totalItems: 40 })).toBe("All records in this report that match the current filters will go into one file (40 rows).");
        expect(exportSummary({ moduleName: "REPORTS", filters: { reportKind: "CUSTOM", customReportId: "r1" } })).toBe("This report will go into one CSV file.");
        expect(exportSummary({ moduleName: "REPORTS" })).toBe("All saved reports will go into one CSV file.");
        expect(exportSummary({ moduleName: "LEADS", filters: { urlFilters: "[]", q: null }, totalItems: 0 })).toBe("All leads will go into one CSV file (0 rows).");
    });

    it("the lists that used to start at once, or had a file-type list beside the button, need no change of their own", () => {
        expect(readFileSync("src/app/dashboard/forms/page.tsx", "utf8")).toContain('<QueueExportButton moduleName="FORMS"');
        expect(readFileSync("src/app/dashboard/settings/access/users/page.tsx", "utf8")).toContain('<QueueExportButton moduleName="USERS"');
        expect(readFileSync("src/app/dashboard/applications/page.tsx", "utf8")).toContain('<QueueExportButton moduleName="REPORTS" filters={tableExportRequest("APPLICATIONS"');
        expect(readFileSync("src/app/dashboard/cases/page.tsx", "utf8")).toContain('<QueueExportButton moduleName="REPORTS" filters={tableExportRequest("CASES"');
    });
});

// Review 24 Dec 2026: with two rows ticked on Leads, the box opened on "All matching this view (342)",
// because the choice was set once when the page loaded. It now follows the ticks.
describe("which rows the export box stands on", () => {
    it("is the ticked rows when rows are ticked", () => {
        expect(exportScopeFor(null, 2, 25)).toBe("SELECTED");
    });

    it("is everything that matches when nothing is ticked", () => {
        expect(exportScopeFor(null, 0, 25)).toBe("FULL_VIEW");
        expect(exportScopeFor(null, 0, 0)).toBe("FULL_VIEW");
    });

    it("keeps the person's own choice while it applies", () => {
        expect(exportScopeFor({ scope: "CURRENT_PAGE", withSelection: false }, 0, 25)).toBe("CURRENT_PAGE");
        expect(exportScopeFor({ scope: "FULL_VIEW", withSelection: true }, 3, 25)).toBe("FULL_VIEW");
    });

    it("moves to the ticked rows when ticks appear after a choice, and back when they go", () => {
        expect(exportScopeFor({ scope: "CURRENT_PAGE", withSelection: false }, 2, 25)).toBe("SELECTED");
        expect(exportScopeFor({ scope: "FULL_VIEW", withSelection: false }, 2, 25)).toBe("SELECTED");
        expect(exportScopeFor({ scope: "SELECTED", withSelection: true }, 0, 25)).toBe("FULL_VIEW");
        expect(exportScopeFor({ scope: "CURRENT_PAGE", withSelection: true }, 0, 25)).toBe("FULL_VIEW");
    });

    it("forgets a choice whose rows are gone", () => {
        expect(exportScopeFor({ scope: "CURRENT_PAGE", withSelection: false }, 0, 0)).toBe("FULL_VIEW");
    });

    it("is what the box uses, with no choice fixed at page load", () => {
        const source = readFileSync("src/components/exports/queue-export-button.tsx", "utf8");
        expect(source).toContain("exportScopeFor(pickedScope, selected.length, currentPage.length)");
        expect(source).not.toContain("React.useState<ExportScope>(defaultScope)");
    });
});
