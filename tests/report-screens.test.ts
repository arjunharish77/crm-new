import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }));

import { summarizeReportChanges } from "@/app/dashboard/reports/_components/custom-report-builder";
import { describeSteps } from "@/app/dashboard/reports/_components/calculated-metrics-section";
import { savedReportRecords } from "@/app/dashboard/reports/_components/custom-reports-section";
import { describeMetric, metricValueType } from "@/app/dashboard/reports/_components/metrics-section";
import { scheduleReportName, scheduleWhen } from "@/app/dashboard/reports/_components/report-schedules-section";
import { comparisonOptions, comparisonTable } from "@/app/dashboard/reports/_components/segment-comparison-section";
import { ReportChart } from "@/components/reports/report-chart";
import { libraryGroups, ReportLibrary } from "@/components/reports/report-library";
import { ReportTable, sortReportRows } from "@/components/reports/report-table";
import { ReportView } from "@/components/reports/report-view";
import { INBUILT_REPORT_OPTIONS, openInbuiltReports, reportStatus } from "@/lib/report-catalog";
import { presentReport, type ReportTable as TableData } from "@/lib/report-presentation";
import { reportOperators, reportValueOptions, startReportFilter, withSavedValue } from "@/lib/report-value-options";
import { presentWidget, widgetFigure } from "@/lib/report-widget";
import { EXTRA_REPORT_SAMPLES } from "./fixtures/inbuilt-report-samples";

// The report screens as people see them (UI review 23 Dec 2026, R13–R22), rendered from real responses.
const REAL: Record<string, any> = JSON.parse(readFileSync("tests/fixtures/inbuilt-reports.json", "utf8"));
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);
const words = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "\n").replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
const RAW = /\d{4}-\d{2}-\d{2}|[0-9a-f]{8}-[0-9a-f]{4}-|\[object|\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b|\b[a-z]+[A-Z][a-zA-Z]*\b|\b(?:undefined|NaN|null)\b/;

describe("the report page", () => {
    const samples = [
        ...INBUILT_REPORT_OPTIONS.filter((option) => REAL[option.endpoint.split("/").pop()!]).map((option) => ({ name: option.value, key: option.value, payload: REAL[option.endpoint.split("/").pop()!] })),
        ...EXTRA_REPORT_SAMPLES,
    ];
    it.each(samples.map((sample) => [sample.name, sample] as const))("%s renders in plain words", (_name, sample) => {
        const view = presentReport(sample.key, sample.payload);
        const html = render(createElement(ReportView, { view }));
        const bad = words(html).split("\n").map((line) => line.trim()).filter((line) => RAW.test(line));
        expect(bad).toEqual([]);
        for (const label of html.matchAll(/(?:aria-label|title)="([^"]*)"/g)) expect(label[1]).not.toMatch(RAW);
        // Every chart has its figures in a table too, and links open in the same tab.
        if (view.charts.length) expect(html).toContain("<table");
        expect(html).not.toContain('target="_blank"');
    });

    it("shows one empty state when there is nothing", () => {
        const html = render(createElement(ReportView, { view: presentReport("rep_performance", {}) }));
        expect(html.match(/role="status"/g)).toHaveLength(1);
        expect(html).not.toContain("<table");
    });

    it("links the records behind a data quality problem, and nothing when there are none", () => {
        const report = structuredClone(REAL["data-quality"]);
        expect(presentReport("data_quality", report).tables.flatMap((table) => table.rows).some((row) => row.href)).toBe(false);
        report.issues.find((issue: any) => issue.type === "missing_owner").count = 2;
        expect(presentReport("data_quality", report).tables.flatMap((table) => table.rows).filter((row) => row.href)).toHaveLength(1);
    });
});

describe("report tables and charts", () => {
    const table: TableData = {
        key: "t", title: "People", totals: { won: 60 },
        columns: [{ key: "name", label: "Person", type: "text" }, { key: "won", label: "Won", type: "count" }, { key: "rate", label: "Win rate", type: "rate" }],
        rows: Array.from({ length: 60 }, (_, index) => ({ id: String(index), cells: { name: `Person ${index + 1}`, won: 1, rate: index ? 0.25 : null }, ...(index ? {} : { href: "/dashboard/leads", hrefLabel: "Open leads" }) })),
    };
    it("pages the rows but totals all of them", () => {
        const html = render(createElement(ReportTable, { table }));
        expect(html.match(/Person \d+</g)).toHaveLength(25);
        expect(words(html)).toMatch(/1\s*to\s*25\s*of\s*60/);
        expect(html).toMatch(/Total[\s\S]*60/);
        expect(html).toContain('href="/dashboard/leads"');
        expect(html).toContain("sticky left-0");
    });
    it("sorts what isn't measured last either way", () => {
        for (const direction of ["asc", "desc"] as const) expect(sortReportRows(table.rows, "rate", direction).at(-1)!.id).toBe("0");
    });
    it("gives a chart a name that says what it shows", () => {
        const html = render(createElement(ReportChart, { chart: { kind: "bar", title: "Won value", type: "money", series: [{ key: "value", label: "Won value" }], rows: [{ label: "Website", value: 1200 }, { label: "Referral", value: 800 }] } }));
        expect(html).toMatch(/<figure aria-labelledby="([^"]+)"[\s\S]*<figcaption id="\1"[^>]*>Won value</);
        expect(html).toContain("Bar chart with 2 groups. Highest won value: ₹1,200, Website.");
    });
});

