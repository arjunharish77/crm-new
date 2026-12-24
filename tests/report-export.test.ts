import { beforeEach, describe, expect, it, vi } from "vitest";

const reports = vi.hoisted(() => new Map<string, ReturnType<typeof import("vitest").vi.fn>>());
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), rate: vi.fn(), enqueue: vi.fn(), email: vi.fn() }));
const loader = vi.hoisted(() => (name: string) => { if (!reports.has(name)) reports.set(name, vi.fn()); return reports.get(name)!; });
vi.mock("@/lib/server/inbuilt-reports", () => Object.fromEntries([
  "getFunnelByStageReportForTenant", "getFunnelBySourceCampaignReportForTenant", "getFunnelExplorerForTenant", "getCohortReportForTenant", "getPeriodComparisonReportForTenant", "getRepPerformanceReportForTenant",
  "getActivityCallVolumeTrendReportForTenant", "getMarketingAttributionSummaryReportForTenant", "getAttributionExplorerReportForTenant", "getCommissionPayoutSummaryReportForTenant", "listDataQualityScorecardHistoryForTenant",
].map((name) => [name, loader(name)])));
vi.mock("@/lib/server/comm-email-reports", () => ({ getEmailReportForTenant: db.email }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<typeof import("@/lib/db/query")>()), query: db.query, queryOne: db.queryOne, execute: db.execute }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<typeof import("@/lib/server/rate-limit")>()), checkRateLimitWithAlert: db.rate }));
vi.mock("@/lib/server/job-queue", () => ({ enqueueExportJob: db.enqueue }));
vi.mock("@/lib/server/entitlements", async (original) => ({ ...(await original<typeof import("@/lib/server/entitlements")>()), assertFeatureEnabled: vi.fn().mockResolvedValue(undefined) }));

import { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";
import type { ReportTable } from "@/lib/report-presentation";
import { createExportRequestForUser, exportAccessDenial, fetchExportRows, reportCsv, sheetsToXlsxBuffer } from "@/lib/server/exports";
import { serverError } from "@/lib/server/http";
import { EXPORTABLE_REPORTS, reportExportSheets, reportSheet } from "@/lib/server/report-export";

const admin: any = { id: "admin", tenantId: "t", isTenantAdmin: true };
const rep: any = { id: "rep", tenantId: "t", role: { permissions: { recordAccess: "OWN" } } };
const sheets = (key: string, chosen: object = {}) => reportExportSheets(admin, key, chosen, "Asia/Kolkata", "data");

beforeEach(() => {
  Object.values(db).forEach((mock) => mock.mockReset());
  db.query.mockResolvedValue([]); db.execute.mockResolvedValue(1); db.queryOne.mockResolvedValue({ id: "e1", status: "QUEUED" }); db.rate.mockResolvedValue({ allowed: true }); db.email.mockResolvedValue({ rows: [] });
  for (const mock of reports.values()) mock.mockReset().mockResolvedValue({ rows: [] });
});

describe("who may export a report", () => {
  const ask = (user: any, reportKey: string) => createExportRequestForUser(user, { moduleName: "REPORTS", filters: { reportKind: "INBUILT", reportKey } });

  it("refuses at once with a 403, before the export is counted or queued", async () => {
    for (const key of ["lead_source_roi", "forecast", "commission_payout_summary", "email_messages", "voice_bot_performance"]) {
      const error = await ask(rep, key).catch((caught) => caught);
      expect(error?.name, key).toBe("AccessDeniedError");
      expect(serverError("Failed", error).status, key).toBe(403);
    }
    expect(db.rate).not.toHaveBeenCalled();
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("queues a report the person can open", async () => {
    await expect(ask(rep, "rep_performance")).resolves.toMatchObject({ id: "e1" });
    expect(db.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("the file follows the choices on screen", () => {
  const last = (name: string) => reports.get(name)!.mock.lastCall!;
  const dates = { from: "2026-12-01", to: "2026-12-31", owner: "me", team: "team-1" };

  it("passes the credit rule, comparison, grouping, opportunity type, dates and people", async () => {
    await sheets("marketing_attribution_summary", { ...dates, model: "U_SHAPED" });
    expect(last("getMarketingAttributionSummaryReportForTenant").slice(1)).toEqual(["U_SHAPED", undefined, expect.objectContaining({ from: "2026-12-01", to: "2026-12-31", teamId: "team-1", ownerIds: ["admin"] })]);
    await sheets("attribution_explorer", { model: "LAST_TOUCH" });
    expect(last("getAttributionExplorerReportForTenant")[1]).toBe("LAST_TOUCH");
    await sheets("period_comparison", { preset: "THIS_WEEK_VS_LAST" });
    expect(last("getPeriodComparisonReportForTenant")[1]).toBe("THIS_WEEK_VS_LAST");
    await sheets("cohort_funnel_progression", { dimension: "OWNER" });
    expect(last("getCohortReportForTenant").slice(1, 3)).toEqual(["month", "OWNER"]);
    await sheets("funnel_explorer", { segment: "PARTNER" });
    expect(last("getFunnelExplorerForTenant")[1]).toBe("PARTNER");
    await sheets("activity_call_volume_trends", { grain: "week" });
    expect(last("getActivityCallVolumeTrendReportForTenant")[1]).toBe("week");
    await sheets("funnel_conversion_by_stage", { opportunityType: "type-9" });
    expect(last("getFunnelByStageReportForTenant")[2]).toBe("type-9");
    await sheets("commission_payout_summary", dates);
    expect(last("getCommissionPayoutSummaryReportForTenant")[1]).toMatchObject({ from: "2026-12-01", to: "2026-12-31" });
    await sheets("email_delivery", { from: "2026-12-01", groupBy: "provider", owner: "x" });
    expect(String(db.email.mock.lastCall![2])).toBe("from=2026-12-01&groupBy=provider");
  });

  it("uses the screen's own first choice when none, or an unknown one, was sent", async () => {
    await sheets("marketing_attribution_summary");
    expect(last("getMarketingAttributionSummaryReportForTenant")[1]).toBe("FIRST_TOUCH");
    await sheets("attribution_explorer", { model: "drop table" });
    expect(last("getAttributionExplorerReportForTenant")[1]).toBe("LINEAR");
  });

  it("covers every report in the library", () => {
    const missing = INBUILT_REPORT_OPTIONS.map((option) => option.value).filter((key) => !key.startsWith("email_") && !EXPORTABLE_REPORTS.includes(key));
    expect(missing).toEqual([]);
  });
});

describe("what the file looks like", () => {
  const table: ReportTable = {
    key: "k", title: "People", columns: [
      { key: "name", label: "Person", type: "text" }, { key: "status", label: "Status", type: "code" }, { key: "rate", label: "Won", type: "rate" }, { key: "wait", label: "First response", type: "minutes" },
      { key: "value", label: "Value", type: "money" }, { key: "at", label: "Last seen", type: "datetime" }, { key: "day", label: "Day", type: "date" },
    ],
    rows: [
      { id: "1", cells: { name: "Asha", status: "PENDING_APPROVAL", rate: 0.3333, wait: 12.345, value: 1200.5, at: "2026-12-09T21:00:00Z", day: "2026-12-09" } },
      { id: "2", cells: { name: "Bilal", status: null, rate: null, wait: "N/A", value: 0, at: null, day: null } },
    ],
  };

  it("readable headings with the unit, numbers as numbers, dates in the workspace's zone, gaps left empty", () => {
    const { rows } = reportSheet(table, "Asia/Dubai", "data");
    expect(rows[0]).toEqual({ Person: "Asha", Status: "Pending approval", "Won (%)": 33.3, "First response (minutes)": 12.35, Value: 1200.5, "Last seen": "10/12/2026, 01:00 AM", Day: "09/12/2026" });
    expect(rows[1]).toEqual({ Person: "Bilal", Status: null, "Won (%)": null, "First response (minutes)": "Not measured", Value: 0, "Last seen": null, Day: null });
  });

  it("a table of different measures says the unit in the cell", () => {
    const mixed: ReportTable = { key: "m", title: "Side by side", columns: [{ key: "measure", label: "Measure", type: "text" }, { key: "now", label: "Now", type: "count" }], rows: [{ id: "1", cells: { measure: "Leads", now: 5 } }, { id: "2", cells: { measure: "Win rate", now: 0.25 }, types: { now: "rate" } }] };
    expect(reportSheet(mixed, "Asia/Kolkata", "data").rows).toEqual([{ Measure: "Leads", Now: 5 }, { Measure: "Win rate", Now: "25%" }]);
  });

  it("two columns with one name both stay", () => {
    const twice: ReportTable = { key: "t", title: "T", columns: [{ key: "a", label: "Won", type: "count" }, { key: "b", label: "Won", type: "count" }], rows: [{ id: "1", cells: { a: 1, b: 2 } }] };
    expect(reportSheet(twice, "Asia/Kolkata", "data").rows).toEqual([{ Won: 1, "Won (2)": 2 }]);
  });

  it("a new report without its own layout is written from its rows, without ids", async () => {
    reports.get("getRepPerformanceReportForTenant")!.mockResolvedValue({ rows: [{ repId: "0d9b2c5e-0000-4000-8000-000000000000", repName: "Asha", leadsOwned: 3, conversionRate: 0.5 }] });
    const { title, sheets: found } = await sheets("rep_performance");
    expect(title).toBe("Rep performance");
    expect(found[0].rows[0]).toMatchObject({ Person: "Asha", Leads: 3 });
    expect(JSON.stringify(found)).not.toContain("0d9b2c5e");
  });

  it("CSV: one table is a plain file; several come under their names", () => {
    expect(reportCsv([{ title: "A", rows: [{ X: 1 }] }], "UTC")).toBe("X\n1");
    expect(reportCsv([{ title: "A", rows: [{ X: 1 }] }, { title: "=B", rows: [{ Y: "z" }] }], "UTC")).toBe(`A\nX\n1\n\n"'=B"\nY\nz`);
    expect(reportCsv([], "UTC")).toBe("");
  });

  it("Excel: a sheet for each table, with names Excel accepts", async () => {
    const long = "How long open cases have waited / by owner [all]";
    const buffer = await sheetsToXlsxBuffer([{ title: long, rows: [{ A: 1 }] }, { title: long, rows: [{ B: 2 }] }], "UTC");
    const ExcelJS = (await import("exceljs")).default;
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buffer as any);
    const names = book.worksheets.map((sheet) => sheet.name);
    expect(new Set(names).size).toBe(2);
    for (const name of names) { expect(name.length).toBeLessThanOrEqual(31); expect(name).not.toMatch(/[[\]:*?/\\]/); }
    expect(book.worksheets[1].getRow(2).getCell(1).value).toBe(2);
  });
});

describe("list files", () => {
  const filters = (field: string, value: unknown) => ({ urlFilters: JSON.stringify([{ logic: "AND", conditions: [{ field, operator: "equals", value }] }]) });
  const sqlOf = (from: string) => db.query.mock.calls.find(([sql]) => sql.includes(from))!;

  it("the audit log file holds only the chosen person's entries, and stays for admins", async () => {
    await fetchExportRows(admin, "AUDIT_LOGS", filters("userId", "person-1"));
    const [sql, values] = sqlOf('from "AuditLog" a');
    const place = values.indexOf("person-1") + 1;
    expect(place).toBeGreaterThan(0);
    expect(sql).toContain(`a."userId" = $${place}`);
    expect(exportAccessDenial(rep, "AUDIT_LOGS")).toBe("ADMIN_ONLY");
  });

  it("leads and opportunities use the lists' own filters, so an outcome or team no longer widens the file", async () => {
    await fetchExportRows(admin, "OPPORTUNITIES", filters("stageCategory", "WON"));
    const [sql, values] = sqlOf('from "Opportunity" o');
    expect(sql).toMatch(/o\.id in \(select id from "Opportunity" where/);
    expect(sql).toContain(`= $${values.indexOf("WON") + 1}`);
    db.query.mockClear();
    await fetchExportRows(admin, "LEADS", filters("ownerTeamId", "team-1"));
    const [leadSql, leadValues] = sqlOf('from "Lead" l');
    expect(leadSql).toMatch(/l\.id in \(select id from "Lead" where/);
    expect(leadSql).toContain(`= $${leadValues.indexOf("team-1") + 1}`);
  });
});
