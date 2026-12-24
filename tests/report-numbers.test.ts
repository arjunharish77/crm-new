import { describe, expect, it } from "vitest";
import { calculateFormDropOffReport, calculateLeadSourceRoiReport, calculateRepPerformanceReport, calculateSlaResponseBreachReport } from "@/lib/server/inbuilt-reports";
import { activityKind } from "@/lib/server/reports/activity-kinds";
import { groupDealResults, type ReportDeal, type ReportLead } from "@/lib/server/reports/deals";
import { createResponseClock, measureFirstResponses, parseWorkingHours } from "@/lib/server/reports/first-response";
import { bucketsBetween, comparisonRanges, reportPeriod, workspaceDay } from "@/lib/server/reports/period";
import { calculateStageFunnel } from "@/lib/server/reports/stage-funnel";
import { formatReportValue } from "@/lib/report-format";
import { presentReport } from "@/lib/report-presentation";
import { widgetTotal } from "@/lib/server/widget-metrics";

// UI review of 23 Dec 2026, findings R1-R12: how each report number is defined.
const NOW = new Date("2026-07-07T12:00:00.000Z");
const lead = (id: string, over: Partial<ReportLead> = {}): ReportLead => ({ id, name: null, source: "Website", ownerId: "rep-1", createdAt: "2026-07-01T09:00:00.000Z", ...over });
const deal = (id: string, over: Partial<ReportDeal> = {}): ReportDeal => ({
  id, leadId: null, ownerId: "rep-1", source: "Website", amount: 100, isWon: false, isClosed: false, createdInPeriod: true, closedInPeriod: false, ...over,
});
const users = [{ id: "rep-1", name: "Rep One" }];

describe("R1: what counts as a call", () => {
  it("goes by the system key, and by the exact old names only when there is no key", () => {
    expect(activityKind({ systemKey: "CALL", name: "Telephone" })).toBe("CALL");
    expect(activityKind({ systemKey: "CALL_DISPOSITION", name: "Call Disposition" })).toBe("DISPOSITION");
    expect(activityKind({ systemKey: "VOICE_BOT", name: "Voice bot call" })).toBe("BOT_CALL");
    expect(activityKind({ systemKey: null, name: "Call Disposition" })).toBe("DISPOSITION");
    expect(activityKind({ systemKey: null, name: "Conference call notes" })).toBe("OTHER");
  });

  it("counts a call and its disposition as one call and one disposition in Rep Performance", () => {
    const activity = { createdBy: "rep-1", createdAt: NOW, typeName: "" };
    const report = calculateRepPerformanceReport([], [], [{ ...activity, kind: "CALL" }, { ...activity, kind: "DISPOSITION" }], users, NOW);
    expect(report.rows[0]).toMatchObject({ activitiesCreated: 2, callsCreated: 1, dispositions: 1 });
  });
});

describe("R2, R3, R5: opportunities, wins and conversion", () => {
  it("counts a win in the period it closed, also when its lead is older", () => {
    const report = calculateLeadSourceRoiReport([], [deal("d1", { leadId: "old", isWon: true, isClosed: true, createdInPeriod: false, closedInPeriod: true })], NOW);
    expect(report.rows).toEqual([expect.objectContaining({ source: "Website", leads: 0, opportunities: 0, wonOpportunities: 1, wonValue: 100, wonConversionRate: null })]);
  });

  it("never converts more than 100%: three won deals of one lead are one converted lead", () => {
    const won = { leadId: "l1", isWon: true, isClosed: true, closedInPeriod: true };
    const report = calculateRepPerformanceReport([lead("l1"), lead("l2")], [deal("a", won), deal("b", won), deal("c", won)], [], users, NOW);
    expect(report.rows[0]).toMatchObject({ leadsOwned: 2, convertedLeads: 1, wonOpportunities: 3, conversionRate: 0.5 });
  });

  it("keeps won and lost deals out of the pipeline value", () => {
    const groups = groupDealResults([], [
      deal("open", { amount: 10 }),
      deal("won", { amount: 20, isWon: true, isClosed: true, closedInPeriod: true }),
      deal("lost", { amount: 40, isClosed: true, closedInPeriod: true }),
    ], () => "all", () => "all");
    expect(groups.get("all")).toMatchObject({ opportunities: 3, pipelineValue: 10, wonValue: 20, wonOpportunities: 1, lostOpportunities: 1 });
  });

  it("has no spend or return columns when no spend is recorded (R11)", () => {
    const report = calculateLeadSourceRoiReport([lead("l1")], [], NOW);
    expect(report.spendAvailable).toBe(false);
    expect(report.rows[0]).not.toHaveProperty("spend");
    expect(report.rows[0]).not.toHaveProperty("roi");
  });
});