describe("the library", () => {
    const admin = { isTenantAdmin: true, role: { permissions: {} } };
    const own = { role: { permissions: { recordAccess: "OWN", modules: { reports: { read: true } } } } };
    const reports = INBUILT_REPORT_OPTIONS.map((option) => ({ ...option, href: `/dashboard/reports/standard/${option.value}` }));

    it("hides what a role can't open and what is switched off", () => {
        expect(reportStatus(null, "rep_performance")).toBe("denied");
        expect(reportStatus(admin, "not_a_report")).toBe("unknown");
        expect(reportStatus(admin, "commission_payout_summary")).toBe("open");
        expect(reportStatus({ ...admin, moduleEntitlements: { PAYOUTS: "DISABLED" } }, "commission_payout_summary")).toBe("off");
        expect(openInbuiltReports(own).length).toBeLessThan(openInbuiltReports(admin).length);
        expect(openInbuiltReports(own).map((option) => option.value)).not.toContain("executive_scorecard");
    });
    it("puts favourites first, once, and searches words in any order", () => {
        const groups = libraryGroups(reports, ["forecast"]);
        expect(groups[0]).toMatchObject({ name: "Favourites", reports: [{ value: "forecast" }] });
        expect(groups.slice(1).flatMap((group) => group.reports).some((report) => report.value === "forecast")).toBe(false);
        expect(libraryGroups(reports, [], "stage pipeline").flatMap((group) => group.reports).map((report) => report.value)).toContain("funnel_conversion_by_stage");
        // Groups fold: until the person chooses, the starred reports and the first group are open.
        const folded = render(createElement(ReportLibrary, { groups, favourites: ["forecast"], onToggleFavourite: () => undefined }));
        expect(folded.match(/<li /g)).toHaveLength(1 + groups.find((group) => group.name === "Sales")!.reports.length);
        expect(folded.match(/aria-expanded="true"/g)).toHaveLength(2);
        expect(folded.match(/aria-expanded="false"/g)).toHaveLength(groups.length - 2);
        // A search lists what it found in every group.
        const html = render(createElement(ReportLibrary, { groups, favourites: ["forecast"], onToggleFavourite: () => undefined, search: " e" }));
        expect(html.match(/<li /g)).toHaveLength(reports.length);
        expect(html).not.toContain("aria-expanded");
        expect(words(html).split("\n").filter((line) => RAW.test(line))).toEqual([]);
    });
});

describe("dashboard widgets", () => {
    const widget = (type: string, config: Record<string, unknown> = {}) => ({ type, title: "Widget", config });
    it("draws a funnel that narrows, with won and lost apart", () => {
        const content = presentWidget(widget("FUNNEL"), [{ stage: "New", count: 2 }, { stage: "Applied", count: 6 }, { stage: "Won", count: 3, isWon: true, isClosed: true }, { stage: "Lost", count: 4, isWon: false, isClosed: true }]);
        expect(content).toMatchObject({ kind: "funnel", won: 3, lost: 4 });
        const reached = (content as any).chart.rows.map((row: any) => row.reached);
        expect(reached).toEqual([11, 9, 3]);
    });
    it("shows one group as a figure, and says so when empty", () => {
        const config = { reportKey: "sla_response_breaches", metric: "responseBreachRate" };
        expect(presentWidget(widget("BAR", config), [{ group: "Person A", value: 0.4 }])).toEqual({ kind: "figure", value: "40%", label: "Person A" });
        expect(presentWidget(widget("BAR", { module: "LEADS" }), [{ group: "NEW", value: 0 }])).toEqual({ kind: "empty", text: "No leads yet." });
    });
    it("writes money, shares and codes as people read them", () => {
        expect(widgetFigure({ reportKey: "rep_performance", metric: "conversionRate" }, 0.125)).toBe("12.5%");
        expect(widgetFigure({ reportKey: "rep_performance", metric: "conversionRate" }, 3.4)).toBe("—");
        expect(widgetFigure({ reportKey: "commission_payout_summary", metric: "netCommission" }, 1200)).toMatch(/₹/);
        expect((presentWidget(widget("PIE", { module: "LEADS", groupBy: "status" }), [{ group: "NEW", value: 1 }, { group: "IN_REVIEW", value: 3 }]) as any).chart.rows.map((row: any) => row.label)).toEqual(["In review", "New"]);
    });
});

