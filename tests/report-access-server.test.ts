import { beforeEach, describe, expect, it, vi } from "vitest";

// Q4 (23 Dec 2026): the server decides who gets which built-in report, on every path to it.
const db = vi.hoisted(() => {
  const query = vi.fn(async (_sql: string, _values?: unknown[]): Promise<any[]> => []);
  const queryOne = vi.fn(async (_sql: string, _values?: unknown[]): Promise<any> => null);
  const execute = vi.fn(async () => undefined);
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
vi.mock("@/lib/db/query", () => db);
// The first-response query runs in a transaction of its own; it goes through the mocked query above.
vi.mock("@/lib/db/transaction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/transaction")>()),
  withTransaction: async (_user: unknown, run: (tx: unknown) => Promise<unknown>) => run({ query: async () => ({ rows: [], rowCount: 0 }) }),
}));
vi.mock("@/lib/server/entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/entitlements")>()),
  assertFeatureEnabled: vi.fn(async () => undefined),
  isFeatureEnabledForTenant: vi.fn(async () => true),
}));
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);

import * as reports from "@/lib/server/inbuilt-reports";
import { createReportScheduleForTenant, updateReportScheduleForTenant } from "@/lib/repositories/report-schedules-postgres";
import { scopedRecordsSql, NO_REPORT_FILTERS } from "@/lib/server/report-scope";
import { REPORT_ACCESS_MESSAGE } from "@/lib/server/reports/access";
import { visiblePeople } from "@/lib/server/reports/people";
import { getCallReportForTenant } from "@/lib/server/reports/calls";
import { NO_CALL_FILTERS } from "@/lib/server/reports/calls/query";
import { openInbuiltReports } from "@/lib/report-catalog";

const viewer = (id: string, permissions: Record<string, unknown>) => ({ id, email: `${id}@example.com`, tenantId: "tenant-1", teamId: "team-1", role: { permissions } });
const counsellor = viewer("counsellor", { recordAccess: "OWN", modules: { reports: "read" } });
const manager = viewer("manager", { recordAccess: "TEAM", modules: { reports: "read" } });
const leader = viewer("leader", { recordAccess: "ALL", modules: { reports: "read" } });
const finance = viewer("finance", { recordAccess: "ALL", modules: { reports: "read", payouts: "read" } });

const FOR_EVERYONE = {
  stage: reports.getFunnelByStageReportForTenant, rep: reports.getRepPerformanceReportForTenant, sla: reports.getSlaResponseBreachReportForTenant,
  tasks: reports.getTaskSlaPerformanceReportForTenant, cases: reports.getCaseAnalyticsReportForTenant,
  trends: reports.getActivityCallVolumeTrendReportForTenant, calls: reports.getTelephonyCallPerformanceReportForTenant,
};
const FOR_MANAGERS = {
  source: reports.getFunnelBySourceCampaignReportForTenant, period: reports.getPeriodComparisonReportForTenant, fairness: reports.getDistributionFairnessReportForTenant,
  quality: reports.getDataQualityReportForTenant, forecast: reports.getForecastReportForTenant, anomaly: reports.getAnomalyDetectionReportForTenant,
  explorer: reports.getFunnelExplorerForTenant, cohort: reports.getCohortReportForTenant, reassignment: reports.getReassignmentImpactReportForTenant,
};
const run = (report: unknown, user: unknown) => (report as (user: unknown) => Promise<unknown>)(user);

beforeEach(() => {
  db.query.mockReset().mockResolvedValue([]);
  db.queryOne.mockReset().mockResolvedValue(null);
});

