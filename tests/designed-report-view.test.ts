import { describe, expect, it } from "vitest";
import { designedRecordsHref, designExportFields, designExportRecords, designFilterSupport, designForViewers, designOf, designRecords, presentDesignedReport, type DesignedResult, type ReportDesign } from "@/lib/designed-report";
import { designedExportRequest, parseDrilldown } from "@/lib/drilldown";
import { presentReportPart, presentWidget, unfilteredNote, widgetFilterSupport } from "@/lib/report-widget";

const design: ReportDesign = {
  version: 1,
  period: "THIS_MONTH",
  sets: [
    { key: "open", label: "Open deals", records: "opportunity", date: null },
    { key: "new", label: "New leads", records: "lead", date: "createdAt", conditions: [{ field: "customFields.budget", operator: "more_than", value: 5 }] },
  ],
  figures: [{ set: "new", label: "New leads", of: "count" }],
  charts: [{ title: "By source", kind: "bar", set: "new", groupBy: { field: "source" }, measures: [{ label: "Leads", of: "count" }] }],
  tables: [{ title: "By owner", set: "open", groupBy: [{ field: "owner" }], measures: [{ label: "Deals", of: "count" }] }],
  lists: [{ title: "Deals", set: "open", columns: ["title", "lead", "customFields.intake"] }],
};
const result = (over: Partial<DesignedResult> = {}): DesignedResult => ({ figures: [], charts: [], tables: [], notes: [], method: "How", generatedAt: "2026-12-27T00:00:00Z", ...over });
const bars = (count: number) => Array.from({ length: count }, (_, index) => ({ label: `S${index}`, show: `c0.${index}`, values: { m0: index + 1 } }));
const chart = (kind: "bar" | "line" | "funnel", rows: ReturnType<typeof bars>) => ({ title: "By source", kind, type: "count" as const, labelType: "text" as const, series: [{ key: "m0", label: "Leads" }], rows });
const link = (show: string) => `#${show}`;

describe("a saved report's design", () => {
  it("is read only from a design this version knows", () => {
    expect(designOf({ design })).toBe(design);
    for (const config of [null, undefined, {}, { design: null }, { design: { ...design, version: 2 } }, { design: { version: 1, sets: "x" } }]) expect(designOf(config)).toBeNull();
  });
  it("follows dates when one of its parts does, and people always", () => {
    expect(designFilterSupport(design)).toEqual({ dates: true, owner: true });
    expect(designFilterSupport({ ...design, sets: [design.sets[0]] })).toEqual({ dates: false, owner: true });
    expect(designRecords(design)).toEqual(["opportunity", "lead"]);
  });
  it("tells the export rules which records a file names and by what", () => {
    expect(designExportRecords(design, false).sort()).toEqual(["lead", "opportunity"]);
    // Totals alone name nobody.
    expect(designExportRecords({ ...design, lists: [] }, false)).toEqual([]);
    // A list of tasks with their opportunity names opportunities too.
    const tasks: ReportDesign = { ...design, sets: [{ key: "open", label: "Tasks", records: "task", date: null }], figures: [], charts: [], tables: [], lists: [{ title: "Tasks", set: "open", columns: ["title", "opportunity"] }] };
    expect(designExportRecords(tasks, false)).toEqual(["task", "opportunity"]);
    const whole = designExportFields(design, false);
    expect(whole).toEqual(expect.arrayContaining([{ records: "opportunity", field: "title" }, { records: "opportunity", field: "customFields.intake" }, { records: "lead", field: "source" }, { records: "opportunity", field: "owner" }]));
    expect(whole.map((item) => item.field)).not.toContain("customFields.budget");
    // What is added up is in the file as well.
    const money = designExportFields({ ...design, figures: [{ set: "open", label: "Value", of: "sum", field: "amount" }] }, false);
    expect(money).toContainEqual({ records: "opportunity", field: "amount" });
    // The records behind a figure also give away what they were chosen by.
    expect(designExportFields(design, true)).toEqual(expect.arrayContaining([{ records: "lead", field: "customFields.budget" }, { records: "lead", field: "phone" }]));
  });
  it("goes to people who can't change it without its conditions, and still works on the page", () => {
    const shown = designForViewers(design);
    expect(shown.sets.map((set) => set.key)).toEqual(design.sets.map((_, index) => `s${index}`));
    expect(JSON.stringify(shown)).not.toMatch(/budget|intake|source|owner|Open deals|By owner|Deals/);
    expect(designFilterSupport(shown)).toEqual(designFilterSupport(design));
    expect(designRecords(shown)).toEqual(designRecords(design));
    expect(designExportRecords(shown, false).sort()).toEqual(designExportRecords(design, false).sort());
    expect(designOf({ design: shown })?.period).toBe("THIS_MONTH");
  });
});

