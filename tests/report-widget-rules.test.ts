import { describe, expect, it } from "vitest";
import { summarizeReportChanges } from "@/app/dashboard/reports/_components/custom-report-builder";
import { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";
import { datasetStatus, widgetDataset } from "@/lib/report-datasets";
import { limitWidgetData, pivotLabel, presentWidget, PIVOT_COLUMN_LIMIT, PIVOT_ROW_LIMIT, trendBuckets, trendRange, unfilteredNote, WIDGET_ROW_LIMIT, widgetFilterSupport, widgetLimitNote } from "@/lib/report-widget";
import { requestQueue } from "@/lib/request-queue";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";

const statusName = (value: string) => ({ NEW: "Fresh enquiry" })[value] ?? value;

describe("which dashboard filters a widget follows", () => {
  it("records follow all, a report follows what the report does, and others say so", () => {
    expect(widgetFilterSupport({ type: "BAR", config: { module: "LEADS" } })).toEqual({ dates: true, owner: true });
    expect(widgetFilterSupport({ type: "BAR", config: { reportKey: "anomaly_detection" } })).toEqual({ dates: false, owner: true });
    const noFilters = { type: "BAR", config: { reportKey: "campaign_roi" } };
    expect(unfilteredNote(noFilters, { dates: true, people: true })).toBe("Not filtered");
    expect(unfilteredNote(noFilters, { dates: true, people: false })).toBe("Not filtered by date");
    expect(unfilteredNote(noFilters, { dates: false, people: true })).toBe("Not filtered by owner or team");
    expect(unfilteredNote(noFilters, { dates: false, people: false })).toBeNull();
    expect(unfilteredNote({ type: "NBA" }, { dates: true, people: false })).toBe("Not filtered by date");
    expect(unfilteredNote({ type: "STAT", config: { module: "LEADS" } }, { dates: true, people: true })).toBeNull();
  });
  it("takes no person or team from someone whose permissions hide who owns the records", () => {
    const hiding = (...modules: string[]) => ({ role: { permissions: { fieldPermissions: Object.fromEntries(modules.map((module) => [module, { ownerId: "hidden" }])) } } });
    const owner = (widget: any, user: unknown) => widgetFilterSupport(widget, user).owner;
    const leads = { type: "STAT", config: { module: "LEADS" } }, deals = { type: "BAR", config: { module: "OPPORTUNITIES" } }, pivot = { type: "PIVOT", config: { pivot: { metricId: "m" } } };
    expect([owner(leads, hiding("leads")), owner({ type: "BAR", config: { reportKey: "predictive_scoring" } }, hiding("leads")), owner(pivot, hiding("leads"))]).toEqual([false, false, false]);
    expect([owner(deals, hiding("opportunities")), owner({ type: "FUNNEL" }, hiding("opportunities")), owner({ type: "SANKEY", config: {} }, hiding("opportunities"))]).toEqual([false, false, false]);
    expect([owner(deals, hiding("leads")), owner(leads, hiding("opportunities")), owner({ type: "STAT", config: { module: "ACTIVITIES" } }, hiding("leads", "opportunities")), owner(leads, hiding())]).toEqual([true, true, true, true]);
    expect(unfilteredNote(leads, { dates: true, people: true }, hiding("leads"))).toBe("Not filtered by owner or team");
  });
  it("never leaves a report in the library undecided", () => {
    for (const { value } of INBUILT_REPORT_OPTIONS) expect(widgetFilterSupport({ type: "BAR", config: { reportKey: value } })).toEqual({ dates: expect.any(Boolean), owner: expect.any(Boolean) });
  });
});

describe("a trend's days", () => {
  it("the last 7 days, or the chosen ones by day, week or month", () => {
    expect(trendRange({}, "2026-03-03")).toEqual({ from: "2026-02-25", to: "2026-03-03", grain: "day" });
    expect(trendRange({ from: "2026-01-01", to: "2026-04-02" }, "2026-12-23").grain).toBe("day"); // 92 days
    expect(trendRange({ from: "2026-01-01", to: "2026-04-03" }, "2026-12-23").grain).toBe("week");
    expect(trendRange({ from: "2024-01-01" }, "2026-12-23")).toEqual({ from: "2024-01-01", to: "2026-12-23", grain: "month" });
    expect(trendRange({ from: "2027-01-01" }, "2026-12-23")).toEqual({ from: "2027-01-01", to: "2027-01-01", grain: "day" });
  });
  it("has a bucket for every period, starting on the Monday or the 1st", () => {
    expect(trendBuckets({ from: "2026-02-27", to: "2026-03-01", grain: "day" })).toEqual(["2026-02-27", "2026-02-28", "2026-03-01"]);
    expect(trendBuckets({ from: "2026-12-23", to: "2027-01-04", grain: "week" })).toEqual(["2026-12-21", "2026-12-28", "2027-01-04"]);
    expect(trendBuckets({ from: "2026-11-30", to: "2027-01-01", grain: "month" })).toEqual(["2026-11-01", "2026-12-01", "2027-01-01"]);
  });
});

describe("a widget's limits", () => {
  it("cuts long lists and wide tables, and says so", () => {
    const rows = Array.from({ length: WIDGET_ROW_LIMIT + 5 }, (_, n) => ({ group: `S${n}`, value: 1 }));
    const cut = limitWidgetData("BAR", rows);
    expect(cut).toHaveLength(WIDGET_ROW_LIMIT);
    expect(widgetLimitNote("BAR", cut)).toBe("The first 200 rows");
    expect(widgetLimitNote("BAR", rows.slice(0, 3))).toBeNull();
    expect(limitWidgetData("NBA", rows)).toBe(rows);
    const labels = (count: number, name: string) => Array.from({ length: count }, (_, n) => `${name}${n}`);
    const pivot = limitWidgetData("PIVOT", { rowLabels: labels(60, "r"), columnLabels: labels(25, "c"), cells: { r0: { c0: 4, c24: 9 } } });
    expect([pivot.rowLabels.length, pivot.columnLabels.length]).toEqual([PIVOT_ROW_LIMIT, PIVOT_COLUMN_LIMIT]);
    expect([pivot.cells.r0.c0, pivot.cells.r0.c24, pivot.cells.r1.c1]).toEqual([4, undefined, 0]);
    expect(widgetLimitNote("PIVOT", pivot)).toBe("The first 50 rows and 20 columns");
    expect(widgetLimitNote("PIVOT", { partial: true })).toBe("Newest 20,000 records only");
  });
  it("loads a few at a time, and one that fails doesn't stop the rest", async () => {
    const run = requestQueue(2);
    let [running, most] = [0, 0];
    const results = await Promise.allSettled(Array.from({ length: 7 }, (_, n) => run(async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      if (n === 1) throw new Error("no");
      return n;
    })));
    expect(most).toBe(2);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(6);
  });
});

