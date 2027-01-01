import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const auth = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: auth.user }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
vi.mock("@/components/common/dialogs-provider", () => ({ useConfirm: () => async () => true }));

import { builtInImportFields, customImportFields, type ParsedCsvFile } from "@/components/imports/import-mapping";
import { ImportStepper } from "@/components/imports/import-stepper";
import { UploadStep } from "@/components/imports/step-upload";
import { fieldChoice, MapStep } from "@/components/imports/step-map";
import { DuplicatesStep } from "@/components/imports/step-duplicates";
import { PreviewStep } from "@/components/imports/step-preview";
import { ImportStep } from "@/components/imports/step-import";
import { ImportButton } from "@/components/imports/import-button";
import { ImportWizard } from "@/components/imports/import-wizard";
import { canApproveImport, canImport } from "@/components/imports/can-import";
import type { ImportJob } from "@/app/dashboard/settings/integrations/integrations-shared";

// Piece 4 (import wizard): the steps render what each needs to show, with labels for every control.
// React's text separators (<!-- -->) are removed so assertions read as the visible text.
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element).replace(/<!-- -->/g, "");
const noop = () => undefined;
const file: ParsedCsvFile = {
    fileName: "my leads.csv",
    headers: ["Full Name", "Phone Number", "City", "Notes"],
    rows: [{ "Full Name": "Asha", "Phone Number": "+91 98765 43210", City: "Pune", Notes: "" }, { "Full Name": "Ravi", "Phone Number": "", City: "Delhi", Notes: "" }],
    lines: [2, 3],
};
const fields = [...builtInImportFields("LEAD"), ...customImportFields([{ key: "city", label: "City", type: "TEXT" }])];

describe("who can import", () => {
    it("matches the API's admin check and the Settings guard", () => {
        expect(canImport(null)).toBe(false);
        expect(canImport({ isPlatformAdmin: true })).toBe(true);
        expect(canImport({ isTenantAdmin: true, role: { name: "Admin", permissions: {} } })).toBe(true);
        expect(canImport({ isTenantAdmin: false, role: { name: "Sales admin" } })).toBe(false);
        expect(canImport({ isTenantAdmin: true, role: { name: "Partner", permissions: { isPartnerRole: true } } })).toBe(false);
        expect(canApproveImport({ isTenantAdmin: true })).toBe(true);
        expect(canApproveImport({ isTenantAdmin: false, role: { permissions: { modules: { integrations: "full" } } } })).toBe(false);
    });
    it("the list pages' Import button shows only for them and opens the wizard for the module", () => {
        auth.user = { isTenantAdmin: false };
        expect(render(createElement(ImportButton, { module: "LEAD" }))).toBe("");
        auth.user = { isTenantAdmin: true };
        const html = render(createElement(ImportButton, { module: "OPPORTUNITY" }));
        expect(html).toContain('href="/dashboard/imports/new?module=OPPORTUNITY"');
        expect(html).toContain("Import");
    });
});

describe("stepper", () => {
    it("numbers the five steps, marks the current one and makes available steps buttons", () => {
        const html = render(createElement(ImportStepper, { current: "map", isAvailable: (step) => step === "upload" || step === "duplicates", isDone: (step) => step === "upload", onGoTo: noop }));
        expect(html).toContain('aria-label="Import steps"');
        for (const label of ["Upload CSV", "Map columns", "Duplicates", "Preview", "Import"]) expect(html).toContain(label);
        expect(html).toContain('aria-current="step"');
        expect(html).toMatch(/data-step="upload" data-state="done"/);
        expect(html).toMatch(/data-step="preview" data-state="todo" class="min-w-0"><span/); // not available: plain text
        expect((html.match(/<button/g) ?? []).length).toBe(2);
    });
});