describe("built-in reports", () => {
  it.each(Object.entries(FOR_EVERYONE))("%s is open to a counsellor", async (_name, report) => {
    await expect(run(report, counsellor)).resolves.toHaveProperty("period");
  });

  it.each(Object.entries(FOR_MANAGERS))("%s is for managers, and refused before anything is read", async (_name, report) => {
    await expect(run(report, counsellor)).rejects.toThrow("REPORT_ACCESS_DENIED");
    expect(db.query).not.toHaveBeenCalled();
    await expect(run(report, manager)).resolves.toHaveProperty("period");
  });

  it("are closed to somebody who may not see the field they are made of", async () => {
    const without = (rules: object) => ({ ...leader, permissionTemplates: [{ permissions: { fieldPermissions: rules } }] });
    for (const rules of [{ opportunity: { stageId: "hidden" } }, { "opportunity:type-1": { stageId: "hidden" } }]) {
      for (const report of [FOR_EVERYONE.stage, FOR_MANAGERS.explorer, FOR_MANAGERS.cohort]) await expect(run(report, without(rules))).rejects.toThrow("REPORT_ACCESS_DENIED");
      await expect(run(FOR_EVERYONE.rep, without(rules))).resolves.toHaveProperty("period");
    }
    await expect(createReportScheduleForTenant(without({ opportunity: { stageId: "hidden" } }), { reportKey: "funnel_explorer" })).rejects.toThrow("REPORT_ACCESS_DENIED");
    const noStatus = without({ lead: { status: "hidden" } });
    expect(openInbuiltReports(noStatus).map((report) => report.value)).not.toContain("lead_coverage");
    await expect(getCallReportForTenant(noStatus as never, "lead_coverage", NO_CALL_FILTERS)).rejects.toThrow("REPORT_ACCESS_DENIED");
    await expect(run(FOR_EVERYONE.stage, noStatus)).resolves.toHaveProperty("period");
  });

  it("keeps money for payouts access, and ROI and the scorecard for roles that see all records", async () => {
    await expect(reports.getCommissionPayoutSummaryReportForTenant(leader)).rejects.toThrow("REPORT_ACCESS_DENIED");
    await expect(reports.getCommissionPayoutSummaryReportForTenant(finance)).resolves.toHaveProperty("totals");
    for (const report of [reports.getLeadSourceRoiReportForTenant, reports.getCampaignRoiReportForTenant, reports.getExecutiveScorecardReportForTenant]) {
      await expect(run(report, manager)).rejects.toThrow("REPORT_ACCESS_DENIED");
      await expect(run(report, leader)).resolves.toHaveProperty("period");
    }
  });

  it("leaves payout figures out of the forecast, unusual days and the scorecard without payouts access", async () => {
    const domains = async (user: any) => [...(await reports.getForecastReportForTenant(user)).domains, ...(await reports.getAnomalyDetectionReportForTenant(user)).domains].map((entry) => entry.domain);
    const sections = async (user: any) => (await reports.getExecutiveScorecardReportForTenant(user)).sections.map((entry) => entry.key);
    const seen = await domains(leader);
    expect(seen).not.toContain("PARTNER_PAYOUT_PROJECTION");
    expect(seen).not.toContain("PAYOUT_AMOUNT");
    expect(await sections(leader)).not.toContain("payout_exposure");
    expect(db.query.mock.calls.some(([sql]) => sql.includes("CommissionLedger"))).toBe(false);
    expect(await domains(finance)).toEqual(expect.arrayContaining(["PARTNER_PAYOUT_PROJECTION", "PAYOUT_AMOUNT"]));
    expect(await sections(finance)).toEqual(expect.arrayContaining(["partner_performance", "payout_exposure"]));
  });

  it("offers no score bands while model scoring is off (M-3)", async () => {
    expect(reports.availableCohortDimensions()).not.toContain("SCORE_BAND");
    expect(reports.availableLeadComparisonDimensions()).not.toContain("SCORE_BAND");
    expect((await reports.getAnomalyDetectionReportForTenant(leader)).domains.map((entry) => entry.domain)).not.toContain("SCORING_DRIFT");
    await expect(reports.getCohortReportForTenant(leader, "month", "SCORE_BAND")).rejects.toThrow("Unsupported cohort dimension");
  });

  it("still works for the background worker, which has no role", async () => {
    await expect(reports.getDataQualityReportForTenant({ id: "system", tenantId: "tenant-1" })).resolves.toHaveProperty("totals");
    const cases = await scopedRecordsSql({ id: "system", tenantId: "tenant-1" }, "case", NO_REPORT_FILTERS, "id");
    expect(cases.sql).toBe('select id from "Case" where "tenantId" = $1');
  });

  it("counts only cases the person can open (Q1)", async () => {
    const cases = await scopedRecordsSql(counsellor, "case", NO_REPORT_FILTERS, "id");
    expect(cases.sql).toContain("CaseQueueMembership");
    expect(cases.values).toContain("counsellor");
  });

  it("shows a counsellor only their own performance row", async () => {
    db.query.mockImplementation(async (sql: string) =>
      sql.includes('select id, name, source, "ownerId", "createdAt" from "Lead"')
        ? ["counsellor", "colleague"].map((ownerId) => ({ id: `lead-${ownerId}`, name: null, source: null, ownerId, createdAt: new Date() }))
        : []);
    expect((await reports.getRepPerformanceReportForTenant(counsellor)).rows.map((row) => row.repId)).toEqual(["counsellor"]);
  });
});

