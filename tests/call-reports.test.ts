import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { chosenRecords } from "@/app/dashboard/reports/_components/call-records-panel";
import { nextDailyRun } from "@/app/dashboard/reports/_components/daily-summary-dialog";
import { reportExportRequest } from "@/app/dashboard/reports/_components/inbuilt-reports-section";
import { addressWithReportFilters, defaultReportFilters, reportFilterParams, reportFiltersFromAddress } from "@/app/dashboard/reports/_components/report-filter-bar";
import { limitChanges, limitProblems } from "@/components/settings/call-report-limits";
import { ReportView } from "@/components/reports/report-view";
import { CALL_REPORT_KEYS, callReportDefinition } from "@/lib/call-report-keys";
import { callReportHref, callReportLists, firstResponseLimitText, usesClockHours } from "@/lib/call-report-presentation";
import { CallReportSettingsError, followUpStages, hoursLabel, mergeCallReportSettings, readCallReportSettings } from "@/lib/call-report-settings";
import { canSeeReport } from "@/lib/report-access";
import { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";
import { REPORT_FILTER_SUPPORT, scheduleFollowsDates } from "@/lib/report-filter-support";
import { presentReport } from "@/lib/report-presentation";
import { EXPORTABLE_REPORTS } from "@/lib/server/report-export";
import { callResult, durationMeaning, isConnectedCall, isTalkTimeOnly } from "@/lib/server/reports/calls/definitions";
import { parseCallReportFilters } from "@/lib/server/reports/calls/query";
import { firstResponseLimitMinutes, isLateResponse } from "@/lib/server/reports/first-response";

// The call, disposition and counsellor reports CP1–CP12. The numbers themselves are checked against
// a real database in scripts/call-reports-smoke.ts.
const REAL: Record<string, any> = JSON.parse(readFileSync("tests/fixtures/inbuilt-reports.json", "utf8"));

describe("workspace limits", () => {
    it("start at 2 hours, 60 seconds, 1 day for the first stage and 3 for the rest", () => {
        for (const stored of [null, undefined, "x", {}, { firstResponseMinutes: 45, goodConversationSeconds: -1, followUpDays: { NEW: 0 } }]) expect(readCallReportSettings(stored)).toEqual({ goodConversationSeconds: 60, firstResponseMinutes: 120, callbackMinutes: 30, campaignDays: 90, followUpDays: {}, workingHours: null });
        const stage = (key: string, order: number, category = "OPEN", isActive = true) => ({ key, label: key, order, category, isActive });
        const stages = [stage("LOST", 9, "LOST"), stage("OLD", 0, "OPEN", false), stage("CONTACTED", 2), stage("NEW", 1)];
        expect(followUpStages(readCallReportSettings(null), stages).map((item) => [item.key, item.days])).toEqual([["OLD", 3], ["NEW", 1], ["CONTACTED", 3]]);
        expect(followUpStages(readCallReportSettings({ followUpDays: { NEW: 5 } }), stages).find((item) => item.key === "NEW")).toMatchObject({ days: 5, defaultDays: 1 });
    });
    it("change only what is sent, and refuse a bad value", () => {
        const current = readCallReportSettings({ firstResponseMinutes: 90, followUpDays: { NEW: 2, CONTACTED: 4 } });
        expect(mergeCallReportSettings(current, { followUpDays: { NEW: null } })).toEqual({ goodConversationSeconds: 60, firstResponseMinutes: 90, callbackMinutes: 30, campaignDays: 90, followUpDays: { CONTACTED: 4 }, workingHours: null });
        for (const minutes of [0, 1, 1440]) expect(mergeCallReportSettings(current, { callbackMinutes: minutes }).callbackMinutes).toBe(minutes);
        for (const damaged of [-1, 1441, 7.5, "30"]) expect(readCallReportSettings({ callbackMinutes: damaged }).callbackMinutes).toBe(30);
        for (const days of [1, 30, 365]) expect(mergeCallReportSettings(current, { campaignDays: days }).campaignDays).toBe(days);
        for (const damaged of [0, 366, 7.5, "30"]) {
            expect(readCallReportSettings({ campaignDays: damaged }).campaignDays).toBe(90);
            expect(() => mergeCallReportSettings(current, { campaignDays: damaged })).toThrow(CallReportSettingsError);
        }
        expect(mergeCallReportSettings(current, { firstResponseMinutes: 150 }).firstResponseMinutes).toBe(150);
        for (const bad of [null, [], { firstResponseMinutes: 0 }, { firstResponseMinutes: 45 }, { firstResponseMinutes: "120" }, { firstResponseMinutes: 14_430 }, { goodConversationSeconds: 1.5 }, { callbackMinutes: -1 }, { callbackMinutes: 1441 }, { callbackMinutes: 7.5 }, { callbackMinutes: "30" }, { callbackMinutes: null }, { followUpDays: { NEW: 91 } }, { followUpDays: { "bad key": 2 } }, { followUpDays: 3 }])
            expect(() => mergeCallReportSettings(current, bad), JSON.stringify(bad)).toThrow(CallReportSettingsError);
    });
    it("exactly on the limit is in time; one run can bring its own limit", async () => {
        expect([isLateResponse(120, 120), isLateResponse(121, 120)]).toEqual([false, true]);
        expect(await firstResponseLimitMinutes(null)).toBe(120);
        expect(await firstResponseLimitMinutes(null, 24)).toBe(1440);
        expect(await firstResponseLimitMinutes(null, 0)).toBe(120);
        expect([hoursLabel(30), hoursLabel(60), hoursLabel(150)]).toEqual(["30 minutes", "1 hour", "2.5 hours"]);
    });
    it("the screen sends minutes and leaves a stage on its default unset", () => {
        const limits = { goodConversationSeconds: 60, firstResponseMinutes: 120, callbackMinutes: 30, campaignDays: 90, workingHours: null, stages: [{ key: "NEW", label: "New", days: 1, defaultDays: 1 }, { key: "CONTACTED", label: "Contacted", days: 3, defaultDays: 3 }] };
        const off = { days: [], start: "", end: "" };
        const draft = { hours: "2.5", callback: "0", campaign: "45", seconds: "90", days: { NEW: "1", CONTACTED: "7" }, work: off };
        expect(limitProblems(draft)).toEqual({});
        expect(limitChanges(draft, limits)).toEqual({ firstResponseMinutes: 150, callbackMinutes: 0, campaignDays: 45, goodConversationSeconds: 90, workingHours: null, followUpDays: { NEW: null, CONTACTED: 7 } });
        expect(Object.keys(limitProblems({ hours: "2.2", callback: "", campaign: "366", seconds: "", days: { NEW: "0", CONTACTED: "3" }, work: off }))).toEqual(["hours", "callback", "campaign", "seconds", "days:NEW"]);
        expect(Object.keys(limitProblems({ hours: "", callback: "1440", campaign: "1", seconds: "60", days: {}, work: off }))).toEqual(["hours"]);
        const work = { days: [1, 2], start: "09:30", end: "18:30" };
        expect(limitChanges({ ...draft, work }, limits).workingHours).toEqual(work);
        for (const partly of [{ ...work, days: [] }, { ...work, end: "" }, { ...work, end: "09:30" }]) expect(Object.keys(limitProblems({ ...draft, work: partly }))).toEqual(["work"]);
    });
    it("the follow-up reports say the workspace's callback limit", () => {
        const method = (key: string, callbackMinutes?: number) => presentReport(key, { ...REAL[key], callbackMinutes }).method;
        expect(method("callback_follow_up", 45)).toContain("up to 45 minutes after the promised time");
        expect(method("callback_follow_up", 1)).toContain("up to 1 minute after");
        expect(method("callback_follow_up", 0)).toContain("only up to the promised time");
        expect(method("callback_follow_up")).toContain("up to 30 minutes after");
        expect(method("lead_coverage", 45)).toContain("up to 45 minutes after the promised time");
    });
    it("the follow-up reports say which days the limits count", () => {
        const text = (key: string, followUpDays?: string) => presentReport(key, { ...REAL[key], followUpDays }).notes.join(" ");
        for (const key of ["lead_coverage", "call_attempts"]) {
            expect(text(key, "WORKING_DAYS")).toContain("working days only");
            expect(text(key, "MIXED")).toContain("every day for everyone else");
            expect(text(key, "EVERY_DAY")).toContain("no days off are set");
        }
    });
    it("the report says which hours the limit is measured in", () => {
        const text = (basis: string, workspaceHours = false) => firstResponseLimitText({ thresholdMinutes: 90, firstResponse: { basis, workspaceHours } });
        expect(text("WORKING_HOURS")).toBe("A first response is late after 1.5 hours of the owner's team's working hours.");
        expect(text("WORKING_HOURS", true)).toContain("or the workspace's hours for reports when there are none");
        expect(text("CLOCK_HOURS")).toContain("clock hours, day and night, because no working hours are set");
        expect(text("MIXED")).toContain("because the workspace has no working hours for reports");
        expect(["CLOCK_HOURS", "MIXED", "WORKING_HOURS"].map((basis) => usesClockHours({ firstResponse: { basis } }))).toEqual([true, true, false]);
        expect(usesClockHours({})).toBe(false);
    });
});

describe("what counts as what", () => {
    it("connected needs an answer and talk time", () => {
        expect(isConnectedCall({ status: "completed", duration: 1 })).toBe(true);
        for (const call of [{ status: "completed", duration: 0 }, { status: "completed", duration: null }, { status: "no-answer", duration: 40 }]) expect(isConnectedCall(call)).toBe(false);
        expect(callResult({ status: "completed", duration: 0 })).toBe("NO_TALK_TIME");
        expect(callResult({ status: "ringing" })).toBe("IN_PROGRESS");
    });
    it("only a provider that reports the talk has talk time", () => {
        expect(["plivo", "manual", "mcube", null].map((provider) => durationMeaning(provider))).toEqual(["TALK_TIME", "TYPED_IN", "AS_REPORTED", "AS_REPORTED"]);
        expect([isTalkTimeOnly(["plivo"]), isTalkTimeOnly(["plivo", "mcube"]), isTalkTimeOnly([])]).toEqual([true, false, false]);
    });
});

describe("the twelve reports are everywhere the others are", () => {
    it("in the library, the filters and the files", () => {
        expect(CALL_REPORT_KEYS).toHaveLength(12);
        for (const key of CALL_REPORT_KEYS) {
            expect(INBUILT_REPORT_OPTIONS.find((option) => option.value === key)?.endpoint, key).toBe(`/reports/inbuilt/calls/${key}`);
            expect(REPORT_FILTER_SUPPORT[key], key).toMatchObject({ dates: callReportDefinition(key).dates, owner: true, more: callReportDefinition(key).filters });
            expect(EXPORTABLE_REPORTS, key).toContain(key);
            expect(scheduleFollowsDates(key), key).toBe(key !== "lead_coverage");
        }
    });
    it("open to staff, closed to partner logins", () => {
        const role = (extra: object) => ({ id: "u", tenantId: "t", role: { permissions: { recordAccess: "OWN", modules: { reports: { read: true } }, ...extra } } });
        for (const key of CALL_REPORT_KEYS) expect([canSeeReport(role({}), key), canSeeReport(role({ isPartnerRole: true }), key)], key).toEqual([true, false]);
    });
});

describe("drill-down", () => {
    const params = (href: string) => Object.fromEntries(new URL(href, "http://crm.test").searchParams);

    it("goes team, person, day, then the records, keeping every filter", () => {
        const filters = { from: "2026-12-01", to: "2026-12-23", ownerIds: null, teamId: "team-1", direction: "OUTBOUND", outcomeId: "o1", source: "", typeId: "t1", hour: 10, weekday: 1, attempts: null };
        const kept = { range: "CUSTOM", from: "2026-12-01", to: "2026-12-23", team: "team-1", direction: "OUTBOUND", outcome: "o1", source: "__none", type: "t1", hour: "10", weekday: "1" };
        expect(params(callReportHref("call_log", filters, { owner: "p1" }))).toEqual({ ...kept, owner: "p1" });
        expect(callReportHref("call_log", filters)).toMatch(/^\/dashboard\/reports\/standard\/call_log\?range=CUSTOM/);
        const view = presentReport("counsellor_day_summary", REAL.counsellor_day_summary);
        const [people, days] = ["people", "days"].map((name) => view.tables.find((table) => table.key === name)!);
        expect(params(people.rows[0].href!).owner).toBeTruthy();
        const day = params(days.rows[0].href!);
        expect(day.from).toBe(day.to);
        expect(params(view.figures.find((figure) => figure.label === "Connected")!.href!)).toMatchObject({ list: "calls", show: "connected" });
    });
    it("comes back out of the address as the same filters, and the server reads them the same way", () => {
        const href = callReportHref("calls_by_hour", { from: "2026-12-01", to: "2026-12-02", direction: "INBOUND", source: "Walk-in", hour: 0 }, { owner: "p1", show: "connected" });
        const state = reportFiltersFromAddress(new URL(href, "http://crm.test").search)!;
        expect(state).toMatchObject({ range: "CUSTOM", owner: "p1", direction: "INBOUND", source: "Walk-in", hour: "0", show: "connected" });
        const support = REPORT_FILTER_SUPPORT.calls_by_hour;
        expect(reportFiltersFromAddress(addressWithReportFilters("", state, support))).toEqual(state);
        const sent = reportFilterParams(state, support);
        expect(sent).not.toHaveProperty("show");
        expect(parseCallReportFilters(new URLSearchParams(sent), "me")).toMatchObject({ from: "2026-12-01", to: "2026-12-02", ownerIds: ["p1"], direction: "INBOUND", source: "Walk-in", hour: 0 });
        // Another report's address and filters are untouched by them.
        expect(reportFilterParams(state, REPORT_FILTER_SUPPORT.rep_performance)).toEqual({ from: "2026-12-01", to: "2026-12-02", owner: "p1" });
        expect(reportFiltersFromAddress("?tab=1")).toBeNull();
        expect([defaultReportFilters("counsellor_day_summary").range, defaultReportFilters("call_log").range]).toEqual(["TODAY", "LAST_30_DAYS"]);
    });
    it("every figure and row that opens records asks for a list the report has", () => {
        for (const key of CALL_REPORT_KEYS) {
            const view = presentReport(key, REAL[key]);
            const lists = new Map(callReportLists(key).map((item) => [item.list as string, item.shows.map(([value]) => value)]));
            const opened = view.figures.filter((figure) => figure.href);
            expect(opened.length, key).toBeGreaterThan(0);
            for (const figure of opened) { const { list, show } = params(figure.href!); expect(lists.get(list), `${key} ${figure.label}`).toContain(show); }
            for (const row of view.tables.flatMap((table) => table.rows)) if (row.href) expect(row.href, key).toContain(`/dashboard/reports/standard/${key}?`);
        }
        expect(chosenRecords("missed_calls", "calls", "connected")).toMatchObject({ chosen: { list: "missed" }, show: "all" });
        expect(chosenRecords("counsellor_day_summary", "callbacks", "missed")).toMatchObject({ chosen: { list: "callbacks" }, show: "missed" });
    });
    it("a figure with records is a link, and the records come after the tables", () => {
        const html = renderToStaticMarkup(createElement(ReportView, { view: presentReport("call_log", REAL.call_log) }, createElement("p", null, "RECORDS")));
        expect(html).toMatch(/<a [^>]*href="[^"]*list=calls&amp;show=connected"/);
        expect(html.lastIndexOf("</table>")).toBeLessThan(html.indexOf("RECORDS"));
    });
});

describe("plain words", () => {
    const words = (key: string, change: object = {}) => { const view = presentReport(key, { ...REAL[key], ...change }); return [view.method, ...view.notes, ...view.figures.flatMap((figure) => [figure.label, figure.hint ?? ""]), ...view.tables.flatMap((table) => table.columns.map((column) => column.label))].join("\n"); };
    it("calls it talk time only when every provider reports it", () => {
        expect(words("counsellor_day_summary", { talkTimeOnly: true })).toContain("Talk time");
        const mixed = words("counsellor_day_summary", { talkTimeOnly: false });
        expect(mixed).toContain("Call length");
        expect(mixed).toContain("can include ringing");
    });
    it("states what the CRM doesn't know", () => {
        expect(words("counsellor_day_summary")).toContain("doesn't keep when someone was online or on a break");
        expect(words("call_disposition_gaps")).toContain("personal phone outside click-to-call");
        for (const key of ["disposition_summary", "disposition_results"]) expect(words(key)).not.toMatch(/\b(good|bad|positive|negative) outcome/i);
    });
});

describe("files and the daily email", () => {
    it("a file is made with the same choices as the page", () => {
        const query = new URLSearchParams({ model: "LINEAR", from: "2026-12-01", to: "2026-12-23", owner: "me", team: "t1", direction: "INBOUND" }).toString();
        expect(reportExportRequest("attribution_explorer", query)).toEqual({ reportKind: "INBUILT", reportKey: "attribution_explorer", reportFilters: { model: "LINEAR", from: "2026-12-01", to: "2026-12-23", owner: "me", team: "t1", direction: "INBOUND" } });
        expect(reportExportRequest("forecast", "").reportFilters).toEqual({});
    });
    it("the first email goes out the next time the clock shows the chosen time in the workspace", () => {
        const now = new Date("2026-12-23T04:00:00Z"); // 09:30 in India
        vi.useFakeTimers({ now });
        try {
            expect(new Date(nextDailyRun("10:00", now)!).toISOString()).toBe("2026-12-23T04:30:00.000Z");
            expect(new Date(nextDailyRun("08:00", now)!).toISOString()).toBe("2026-12-24T02:30:00.000Z");
            expect(nextDailyRun("", now)).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});
