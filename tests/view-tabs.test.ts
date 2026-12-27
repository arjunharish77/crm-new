import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
import { getSmartViewFields, isSmartViewModule, isSmartViewModuleEnabled, SMART_VIEW_MODULE_OPTIONS } from "@/components/views/smart-view-fields";
import { applySmartViewFilters } from "@/components/views/smart-view-filtering";
import { toServerQuery } from "@/components/views/smart-view-server-query";
import { cardPillColumn, filterSummary, viewCellKind } from "@/components/views/view-display";
import { viewRecordHref, viewRecordLabel } from "@/components/views/view-row-actions";
import { defaultViewId, firstTabNoteFor, moveTabTo, tabSpokenParts } from "@/components/views/view-tabs";
import { chosenIds } from "@/lib/server/table-exports";

// Owner, 23 Dec 2026: a view holds several tabs, each its own list of any record type with its count on top.
const page = readFileSync("src/app/dashboard/views/page.tsx", "utf8");
const dialog = readFileSync("src/components/views/save-view-dialog.tsx", "utf8");
const on = { opportunityEnabled: true, advancedReporting: true, payoutsEnabled: true, casesEnabled: true, applicationsEnabled: true };

describe("views: tabs", () => {
  it("always shows the tabs, even one, and lets the owner add another", () => {
    expect(page).toContain("<ViewTabStrip");
    expect(page).not.toContain("tabs.length > 1");
    expect(page).toContain("openBuilder(selectedView, NEW_TAB)");
    expect(dialog).toContain("<ViewTabStrip");
  });

  it("keeps the open view and tab in the address", () => {
    expect(page).toContain('useUrlState<string>("viewId", "")');
    expect(page).toContain('useUrlState<string>("tab", "")');
  });

  it("moves a tab, and leaves the order alone when there is nowhere to go", () => {
    expect(moveTabTo(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveTabTo(["a", "b", "c"], 2, 1)).toEqual(["a", "c", "b"]);
    expect(moveTabTo(["a", "b"], 0, -1)).toEqual(["a", "b"]);
    expect(moveTabTo(["a", "b"], 1, 2)).toEqual(["a", "b"]);
  });

  it("opens the person's own default first, then one set for them, then the first view", () => {
    const rep = { id: "rep-1", role: { permissions: { recordAccess: "OWN" } } };
    const mine = { id: "mine", ownerId: "rep-1", isDefault: true };
    const everyone = { id: "everyone", ownerId: "admin-1", isDefault: true };
    const reps = { id: "reps", ownerId: "admin-1", isDefault: true, defaultPersona: "REP" as const };
    const plain = { id: "plain", ownerId: "rep-1" };
    expect(defaultViewId([plain, everyone, reps, mine], rep)).toBe("mine");
    expect(defaultViewId([plain, everyone, reps], rep)).toBe("reps");
    expect(defaultViewId([plain, everyone, reps], { id: "admin-2", isTenantAdmin: true })).toBe("everyone");
    expect(defaultViewId([plain], rep)).toBe("plain");
    expect(defaultViewId([], rep)).toBeNull();
  });

  it("says which tab campaigns, journeys and reports use, only when there is a choice", () => {
    expect(firstTabNoteFor([{ name: "New", module: "LEADS" }, { name: "Today", module: "TASKS" }])).toBeNull();
    expect(firstTabNoteFor([{ name: "Today", module: "TASKS" }, { name: "Hot", module: "LEADS" }, { name: "New", module: "LEADS" }]))
      .toBe('Campaigns, journeys and reports that use this view take its first Leads tab, "Hot".');
  });
});

describe("views: names of older tabs", () => {
  it("a tab once called Default is called after its records", async () => {
    vi.resetModules();
    const rows = [{ id: "v", name: "Old", module: "LEADS", createdBy: "u", createdAt: "2026-01-01", config: { filters: { conditions: [], logic: "AND" } } },
      { id: "w", name: "New", module: "LEADS", createdBy: "u", createdAt: "2026-01-01", config: { tabs: [{ id: "a", name: "Default", module: "TASKS" }, { id: "b", name: "Hot", module: "LEADS" }] } }];
    vi.doMock("@/lib/db/query", () => ({ query: vi.fn(async (sql: string) => (sql.includes("SAVED_VIEW") ? rows : [])), queryOne: vi.fn(), execute: vi.fn() }));
    const { listSavedViewsForTenant } = await import("@/lib/repositories/views-postgres");
    const views: any[] = await listSavedViewsForTenant({ id: "u", tenantId: "t" }, "ALL");
    expect(Object.fromEntries(views.map((view) => [view.name, view.tabs.map((tab: any) => tab.name)]))).toEqual({ Old: ["Leads"], New: ["Tasks", "Hot"] });
    // One tab in common doesn't make a copy.
    expect(views.every((view) => view.possibleDuplicateOfId === null)).toBe(true);
    vi.doUnmock("@/lib/db/query");
  });
});

describe("views: cases and applications", () => {
  it("are record types of their own, off for people who can't open them", () => {
    expect(SMART_VIEW_MODULE_OPTIONS.map((option) => option.value)).toEqual(expect.arrayContaining(["LEADS", "OPPORTUNITIES", "ACTIVITIES", "TASKS", "CASES", "APPLICATIONS", "PARTNERS", "PAYOUTS", "REPORTS"]));
    for (const recordType of ["CASES", "APPLICATIONS"] as const) {
      expect(isSmartViewModuleEnabled(recordType, on)).toBe(true);
      expect(isSmartViewModuleEnabled(recordType, { ...on, casesEnabled: false, applicationsEnabled: false })).toBe(false);
      expect(toServerQuery(recordType, { logic: "AND", conditions: [] }).ok).toBe(false);
    }
    // Saved filters of the audit log share the store; they aren't views.
    expect(isSmartViewModule("AUDIT_LOGS")).toBe(false);
  });

  it("filter by the workspace's own statuses and say it in words", () => {
    const fields = getSmartViewFields("CASES", { caseOptions: { statuses: [{ id: "s1", name: "Waiting on student" }] } });
    const filters = { logic: "AND" as const, conditions: [{ id: "1", field: "statusId", operator: "equals" as const, value: "s1" }, { id: "2", field: "caseState", operator: "equals" as const, value: "OPEN" }] };
    expect(filterSummary("Cases", filters, fields)).toBe("Cases where Status is Waiting on student and Open or closed is Open");
    expect(applySmartViewFilters([{ id: "a", statusId: "s1", caseState: "OPEN" }, { id: "b", statusId: "s1", caseState: "CLOSED" }, { id: "c", statusId: "s2", caseState: "OPEN" }], filters).map((row) => row.id)).toEqual(["a"]);
  });

  it("offer the time in a stage for opportunities only, and the next task for both", () => {
    const keys = (kind: "LEADS" | "OPPORTUNITIES") => getSmartViewFields(kind, {}).map((field) => field.key);
    expect(keys("OPPORTUNITIES")).toEqual(expect.arrayContaining(["stageSince", "stageOverdue", "nextTaskState"]));
    expect(keys("LEADS")).toContain("nextTaskState");
    expect(keys("LEADS").filter((key) => key.startsWith("stage"))).toEqual([]);
    for (const kind of ["LEADS", "OPPORTUNITIES"] as const) expect(toServerQuery(kind, { logic: "AND", conditions: [{ id: "1", field: "nextTaskState", operator: "equals", value: "NONE" }] }).ok).toBe(true);
  });

  it("find the open applications with a document to review", () => {
    const fields = getSmartViewFields("APPLICATIONS", {});
    const filters = { logic: "AND" as const, conditions: [{ id: "1", field: "stageState", operator: "equals" as const, value: "OPEN" }, { id: "2", field: "documentsToReview", operator: "greater_than" as const, value: 0 }] };
    expect(filterSummary("Applications", filters, fields)).toBe("Applications where Open or closed is Open and Documents to review is more than 0");
    expect(applySmartViewFilters([{ id: "a", stageState: "OPEN", documentsToReview: 2 }, { id: "b", stageState: "WON", documentsToReview: 1 }, { id: "c", stageState: "OPEN", documentsToReview: 0 }], filters).map((row) => row.id)).toEqual(["a"]);
    expect(viewCellKind("APPLICATIONS", "stageState")).toBe("words");
  });

  it("open their record and show the status as a pill", () => {
    expect(viewRecordHref("CASES", { id: "1" })).toBe("/dashboard/cases/1");
    expect(viewRecordHref("APPLICATIONS", { id: "1" })).toBe("/dashboard/applications/1");
    expect(viewRecordLabel({ applicationNumber: "APP-7" })).toBe("APP-7");
    expect(viewCellKind("CASES", "statusId")).toBe("namePill");
    expect(cardPillColumn("CASES", ["subject", "caseNumber", "statusId"])).toBe("statusId");
    expect(cardPillColumn("APPLICATIONS", ["applicationNumber", "stageName"])).toBe("stageName");
  });

  it("a file holds only the records of the tab", () => {
    expect(chosenIds({ selectedIds: ["a", "b", "a"] })).toEqual(new Set(["a", "b"]));
    expect(chosenIds({ selectedIds: [] })).toBeNull();
    expect(chosenIds({})).toBeNull();
  });
});

// Review 24 Dec 2026: a tab named after its record type read "Leads Leads 28" to a screen reader.
describe("what a screen reader hears for a view's tab", () => {
    it("doesn't say the record type twice when the tab is named after it", () => {
        expect(tabSpokenParts("Leads", "Leads", "28")).toEqual({ type: null, countUnit: "records" });
        expect(tabSpokenParts(" leads ", "Leads", undefined)).toEqual({ type: null, countUnit: null });
    });

    it("still says the record type for a tab with a name of its own", () => {
        expect(tabSpokenParts("Hot this week", "Leads", "1,204")).toEqual({ type: "Leads", countUnit: "records" });
    });

    it("names what the count counts, only when it is a number", () => {
        expect(tabSpokenParts("Follow-ups", "Tasks", "1").countUnit).toBe("record");
        expect(tabSpokenParts("Follow-ups", "Tasks", "…").countUnit).toBeNull();
        expect(tabSpokenParts("Follow-ups", "Tasks", "Off").countUnit).toBeNull();
    });

    it("is what the tab row draws", () => {
        const strip = readFileSync("src/components/views/view-tab-strip.tsx", "utf8");
        expect(strip).toContain("tabSpokenParts(tab.name, smartViewModuleLabel(tab.module), tab.count)");
        expect(strip).toContain('{spoken.type ? <span className="sr-only">{spoken.type}</span> : null}');
        expect(strip).not.toContain('<span className="sr-only">{smartViewModuleLabel(tab.module)}</span>');
    });
});