// Owner decision, 23 Dec 2026: a manager also sees the people below them, at every level, whatever
// their role's record access. The SQL itself (second level, a loop of managers) runs against a real
// database in scripts/report-scope-smoke.ts.
describe("the reporting line", () => {
  const lead = { ...viewer("lead", { recordAccess: "OWN", modules: { reports: "read" } }), teamId: null, hasReports: true };

  it("makes someone with reports a manager, at their desk and in their schedules", async () => {
    await expect(reports.getPeriodComparisonReportForTenant(lead)).resolves.toHaveProperty("period");
    await expect(reports.getPeriodComparisonReportForTenant({ ...lead, hasReports: false })).rejects.toThrow("REPORT_ACCESS_DENIED");
    await expect(reports.getLeadSourceRoiReportForTenant(lead)).rejects.toThrow("REPORT_ACCESS_DENIED");
    db.queryOne.mockResolvedValue({ id: "s1" });
    await expect(createReportScheduleForTenant(lead, { reportKey: "period_comparison" })).resolves.toEqual({ id: "s1" });
  });

  it("keeps the rows of the people below them, not of other colleagues", async () => {
    db.query.mockImplementation(async (sql: string) => {
      if (sql.includes("reporting_line") && sql.startsWith('select id from "User"')) return [{ id: "lead" }, { id: "below" }, { id: "second-level" }];
      if (sql.includes('select id, name, source, "ownerId", "createdAt" from "Lead"'))
        return ["lead", "below", "second-level", "colleague"].map((ownerId) => ({ id: `lead-${ownerId}`, name: null, source: null, ownerId, createdAt: new Date() }));
      if (sql.includes('from "AssignmentLog"')) return ["below", "colleague"].map((id) => ({ entityType: "LEAD", entityId: `lead-${id}`, assignedToId: id, assignedAt: new Date() }));
      return [];
    });
    expect((await reports.getRepPerformanceReportForTenant(lead)).rows.map((row) => row.repId).sort()).toEqual(["below", "lead", "second-level"]);
  });

  it("counts the calls of the people below them, for own and team access, but not for a partner", async () => {
    // The database answers who is below them, at every level (checked on real data, with someone
    // above, beside and in another workspace, in scripts/call-reports-smoke.ts). The calls are then
    // counted for exactly those people.
    const line = [{ id: "below" }, { id: "second-level" }];
    db.query.mockImplementation(async (sql: string) => (sql.includes("reporting_line") && sql.startsWith('select id from "User"') ? line : []));
    const callQuery = async (user: any) => {
      db.query.mockClear();
      await reports.getTelephonyCallPerformanceReportForTenant(user);
      const calls = db.query.mock.calls as Array<[string, unknown[]]>;
      const [sql, values] = calls.find(([text]) => text.includes('from "TelephonyCallLog"')) ?? ["", []];
      return { sql, people: values.find((value) => Array.isArray(value) && value.includes(user.id)), asked: calls.find(([text]) => text.startsWith('select id from "User"'))?.[0] ?? "" };
    };
    for (const user of [lead, manager]) {
      const { sql, people, asked } = await callQuery(user);
      expect(asked).toContain("with recursive reporting_line");
      expect(people).toEqual([user.id, "below", "second-level"]);
      expect(sql).toMatch(/"agentId" = any\(\$\d+/);
    }
    // Someone who sees everything isn't narrowed to a list of people.
    const all = await callQuery(leader);
    expect(all.sql).toContain('from "TelephonyCallLog"');
    expect([all.people, all.asked]).toEqual([undefined, ""]);
    db.query.mockClear();
    expect(await visiblePeople(viewer("p", { isPartnerRole: true }))).toEqual(new Set(["p"]));
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("routes", () => {
  it("answer 403 with a plain message", async () => {
    auth.requireCurrentUser.mockResolvedValue(counsellor);
    const routes = await Promise.all([
      import("@/app/api/reports/inbuilt/period-comparison/route"), import("@/app/api/reports/inbuilt/lead-source-roi/route"),
      import("@/app/api/reports/inbuilt/campaign-roi/route"), import("@/app/api/reports/inbuilt/commission-payout-summary/route"),
      import("@/app/api/reports/inbuilt/executive-scorecard/route"), import("@/app/api/reports/inbuilt/voice-bot-performance/route"),
    ]);
    for (const route of routes) {
      const response = await route.GET(new Request("http://localhost/api/reports"));
      expect(response.status).toBe(403);
      expect((await response.json()).message).toBe(REPORT_ACCESS_MESSAGE);
    }
  });

  it("answer 400 for a score band cohort while scoring is off", async () => {
    auth.requireCurrentUser.mockResolvedValue(leader);
    const { GET } = await import("@/app/api/reports/inbuilt/cohort-funnel-progression/route");
    expect((await GET(new Request("http://localhost/api/reports?dimension=SCORE_BAND"))).status).toBe(400);
  });
});

describe("schedules", () => {
  it("can't be created or switched to a report the person may not open", async () => {
    await expect(createReportScheduleForTenant(counsellor, { reportKey: "lead_source_roi" })).rejects.toThrow("REPORT_ACCESS_DENIED");
    // Dressing it up as a saved query doesn't help: a file export goes by the report key.
    await expect(createReportScheduleForTenant(counsellor, { reportKey: "lead_source_roi", queryDefinition: { root: "lead", fields: [] } })).rejects.toThrow("REPORT_ACCESS_DENIED");
    db.queryOne.mockResolvedValueOnce({ reportKey: "rep_performance", queryDefinition: null });
    await expect(updateReportScheduleForTenant(counsellor, "s1", { reportKey: "commission_payout_summary" })).rejects.toThrow("REPORT_ACCESS_DENIED");
    expect(db.queryOne.mock.calls.some(([sql]) => /insert into|update "/i.test(sql))).toBe(false);
  });

  it("can be created for allowed reports, and for saved reports, which have their own rules", async () => {
    db.queryOne.mockResolvedValue({ id: "s1" });
    for (const reportKey of ["rep_performance", "custom:abc", "email_delivery"]) {
      await expect(createReportScheduleForTenant(counsellor, { reportKey })).resolves.toEqual({ id: "s1" });
    }
  });
});