describe("R4: the stage funnel", () => {
  const stage = (id: string, type: string, name: string, order: number, over = {}) => ({ id, opportunityTypeId: type, name, order, isWon: false, isClosed: false, ...over });
  const stages = [
    stage("a1", "A", "New", 0), stage("a2", "A", "Demo", 1), stage("a3", "A", "Won", 2, { isWon: true, isClosed: true }), stage("a4", "A", "Lost", 3, { isClosed: true }),
    stage("b1", "B", "New", 0), stage("b2", "B", "Won", 1, { isWon: true, isClosed: true }),
  ];

  it("counts who reached each stage and shows same-named stages once", () => {
    const deals = [
      { id: "1", stageId: "a3", opportunityTypeId: "A", amount: 100 },
      { id: "2", stageId: "a4", opportunityTypeId: "A", amount: 50 },
      { id: "3", stageId: "b1", opportunityTypeId: "B", amount: 10 },
    ];
    const history = [{ opportunityId: "2", fromStageId: "a1", toStageId: "a2" }, { opportunityId: "2", fromStageId: "a2", toStageId: "a4" }];
    const funnel = calculateStageFunnel(deals, stages, history);
    const row = (name: string) => funnel.rows.find((entry) => entry.stage === name)!;
    expect(funnel.rows.filter((entry) => entry.stage === "New")).toHaveLength(1);
    expect(row("New")).toMatchObject({ count: 1, reached: 3, conversionFromFirst: 1 });
    expect(row("Demo").reached).toBe(2); // the won deal passed it, the lost one was in it
    expect(row("Lost")).toMatchObject({ isLost: true, reached: 1 });
    expect(funnel).toMatchObject({ openValue: 10, wonValue: 100, lostValue: 50 });
    for (const entry of funnel.rows) expect(entry.conversionFromPrevious ?? 0).toBeLessThanOrEqual(1);
  });
});

describe("R6, R7, R8: periods and days", () => {
  it("compares the same elapsed time, and never past the end of a shorter month", () => {
    const july = comparisonRanges("THIS_MONTH_VS_LAST", NOW, "Asia/Kolkata");
    expect(july.elapsedDays).toBe(7);
    expect(july.current.start.toISOString()).toBe("2026-06-30T18:30:00.000Z"); // 1 July in India
    expect(july.previous.end.toISOString()).toBe("2026-06-07T12:00:00.000Z");
    const march = comparisonRanges("THIS_MONTH_VS_LAST", new Date("2026-03-31T10:00:00.000Z"), "UTC");
    expect(march.previous.end).toEqual(march.current.start);
  });

  it("uses the workspace's day and fills in empty ones", () => {
    expect(workspaceDay("2026-07-05T20:00:00.000Z", "Asia/Kolkata")).toBe("2026-07-06");
    expect(bucketsBetween("2026-07-01", "2026-07-15", "week").map((bucket) => bucket.start)).toEqual(["2026-06-28", "2026-07-05", "2026-07-12"]);
  });

  it("says when the chosen dates don't apply", () => {
    const filters = { from: "2026-07-01", to: null, ownerIds: ["x"], teamId: null };
    expect(reportPeriod(filters)).toMatchObject({ basis: "SELECTED_DATES", ignoredFilters: [] });
    expect(reportPeriod(filters, {})).toMatchObject({ basis: "ALL_TIME", note: expect.stringContaining("all time"), ignoredFilters: ["dates", "owner"] });
  });
});