describe("upload step", () => {
    it("offers a labelled file picker and the sample, and shows the chosen file's size", () => {
        const empty = render(createElement(UploadStep, { module: "LEAD", file: null, error: null, reading: false, onFile: noop, onClear: noop, onDownloadSample: noop }));
        expect(empty).toContain('type="file"');
        expect(empty).toContain('accept=".csv,text/csv"');
        expect(empty).toContain("CSV file to import");
        expect(empty).toContain("Download a sample lead CSV");
        const chosen = render(createElement(UploadStep, { module: "LEAD", file, error: null, reading: false, onFile: noop, onClear: noop, onDownloadSample: noop }));
        expect(chosen).toContain("my leads.csv");
        expect(chosen).toContain("2 rows · 4 columns");
        expect(chosen).toContain('aria-label="Remove my leads.csv"');
    });
    it("shows a file problem as an alert", () => {
        const html = render(createElement(UploadStep, { module: "OPPORTUNITY", file: null, error: "This file is empty.", reading: false, onFile: noop, onClear: noop, onDownloadSample: noop }));
        expect(html).toContain('role="alert"');
        expect(html).toContain("This file is empty.");
        expect(html).toContain("Download a sample opportunity CSV");
    });
});

describe("map step", () => {
    const mappings = { "Full Name": "name", "Phone Number": "phone", City: "customFields.city", Notes: "" };
    const props = { module: "LEAD" as const, file, fields, mappings, onChange: noop, savedMappings: [{ id: "t1", name: "Fair list", module: "LEAD" }], selectedSavedId: "", onLoadSaved: noop, onSave: noop, saving: false };
    it("lists each column with samples, a labelled field picker, the field type and required status", () => {
        const html = render(createElement(MapStep, props));
        expect(html).toContain("3 of 4 columns will be imported.");
        expect(html).toMatch(/<label for="[^"]+-column-0"[^>]*>Full Name<\/label>/);
        expect(html).toContain("e.g. +91 98765 43210");
        expect(html).toContain("e.g. Asha, Ravi");
        expect(html).toContain('data-required="name" data-mapped="yes"');
        // Each column's picker is the shared pick list, named by the column's label; the unmapped column reads "Don’t import".
        expect(html).toMatch(/<button type="button" role="combobox"[^>]* id="[^"]+-column-3"[^>]*>.*?Don’t import/);
        expect(html).toMatch(/id="[^"]+-column-0"[^>]*>.*?Lead name \(required\)/);
        expect(html).not.toContain("<optgroup");
        expect(html).toContain('data-field-type="true">Phone</span>');
        expect(html).toContain("Custom</span>");
        // The field another column uses is disabled in this column's list (the list itself is built when opened).
        const name = fields.find((field) => field.key === "name")!;
        expect(fieldChoice(name, "Full Name", "City")).toEqual({ label: "Lead name (required) (used by “Full Name”)", disabled: true });
        expect(fieldChoice(name, "Full Name", "Full Name")).toEqual({ label: "Lead name (required)", disabled: false });
        expect(fieldChoice(name, undefined, "City").disabled).toBe(false);
        expect(html).toContain("Load a saved mapping");
        expect(html).toContain("Choose a saved mapping");
        const source = readFileSync("src/components/imports/step-map.tsx", "utf8");
        expect(source).toContain("<SelectLabel>Custom fields</SelectLabel>");
        expect(source).toContain("savedMappings.map((saved) => <SelectItem key={saved.id} value={saved.id}>{saved.name}</SelectItem>)");
        expect(html).toContain("Save this mapping for next time");
    });
    it("flags a required field that isn't mapped", () => {
        const html = render(createElement(MapStep, { ...props, mappings: { ...mappings, "Full Name": "" } }));
        expect(html).toContain('data-required="name" data-mapped="no"');
        expect(html).toContain("Lead name: not mapped");
    });
});

describe("duplicates step", () => {
    it("explains every mode and the match fields, and lists the workspace's rules", () => {
        const html = render(createElement(DuplicatesStep, {
            module: "LEAD", mode: "SKIP", onChange: noop, matchFieldsMapped: true,
            rules: [
                { id: "r1", entity: "Lead", name: "Same phone", fields: ["phone"], action: "BLOCK", enabled: true },
                { id: "r2", entity: "Opportunity", name: "Opp rule", fields: ["title"], action: "WARN", enabled: true },
                { id: "r3", entity: "Lead", name: "Off rule", fields: ["email"], action: "WARN", enabled: false },
            ],
        }));
        expect(html).toContain("Skip duplicates (recommended)");
        expect(html).toContain("Update the existing record");
        expect(html).toContain("waits for an admin&#x27;s approval");
        expect(html).toContain("Always add as new");
        expect(html).toContain("its Email is the same. Capitals and spaces around the email are ignored.");
        expect(html).toContain("Same phone");
        expect(html).not.toContain("Opp rule");
        expect(html).not.toContain("Off rule");
        expect(html).toContain("listed as failed in the row report");
        expect(html).not.toContain("data-match-unmapped");
    });
    it("warns when the match fields aren't mapped", () => {
        const html = render(createElement(DuplicatesStep, { module: "OPPORTUNITY", mode: "CREATE", onChange: noop, matchFieldsMapped: false, rules: null }));
        expect(html).toContain("data-match-unmapped");
        expect(html).toContain("Lead ID and Opportunity Title");
    });
});