describe("the workspace's own lead statuses", () => {
  it("name the bars and the two-way table, and leave other values alone", () => {
    const content: any = presentWidget({ type: "BAR", title: "Leads", config: { module: "LEADS" } }, [{ group: "NEW", value: 2 }, { group: "Unknown", value: 1 }], statusName);
    expect(content.chart.rows.map((row: any) => row.label)).toEqual(["Fresh enquiry", "Not set"]);
    const sources: any = presentWidget({ type: "BAR", title: "Leads", config: { module: "LEADS", groupBy: "source" } }, [{ group: "NEW", value: 2 }, { group: "Web", value: 1 }], statusName);
    expect(sources.chart.rows[0].label).toBe("NEW");
    expect(pivotLabel("NEW", "lead.status", statusName)).toBe("Fresh enquiry");
    expect(pivotLabel("(none)", "lead.source")).toBe("Not set");
  });
});

describe("records that can't be used", () => {
  it("a switched-off module, or one the role can't open", () => {
    expect(datasetStatus({ moduleEntitlements: { TASKS: "DISABLED" } }, "taskOwner")).toBe("off");
    expect(datasetStatus({ moduleEntitlements: { TASKS: "ENABLED" } }, "taskOwner")).toBe("open");
    expect(datasetStatus({ role: { permissions: { modules: { opportunities: "none" } } } } as any, "stage")).toBe("denied");
    expect(widgetDataset({ type: "FUNNEL", config: {} })).toBe("opportunity");
    expect(widgetDataset({ type: "BAR", config: { module: "ACTIVITIES" } })).toBe("activity");
    expect(widgetDataset({ type: "BAR", config: { reportKey: "rep_performance", module: "LEADS" } })).toBeNull();
  });
});

describe("what a person reads when it can't be worked out", () => {
  const answer = async (error: unknown) => { const response = reportQueryErrorResponse(error, "Failed"); return [response.status, JSON.stringify(await response.json())] as const; };
  it("says what to do, not a code", async () => {
    const [status, text] = await answer(new Error("REPORT_QUERY_TIMEOUT"));
    expect(status).toBe(504);
    expect(text).toContain("This took too long to work out");
    expect(text).toContain("USER_MESSAGE");
    expect((await answer(new Error("WIDGET_TIMEOUT")))[1]).toContain("Try a shorter date range");
    expect(await answer(new AccessDeniedError("Tasks are switched off in this workspace.", "WIDGET_DATASET_CLOSED"))).toEqual([403, expect.stringContaining("Tasks are switched off")]);
    expect((await answer(new Error("METRIC_NOT_FOUND")))[0]).toBe(404);
  });
});

describe("what publishing a custom report changes", () => {
  it("names a change of the related records, and not the usual setting", () => {
    const report = { root: "lead", fields: [{ object: "lead", field: "name" }], filters: [] };
    expect(summarizeReportChanges(report, { ...report, relatedRows: "LATEST" })).toEqual(["Related records: only the newest one"]);
    expect(summarizeReportChanges({ ...report, relatedRows: "LATEST" }, report)).toEqual(["Related records: a row for each one"]);
    expect(summarizeReportChanges({ ...report, relatedRows: "ALL" }, report)).toEqual(["No changes from the published report"]);
  });
});
