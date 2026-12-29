import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EMAIL_REPORT_KEYS } from "@/lib/communication-reports/datasets";
import { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";
import { formatReportValue } from "@/lib/report-format";
import { fallbackTable, narrowingFunnel, pipelineStages, presentReport, type ReportView } from "@/lib/report-presentation";
import { EXTRA_REPORT_SAMPLES } from "./fixtures/inbuilt-report-samples";

// Real responses of every inbuilt report (names and ids replaced), keyed by the end of the endpoint.
const REAL: Record<string, any> = JSON.parse(readFileSync("tests/fixtures/inbuilt-reports.json", "utf8"));

/** Every piece of text a report puts on screen, with where it came from. */
function screenText(view: ReportView): Array<[where: string, text: string]> {
    const out: Array<[string, string]> = [["method", view.method], ...view.notes.map((note): [string, string] => ["note", note]), ...view.definitions.flatMap((item): Array<[string, string]> => [["definition", item.label], ["definition", item.text]])];
    for (const figure of view.figures) out.push(["figure label", figure.label], [`figure ${figure.label}`, figure.value], ...(figure.hint ? [[`hint ${figure.label}`, figure.hint] as [string, string]] : []));
    for (const chart of view.charts) {
        out.push(["chart title", chart.title], ...chart.series.map((series): [string, string] => ["series", series.label]));
        for (const row of chart.rows) out.push([`chart ${chart.title}`, row.label], ...chart.series.map((series): [string, string] => [`chart ${chart.title}`, formatReportValue(row[series.key], chart.type)]));
    }
    for (const table of view.tables) {
        out.push(["table title", table.title], ...table.columns.map((column): [string, string] => ["column", column.label]));
        for (const row of [...table.rows, ...(table.totals ? [{ id: "totals", cells: table.totals, types: undefined, hrefLabel: undefined }] : [])]) {
            for (const column of table.columns) out.push([`${table.title} / ${column.label}`, formatReportValue(row.cells[column.key], row.types?.[column.key] ?? column.type)]);
            if (row.hrefLabel) out.push(["link", row.hrefLabel]);
        }
    }
    return out;
}

const BAD: Array<[name: string, pattern: RegExp]> = [
    ["an ISO date or timestamp", /\d{4}-\d{2}-\d{2}/],
    ["an id", /[0-9a-f]{8}-[0-9a-f]{4}-/i],
    ["JSON", /[{}]|\[object|":/],
    ["a stored code", /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b|^(?!SMS$|IVR$|KYC$)[A-Z]{5,}$/],
    ["a camelCase or snake_case key", /\b[a-z]+[a-z0-9]*[A-Z][a-zA-Z]*\b|\b[a-z]+_[a-z_]+\b/],
    ["a missing value", /\b(undefined|null|NaN|Infinity|N\/A)\b/],
];

function problems(view: ReportView) {
    return screenText(view).flatMap(([where, text]) => {
        if (typeof text !== "string") return [`${where}: not text`];
        return BAD.filter(([, pattern]) => pattern.test(text)).map(([name]) => `${where}: ${name}: ${text.slice(0, 80)}`);
    });
}

const inbuilt = INBUILT_REPORT_OPTIONS.filter((option) => !(EMAIL_REPORT_KEYS as readonly string[]).includes(option.value));

describe("every inbuilt report through the presentation layer", () => {
    it("has a real response for each one", () => {
        expect(inbuilt.map((option) => option.endpoint.split("?")[0].split("/").pop()).filter((key) => !REAL[key!])).toEqual([]);
        expect(inbuilt.length).toBeGreaterThanOrEqual(30);
    });

    it.each(inbuilt.map((option) => [option.value, option.endpoint.split("/").pop()!] as const))("%s is readable", (key, endpoint) => {
        const view = presentReport(key, REAL[endpoint], { from: "2026-11-24", to: "2026-12-23" });
        expect(problems(view)).toEqual([]);
        expect(view.method.length).toBeGreaterThan(20);
        if (!view.empty) {
            expect(view.figures.length).toBeGreaterThanOrEqual(2);
            expect(view.figures.length).toBeLessThanOrEqual(6);
            expect(view.tables.length).toBeGreaterThan(0);
        }
        for (const chart of view.charts) expect(chart.rows.length, chart.title).toBeGreaterThan(1);
    });

    it.each(EXTRA_REPORT_SAMPLES.map((sample) => [sample.name, sample] as const))("%s is readable with rows", (_name, sample) => {
        const view = presentReport(sample.key, sample.payload);
        expect(problems(view)).toEqual([]);
        expect(view.empty).toBe(false);
        expect(view.tables.length).toBeGreaterThan(0);
    });

    it("answers an empty or odd response with the empty state, never an error", () => {
        for (const option of INBUILT_REPORT_OPTIONS) for (const payload of [{}, null, [], { rows: [] }]) {
            const view = presentReport(option.value, payload);
            expect(problems(view), option.value).toEqual([]);
            expect(view.tables, option.value).toBeDefined();
        }
    });

    it("hides ids and nested data of a report it doesn't know", () => {
        const view = presentReport("something_new", { rows: [
            { ownerId: "00000000-0000-4000-8000-000000000001", ownerName: "Person A", lastSeenAt: "2026-12-01T10:00:00.000Z", wonValue: 1200, state: "PENDING_APPROVAL", raw: { a: 1 } },
            { ownerId: "00000000-0000-4000-8000-000000000002", ownerName: "Person B", lastSeenAt: "2026-12-02T10:00:00.000Z", wonValue: 800, state: "DONE", raw: { a: 2 } },
        ] });
        expect(problems(view)).toEqual([]);
        expect(view.tables[0].columns.map((column) => column.label)).toEqual(["Owner name", "Last seen at", "Won value", "State"]);
        expect(fallbackTable("x", "X", []).rows).toEqual([]);
    });
});

describe("pipeline funnel", () => {
    const stages = pipelineStages([
        { stage: "New", stageId: "a1", count: 4, value: 100, isWon: false, isClosed: false }, { stage: "Applied", stageId: "a2", count: 3, value: 50, isWon: false, isClosed: false },
        { stage: "Won", stageId: "a3", count: 2, value: 70, isWon: true, isClosed: true }, { stage: "Lost", stageId: "a4", count: 5, value: 10, isWon: false, isClosed: true },
        { stage: "New", stageId: "b1", count: 1, value: 10, isWon: false, isClosed: false },
    ]);

    it("adds same-named stages together and keeps won and lost apart", () => {
        expect(stages.map((stage) => [stage.stage, stage.count, stage.ids.length])).toEqual([["New", 5, 2], ["Applied", 3, 1], ["Won", 2, 1], ["Lost", 5, 1]]);
        expect(narrowingFunnel(stages)).toEqual({ won: 2, lost: 5, steps: [{ stage: "New", reached: 10, now: 5 }, { stage: "Applied", reached: 5, now: 3 }, { stage: "Won", reached: 2, now: 2 }] });
    });

    it("never widens", () => {
        const view = presentReport("funnel_conversion_by_stage", REAL["funnel-by-stage"]);
        const reached = view.charts.find((chart) => chart.kind === "funnel")!.rows.map((row) => Number(row.reached));
        expect(reached.every((value, index) => index === 0 || value <= reached[index - 1])).toBe(true);
    });
});

describe("drill-down", () => {
    const conditions = (href: string) => JSON.parse(new URL(href, "http://crm.test").searchParams.get("filters")!)[0].conditions;

    it("opens the leads of a source for the chosen dates and owner", () => {
        const view = presentReport("lead_source_roi", REAL["lead-source-roi"], { from: "2026-12-01", to: "2026-12-23", ownerId: "00000000-0000-4000-8000-000000000001" });
        const row = view.tables[0].rows[0];
        expect(row.href).toMatch(/^\/dashboard\/leads\?filters=/);
        expect(conditions(row.href!).map((item: any) => `${item.field} ${item.operator}`)).toEqual(["source equals", "ownerId equals", "createdAt gte", "createdAt lte"]);
    });

    it("gives no link where the list couldn't match the figure", () => {
        const view = presentReport("lead_source_roi", REAL["lead-source-roi"], { teamId: "00000000-0000-4000-8000-000000000001" });
        expect(view.tables[0].rows.every((row) => !row.href)).toBe(true);
    });

    it("narrows the list by team, for people whose lists can", () => {
        const context = { from: "2026-12-01", to: "2026-12-23", teamId: "team-1", teamLists: true };
        expect(conditions(presentReport("lead_source_roi", REAL["lead-source-roi"], context).tables[0].rows[0].href!)).toContainEqual({ field: "ownerTeamId", operator: "equals", value: "team-1" });
    });

    it("opens closed opportunities by the day they closed, open ones by the day they were created", () => {
        const report = { totalOpportunities: 3, rows: [{ stage: "New", stageId: "a", count: 1, value: 1, isWon: false, isClosed: false }, { stage: "Won", stageId: "b", count: 2, value: 1, isWon: true, isClosed: true }] };
        const context = { from: "2026-12-01", to: "2026-12-23", teamId: "team-1", teamLists: true };
        const [open, won] = presentReport("funnel_conversion_by_stage", report, context).tables[0].rows.map((row) => conditions(row.href!));
        expect(open.map((item: any) => item.field)).toEqual(["stageId", "ownerTeamId", "createdAt", "createdAt"]);
        expect(won.slice(1)).toEqual([{ field: "ownerTeamId", operator: "equals", value: "team-1" }, { field: "closedAt", operator: "between", value: ["2026-12-01", "2026-12-23"] }]);
        const all = presentReport("funnel_conversion_by_stage", report).tables[0].rows.map((row) => conditions(row.href!).map((item: any) => item.field));
        expect(all).toEqual([["stageId"], ["stageId"]]);
    });

    it("opens the cases a figure counts", () => {
        const report = { totals: { totalCases: 6, openCases: 2 }, byType: [{ typeId: "t1", typeName: "Fees", count: 3 }, { typeId: null, typeName: "No type", count: 1 }, { typeId: "t2", typeName: "Hostel", count: 1 }, { typeId: "t3", typeName: "Hostel", count: 1 }], byQueue: [{ queueId: "q1", queueName: "Desk", open: 2, avgAgeDays: 1 }], byOwner: [{ ownerId: "p1", ownerName: "Person A", open: 1, resolved: 2 }], byPriority: [], byStatus: [] };
        const view = presentReport("case_analytics", report, { from: "2026-12-01", to: "2026-12-23", teamId: "team-1", teamLists: true });
        const link = (name: string, row: number) => { const href = view.tables.find((table) => table.key === name)!.rows[row].href; return href && Object.fromEntries(new URL(href, "http://crm.test").searchParams); };
        const base = { from: "2026-12-01", to: "2026-12-23", team: "team-1" };
        expect(link("types", 0)).toEqual({ ...base, type: "t1" });
        // Two types with one name are one row, which no single list can match.
        expect(view.tables.find((table) => table.key === "types")!.rows.map((row) => [row.cells.name, !!row.href])).toEqual([["Fees", true], ["Hostel", false], ["No type", true]]);
        expect(link("types", 2)).toEqual({ ...base, type: "none" });
        expect(link("queues", 0)).toEqual({ ...base, queue: "q1", state: "open" });
        expect(link("owners", 0)).toEqual({ ...base, owner: "p1" });
        expect(presentReport("case_analytics", report, { teamId: "team-1" }).tables.flatMap((table) => table.rows).some((row) => row.href)).toBe(false);
    });

    it("opens the internal tickets behind the figures: every tab and status, the same dates, category and person", () => {
        const figures = { raised: 3, solved: 1, open: 2, late: 1, reopened: 0, solveMedian: 90, solveAverage: 120, replyMedian: null, replyAverage: null };
        const report = {
            totals: figures, categoryId: "c1", byCategory: [{ categoryId: "c1", category: "Documents", ...figures }],
            byHandler: [{ handlerId: "p1", handler: "Asha Verma", ...figures }, { handlerId: null, handler: null, ...figures, raised: 1 }], byMonth: [{ month: "2026-12-01", ...figures }], categories: [],
        };
        const view = presentReport("internal_tickets", report, { from: "2026-12-01", to: "2026-12-31" });
        const query = (href: string | undefined) => { const [path, search] = (href ?? "").split("?"); expect(path).toBe("/dashboard/internal-tickets"); return Object.fromEntries(new URLSearchParams(search)); };
        const link = (key: string, index: number) => query(view.tables.find((table) => table.key === key)!.rows[index].href);
        const base = { tab: "all", show: "all", from: "2026-12-01", to: "2026-12-31", categoryId: "c1" };
        expect(link("categories", 0)).toEqual(base);
        expect(link("handlers", 0)).toEqual({ ...base, handlerId: "p1" });
        expect(link("handlers", 1)).toEqual({ ...base, handlerId: "none" });
        expect(view.figures.map((figure) => figure.href && query(figure.href))).toEqual([base, { ...base, show: "RESOLVED,CLOSED" }, undefined, undefined, undefined]);
        expect(query(presentReport("internal_tickets", report, { ownerId: "p1" }).figures[0].href)).toEqual({ tab: "all", show: "all", handlerId: "p1", categoryId: "c1" });
        // The list has no team filter, so it couldn't show the same tickets.
        const team = presentReport("internal_tickets", report, { teamId: "team-1" });
        expect([...team.figures, ...team.tables.flatMap((table) => table.rows)].some((entry) => entry.href)).toBe(false);
        expect(view.tables.find((table) => table.key === "handlers")!.rows[1].cells.handler).toBe("Nobody yet");
        expect(problems(view)).toEqual([]);
        expect(presentReport("internal_tickets", { ...report, totals: { ...figures, raised: 0 } }).empty).toBe(true);
    });

    it("covers the reports whose records have a list", () => {
        for (const [key, endpoint] of [["funnel_conversion_by_stage", "funnel-by-stage"], ["rep_performance", "rep-performance"], ["sla_response_breaches", "sla-response-breaches"], ["activity_call_volume_trends", "activity-call-volume-trends"], ["cohort_funnel_progression", "cohort-funnel-progression"], ["automation_performance", "automation-performance"], ["form_drop_off", "form-drop-off"], ["commission_payout_summary", "commission-payout-summary"]]) {
            const view = presentReport(key, REAL[endpoint]);
            expect(view.tables.some((table) => table.rows.some((row) => row.href?.startsWith("/dashboard/"))), key).toBe(true);
        }
    });
});