describe("preview step", () => {
    it("shows the counts, row errors and warnings, approval need and the way back", () => {
        const html = render(createElement(PreviewStep, {
            module: "LEAD", loading: false, error: null, onRetry: noop, onEditMapping: noop,
            preview: { total: 12, wouldCreate: 5, wouldUpdate: 4, wouldSkip: 1, wouldFail: 2, isDestructive: true, sampleErrors: [{ row: 3, message: "Name is required" }], sampleWarnings: [{ row: 4, message: "Do not Call was skipped" }], flagCellsSkipped: 1 },
        }));
        expect(html).toMatch(/data-stat="To create".*>5</);
        expect(html).toMatch(/data-stat="With errors".*>2</);
        expect(html).toContain("data-needs-approval");
        expect(html).toContain("Row 3:");
        expect(html).toContain("Name is required");
        expect(html).toContain("(first 1 of 2)");
        expect(html).toContain("Do not Call was skipped");
        expect(html).toContain("Go back and change the mapping");
    });
    it("groups the rows that won't be imported by reason, with example rows (field rules, 25 Dec 2026)", () => {
        const html = render(createElement(PreviewStep, {
            module: "LEAD", loading: false, error: null, onRetry: noop, onEditMapping: noop,
            preview: {
                total: 40, wouldCreate: 30, wouldUpdate: 5, wouldSkip: 0, wouldFail: 5, isDestructive: true,
                sampleErrors: [{ row: 3, message: "Roll number must be at least 4 characters." }],
                failReasons: [
                    { reason: "University would change, but the lead's Course doesn't belong to the new University", count: 4, examples: [{ row: 7, message: "Course is “BCA”, which isn't a choice when University is “Jain”." }, { row: 9, message: "x" }, { row: 12, message: "y" }] },
                    { reason: "Roll number must be at least 4 characters.", count: 1, examples: [{ row: 3, message: "Roll number must be at least 4 characters." }] },
                ],
            },
        }));
        expect(html).toContain("data-preview-reasons");
        expect(html).not.toContain("data-preview-errors");
        expect(html).toMatch(/Why 5 rows won’t be imported/);
        expect(html).toMatch(/>4<\/span> rows: University would change, but the lead&#x27;s Course doesn&#x27;t belong to the new University/);
        expect(html).toContain("For example row 7, row 9, row 12. Row 7: Course is “BCA”");
        expect(html).toMatch(/>1<\/span> row: Roll number must be at least 4 characters\./);
        // One row, and its message is the reason: only the row number is added.
        expect(html).toMatch(/<span class="block text-xs text-muted-foreground">row 3<\/span>/);
    });
    it("shows how each date column will be read, and marks what will be refused (audit Jan 2027, INT-17)", () => {
        const preview = { total: 6, wouldCreate: 4, wouldUpdate: 0, wouldSkip: 0, wouldFail: 2, isDestructive: false, sampleErrors: [] };
        const html = render(createElement(PreviewStep, {
            module: "LEAD", loading: false, error: null, onRetry: noop, onEditMapping: noop, preview,
            dates: [
                { header: "DOB", label: "Date of birth", samples: [{ typed: "05/01/2004", read: "5 Jan 2004" }, { typed: "25/01/2004", read: "25 Jan 2004" }, { typed: "13/25/2004", read: null }], refused: 2 },
                { header: "Visit", label: "Campus visit", samples: [{ typed: "2027-01-05 10:00", read: "5 Jan 2027, 10:00" }], refused: 0 },
            ],
        }));
        expect(html).toContain("data-preview-dates");
        expect(html).toContain("How dates will be read");
        expect(html).toContain("Date of birth");
        expect(html).toContain("column “DOB”");
        expect(html).toContain("05/01/2004 → 5 Jan 2004");
        expect(html).toContain("25/01/2004 → 25 Jan 2004");
        expect(html).toContain("13/25/2004 → can’t be read");
        expect(html).toContain("2 values in this column can’t be read as a date. Write dates as 2027-01-05 or 05/01/2027.");
        expect(html).toContain("2027-01-05 10:00 → 5 Jan 2027, 10:00");
        // Nothing about dates for a file without a date column, and nothing before the dry run is back.
        expect(render(createElement(PreviewStep, { module: "LEAD", loading: false, error: null, onRetry: noop, onEditMapping: noop, preview, dates: [] }))).not.toContain("data-preview-dates");
        expect(render(createElement(PreviewStep, { module: "LEAD", loading: false, error: null, onRetry: noop, onEditMapping: noop, preview }))).not.toContain("data-preview-dates");
        expect(render(createElement(PreviewStep, { module: "LEAD", loading: true, error: null, onRetry: noop, onEditMapping: noop, preview: null, dates: [{ header: "DOB", label: "Date of birth", samples: [], refused: 0 }] }))).not.toContain("data-preview-dates");
    });
    it("shows loading and errors with a retry", () => {
        expect(render(createElement(PreviewStep, { module: "LEAD", preview: null, loading: true, error: null, onRetry: noop, onEditMapping: noop }))).toContain('role="status"');
        const failed = render(createElement(PreviewStep, { module: "LEAD", preview: null, loading: false, error: "Request timed out.", onRetry: noop, onEditMapping: noop }));
        expect(failed).toContain("Request timed out.");
        expect(failed).toContain("Try again");
    });
});

describe("import step", () => {
    const job = (status: string, stats: Partial<ImportJob["stats"]> = {}): ImportJob => ({ id: "job-1", module: "LEAD", status, createdAt: "2026-12-16T10:00:00Z", stats: { total: 10, processed: 4, created: 3, updated: 0, skipped: 1, failed: 0, ...stats } });
    const props = { module: "LEAD" as const, canApprove: true, busy: false, downloading: false, onApprove: noop, onReject: noop, onCancel: noop, onDownloadReport: noop, onStartOver: noop, onUndone: noop };
    it("running: progress, counts and cancel; no report yet", () => {
        const html = render(createElement(ImportStep, { ...props, job: job("PROCESSING") }));
        expect(html).toContain('data-job-status="PROCESSING"');
        expect(html).toContain('aria-valuenow="40"');
        expect(html).toContain("Cancel import");
        expect(html).not.toContain("Download row report");
        expect(html).toContain('href="/dashboard/settings/integrations?section=imports"');
        expect(html).toContain('href="/dashboard/leads"');
    });
    it("waiting for approval: approve and reject for someone who may approve", () => {
        const html = render(createElement(ImportStep, { ...props, job: job("PENDING_APPROVAL", { processed: 0 }) }));
        expect(html).toContain("Waiting for approval");
        expect(html).toContain("Approve and run");
        expect(html).toContain("Reject");
        const viewer = render(createElement(ImportStep, { ...props, canApprove: false, job: job("PENDING_APPROVAL") }));
        expect(viewer).not.toContain("Approve and run");
        expect(viewer).toContain("can approve it in Import history");
    });
    it("finished: the row report and a fresh start", () => {
        const html = render(createElement(ImportStep, { ...props, job: job("COMPLETED_WITH_ERRORS", { processed: 10, failed: 2 }) }));
        expect(html).toContain("Download row report");
        expect(html).toContain("Import another file");
        expect(html).toContain('aria-valuenow="100"');
    });
});

describe("wizard", () => {
    it("opens on the upload step with the stepper, and Continue waits for the fields to load", () => {
        auth.user = { isTenantAdmin: true };
        const html = render(createElement(ImportWizard, { module: "LEAD" }));
        expect(html).toContain('data-wizard-step="upload"');
        expect(html).toContain('aria-label="Import steps"');
        expect(html).toContain("Upload a CSV file");
        expect(html).toContain("Loading the fields you can import into…");
        expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-describedby="import-wizard-blocker"[^>]*>Continue/);
        expect(html).not.toContain(">Back<");
    });
});