describe("filters in the builder and metrics", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const lists = {
        users: [{ id, name: "Person A", email: null }], leadStatuses: [{ value: "COUNSELLED", label: "Counselled" }], sources: ["Website"],
        opportunityTypes: [{ id: "t1", name: "Admission", stages: [{ id: "s1", name: "New" }] }, { id: "t2", name: "Course", stages: [{ id: "s2", name: "New" }] }],
    };
    it("offers the value the server compares: names for name fields, ids for id fields", () => {
        expect(reportValueOptions("stage", "name", lists)).toEqual([{ value: "New", label: "New" }]);
        expect(reportValueOptions("leadOwner", "name", lists)).toEqual([{ value: "Person A", label: "Person A" }]);
        expect(reportValueOptions("lead", "createdBy", lists)).toEqual([{ value: id, label: "Person A" }]);
        expect(reportValueOptions("lead", "status", lists)).toEqual([{ value: "COUNSELLED", label: "Counselled" }]);
        expect(reportValueOptions("stage", "isWon", lists).map((option) => option.value)).toEqual(["true", "false"]);
        expect(reportValueOptions("lead", "company", lists)).toEqual([]);
    });
    it("only offers comparisons that can match, and keeps a saved one", () => {
        expect(reportOperators("createdAt", false).map((item) => item.label)).toEqual(["After", "Before", "On or after", "On or before", "Is empty", "Has any value"]);
        expect(reportOperators("createdAt", false, "equals").map((item) => item.value)).toContain("equals");
        expect(startReportFilter("lead", "status", lists)).toEqual({ object: "lead", field: "status", operator: "equals", value: "" });
        expect(withSavedValue([], "Old source")).toEqual([{ value: "Old source", label: "Old source" }]);
        expect(withSavedValue([], id)[0].label).toBe("No longer available");
    });
});

describe("schedules, metrics, comparisons and saved reports in plain words", () => {
    it("schedules", () => {
        expect(scheduleWhen({ frequency: "WEEKLY", dayOfWeek: 1 })).toBe("Every Monday");
        expect(scheduleWhen({ frequency: "MONTHLY", dayOfMonth: 5 })).toBe("Day 5 of every month");
        expect(scheduleReportName("rep_performance", [])).toBe("Rep performance");
        expect(scheduleReportName("custom:abc", [{ id: "abc", name: "My list" }])).toBe("My list");
        expect(scheduleReportName("gone_report", [])).not.toMatch(RAW);
    });
    it("metrics", () => {
        const metric = { root: "opportunity" as const, aggregation: "SUM", aggregateField: { object: "opportunity", field: "amount" }, groupBy: { object: "stage", field: "name" }, filters: [] };
        expect(describeMetric(metric)).toBe("Total of Opportunity: deal value, by Stage");
        expect(metricValueType(metric)).toBe("money");
        expect(describeMetric({ root: "lead", aggregation: "COUNT", aggregateField: null, groupBy: null, filters: null })).toBe("Number of leads");
        expect(describeSteps([{ metricId: "a", operator: null }, { metricId: "gone", operator: "/" }], [{ id: "a", name: "Won value" }])).toBe("Won value ÷ a deleted metric");
    });
    it("comparisons use the server's names for records without a value", () => {
        const lists = { segments: [{ source: "Website", campaign: "Unknown" }, { source: "Unknown", campaign: "Spring" }], users: [] };
        expect(comparisonOptions("SOURCE", lists)).toEqual([{ value: "Website", label: "Website" }, { value: "Unknown", label: "No source" }]);
        const table = comparisonTable([{ level: "LEAD", dimension: "SOURCE", value: "Unknown", recordCount: 4, wonCount: 1, wonRate: 0.25, avgDealValue: null }], lists);
        expect(table.rows[0].cells.group).toBe("Leads, source: No source");
        expect(words(render(createElement(ReportTable, { table })))).toContain("25%");
    });
    it("saved reports and what publishing changes", () => {
        expect(savedReportRecords({ module: "OPPORTUNITIES" })).toBe("Opportunities");
        expect(savedReportRecords({ module: "ACTIVITY" })).toBe("Activities");
        const before = { root: "lead", fields: [{ object: "lead", field: "name" }], filters: [], limit: 100 };
        const changes = summarizeReportChanges(before, { ...before, root: "opportunity", fields: [{ object: "opportunity", field: "expectedCloseDate" }] });
        expect(changes).toContain("Records: Leads → Opportunities");
        expect(changes).toContain("Columns added: Opportunity: expected close");
        expect(changes.join(" ")).not.toMatch(RAW);
    });
});