describe("R9: first response in working hours", () => {
  const hours = parseWorkingHours({ days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }, "Asia/Kolkata")!;
  // Friday 3 July 17:00 to Monday 6 July 10:00, India.
  const [friday, monday] = ["2026-07-03T11:30:00.000Z", "2026-07-06T04:30:00.000Z"];

  it("counts only working time, over a weekend and over months", () => {
    const minutes = createResponseClock();
    expect(minutes(friday, monday, hours)).toBe(120);
    expect(minutes(friday, monday, null)).toBe(65 * 60);
    expect(minutes("2026-01-05T03:30:00.000Z", "2026-07-06T03:30:00.000Z", hours)).toBe(26 * 5 * 9 * 60);
    expect(parseWorkingHours({}, "UTC")).toBeNull();
  });

  it("measures by the owner's team hours, says which basis was used, and counts waiting leads as breaches", () => {
    const leads = [lead("answered", { createdAt: friday }), lead("waiting", { createdAt: "2026-06-01T04:30:00.000Z" })];
    const data = { responses: new Map([["answered", { at: monday, kind: "CALL" as const }]]), hoursByUser: new Map([["rep-1", hours]]) };
    expect(measureFirstResponses(leads, data, NOW).info.basis).toBe("WORKING_HOURS");
    const report = calculateSlaResponseBreachReport(leads, [], users, 4, NOW, data);
    expect(report.rows[0]).toMatchObject({ respondedLeads: 1, pendingLeads: 1, responseBreaches: 1, avgFirstResponseMinutes: 120 });
  });
});

describe("R12: form drop-off", () => {
  it("leaves submissions without visit data out of the completion rate and says how many there were", () => {
    const visits = ["s1", "s2", "s3", "s4"].map((sessionId) => ({ formId: "f1", sessionId, tabId: "tab_1", tabIndex: 0 }));
    const report = calculateFormDropOffReport([{ id: "f1", name: "Apply" }], visits, [{ formId: "f1", count: 50, withProgress: 2 }], NOW);
    expect(report.totals).toMatchObject({ totalSessions: 4, totalSubmissions: 50, submissionsWithProgress: 2, submissionsWithoutProgress: 48 });
    expect(report.forms[0].completionRate).toBe(0.5);
  });
});

// Review 24 Dec 2026: the Rep performance tile weighted each person's average by the leads they own.
describe("one average first response on the report, its widget and Counsellor performance", () => {
  it("weights each person's average by the leads they answered: 85 minutes, not 55", () => {
    const created = "2026-07-06T04:00:00.000Z";
    const after = (minutes: number) => new Date(new Date(created).getTime() + minutes * 60_000).toISOString();
    // A answered 2 of 10 leads after 10 minutes each; B answered all 10 after 100 minutes each.
    const leads = [...Array.from({ length: 10 }, (_, index) => lead(`a${index}`, { ownerId: "a", createdAt: created })), ...Array.from({ length: 10 }, (_, index) => lead(`b${index}`, { ownerId: "b", createdAt: created }))];
    const responses = new Map<string, { at: string; kind: "CALL" }>([["a0", { at: after(10), kind: "CALL" }], ["a1", { at: after(10), kind: "CALL" }], ...leads.filter((item) => item.ownerId === "b").map((item): [string, { at: string; kind: "CALL" }] => [item.id, { at: after(100), kind: "CALL" }])]);
    const data = { responses, hoursByUser: new Map() };
    const report = calculateRepPerformanceReport(leads, [], [], [{ id: "a", name: "A" }, { id: "b", name: "B" }], NOW, data);
    expect(report.rows.map((row) => [row.repId, row.leadsOwned, row.respondedLeads, row.avgFirstResponseMinutes]).sort()).toEqual([["a", 10, 2, 10], ["b", 10, 10, 100]]);

    const tile = presentReport("rep_performance", report).figures.find((figure) => figure.label === "Average first response")!;
    expect(tile.value).toBe(formatReportValue(85, "minutes"));
    expect(tile.value).not.toBe(formatReportValue(55, "minutes"));
    expect(widgetTotal("rep_performance", report.rows, "avgFirstResponseMinutes")).toBe(85);
    // Counsellor performance averages the answered leads themselves (reports/calls/reports.ts).
    const answered = [...measureFirstResponses(leads, data, NOW).waits.values()].filter((wait) => wait.responded);
    expect(answered.reduce((total, wait) => total + wait.minutes, 0) / answered.length).toBe(85);
  });

  it("has no average when nobody answered a lead", () => {
    const report = calculateRepPerformanceReport([lead("waiting")], [], [], users, NOW, { responses: new Map(), hoursByUser: new Map() });
    expect(presentReport("rep_performance", report).figures.find((figure) => figure.label === "Average first response")!.value).toBe(formatReportValue(null, "minutes"));
  });
});