describe("a saved report on the page", () => {
  it("opens the records behind a figure, a bar and a row, and nothing in a file", () => {
    const data = result({
      figures: [{ label: "New leads", value: 3, type: "count", show: "f0" }],
      charts: [chart("bar", bars(2))],
      tables: [{ title: "Leads", columns: [{ key: "name", label: "Name" }], rows: [{ id: "1", cells: { name: "Asha" }, show: "t0" }, { id: "2", cells: { name: "Ravi" }, href: "/dashboard/leads/2", name: "Ravi" }], showAll: "l0" } as any],
    });
    const page = presentDesignedReport(data, link);
    expect(page.figures[0]).toMatchObject({ value: "3", href: "#f0" });
    expect(page.charts[0].links).toEqual([{ href: "#c0.0", label: "Records for S0" }, { href: "#c0.1", label: "Records for S1" }]);
    expect(page.tables[0].rows[0]).toMatchObject({ href: "#t0", hrefLabel: "Records for Asha" });
    expect(page.tables[0].rows[1]).toMatchObject({ href: "/dashboard/leads/2", hrefLabel: "Open Ravi" });
    expect(page.tables[0].more).toEqual({ href: "#l0", label: "See them all" });
    const file = presentDesignedReport(data);
    expect(file.figures[0]).not.toHaveProperty("href");
    expect(file.charts[0]).not.toHaveProperty("links");
    expect(file.tables[0].rows[0]).not.toHaveProperty("href");
    expect(file.tables[0].more).toBeUndefined();
  });
  it("cuts a long bar chart and says so, and leaves out a chart with nothing in it", () => {
    const [long] = presentDesignedReport(result({ charts: [chart("bar", bars(20))] })).charts;
    expect(long.rows).toHaveLength(15);
    expect(long.title).toBe("By source (first 15 of 20)");
    expect(presentDesignedReport(result({ charts: [chart("line", bars(20))] })).charts[0].rows).toHaveLength(20);
    expect(presentDesignedReport(result({ charts: [chart("line", bars(1)), chart("bar", [{ label: "A", show: "x", values: { m0: 0 } }])] }))).toMatchObject({ charts: [], empty: true });
  });
});

describe("the address of the records behind a figure", () => {
  const href = designedRecordsHref("r 1", "c0.2", { range: "CUSTOM", from: "2026-12-01", to: "2026-12-27", owner: "u1" });
  it("opens the records window with the report's own filters", () => {
    const opened = parseDrilldown(href);
    expect(opened).toMatchObject({ kind: "designed", id: "r 1" });
    expect(Object.fromEntries(new URLSearchParams((opened as { search: string }).search))).toEqual({ range: "CUSTOM", from: "2026-12-01", to: "2026-12-27", owner: "u1", show: "c0.2" });
  });
  it("without a figure it is the report's page, not a window", () => {
    expect(parseDrilldown("/dashboard/reports/custom/r1?range=TODAY")).toBeNull();
    expect(parseDrilldown("/dashboard/reports/custom/r1/other?show=f0")).toBeNull();
  });
  it("its file asks for the same records", () => {
    expect(designedExportRequest("r1", "range=TODAY&show=f0")).toEqual({ reportKind: "CUSTOM", customReportId: "r1", designed: true, reportFilters: { range: "TODAY", show: "f0" } });
  });
});

describe("one part of a saved report on a dashboard", () => {
  const widget = { type: "BAR", title: "By source", config: { savedReportId: "r1", part: { kind: "chart", title: "By source" }, followsDates: true } };
  it("draws the chart, and its bars open the records for the dashboard's dates and people", () => {
    const data = { ...result({ charts: [chart("bar", bars(2))] }), dates: { from: "2026-12-01", to: "2026-12-27" }, people: { owner: "u1" } };
    expect(presentWidget(widget, data)).toMatchObject({ kind: "chart", values: ["S0", "S1"] });
    const href = presentReportPart(widget, data)?.charts[0].links?.[0]?.href ?? "";
    expect(Object.fromEntries(new URL(href, "https://crm.example").searchParams)).toEqual({ range: "CUSTOM", from: "2026-12-01", to: "2026-12-27", owner: "u1", show: "c0.0" });
  });
  it("without dates it opens everything", () => {
    const view = presentReportPart(widget, result({ figures: [{ label: "All", value: 2, type: "count", show: "f0" }] }));
    expect(view?.figures[0].href).toContain("range=ALL_TIME");
  });
  it("says why a part is left out, and never breaks on an odd answer", () => {
    expect(presentWidget(widget, result({ notes: ["Left out: Budget is hidden from you."] }))).toEqual({ kind: "empty", text: "Left out: Budget is hidden from you." });
    for (const odd of [null, 5, [], {}]) expect(presentWidget(widget, odd)).toEqual({ kind: "empty", text: "Nothing to show yet." });
  });
  it("follows the dashboard's dates only when the report has dates", () => {
    expect(widgetFilterSupport(widget)).toEqual({ dates: true, owner: true });
    const still = { ...widget, config: { ...widget.config, followsDates: false } };
    expect(widgetFilterSupport(still)).toEqual({ dates: false, owner: true });
    expect(unfilteredNote(still, { dates: true, people: true })).toBe("Not filtered by date");
  });
});
