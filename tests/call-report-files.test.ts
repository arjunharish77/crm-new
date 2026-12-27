import { beforeEach, describe, expect, it, vi } from "vitest";

// Review 24 Dec 2026. Files made from the call and disposition records:
//   - the whole Call log and Disposition log wait for the same export approval as their drill-down;
//   - a file stops at 25,000 rows, reads at most one more, and says that it was cut.
const db = vi.hoisted(() => {
  const [query, queryOne, execute] = [vi.fn(), vi.fn(), vi.fn()];
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (value: unknown) => value };
});
const mocks = vi.hoisted(() => ({ total: 0, readRecords: vi.fn(), tx: vi.fn(), write: vi.fn(), owner: vi.fn(), enqueue: vi.fn(), rate: vi.fn() }));

vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, work: (tx: { query: typeof mocks.tx }) => unknown) => work({ query: mocks.tx }) }));
vi.mock("@/lib/storage/file-storage", () => ({ writePrivateFile: mocks.write, readPrivateFile: vi.fn(), deletePrivateFile: vi.fn() }));
vi.mock("@/lib/server/job-queue", () => ({ enqueueExportJob: mocks.enqueue }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: mocks.owner }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), exportCustomReportFileForTenant: vi.fn(), exportFormSubmissionsForTenant: vi.fn(), getCustomReportForTenant: vi.fn() }));
vi.mock("@/lib/server/partner-invoices", () => ({ generateCycleFinanceCsv: vi.fn() }));
vi.mock("@/lib/server/inbuilt-reports", () => ({}));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<typeof import("@/lib/server/rate-limit")>()), checkRateLimitWithAlert: mocks.rate }));
vi.mock("@/lib/server/entitlements", async (original) => ({ ...(await original<typeof import("@/lib/server/entitlements")>()), assertFeatureEnabled: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/module-entitlements", async (original) => ({ ...(await original<typeof import("@/lib/server/module-entitlements")>()), assertTenantModule: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/date-format", async (original) => ({ ...(await original<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));
vi.mock("@/lib/server/reports/calls/query", async (original) => ({
  ...(await original<typeof import("@/lib/server/reports/calls/query")>()),
  loadCallEnv: async (user: unknown, _key: unknown, filters: unknown, now = new Date()) => ({ user, tenantId: "t", filters, ignored: [], timeZone: "Asia/Kolkata", now, today: "2026-12-24", settings: { goodConversationSeconds: 60, callbackMinutes: 30, firstResponseMinutes: 120 }, stages: [], people: null, manager: true, sourceHidden: false }),
}));
vi.mock("@/lib/server/reports/calls/reports", () => ({
  CALL_REPORT_BUILDERS: new Proxy({}, { get: () => async () => ({ totals: { calls: mocks.total, dispositions: mocks.total }, people: [], teams: [], days: [] }) }),
  typeNames: async () => new Map(), outcomeNames: async () => new Map(),
}));
vi.mock("@/lib/server/reports/calls/records", async (original) => ({ ...(await original<typeof import("@/lib/server/reports/calls/records")>()), readRecords: mocks.readRecords }));

import { EXPORT_ROW_LIMIT, exportCutNote } from "@/lib/export-labels";
import { createExportRequestForUser, processExportRequest, sensitiveColumnsForExport } from "@/lib/server/exports";
import { reportExportSheets } from "@/lib/server/report-export";
import { getCallRecordsForFile, getCallReportForFile } from "@/lib/server/reports/calls";

const admin: any = { id: "admin", tenantId: "t", isTenantAdmin: true };
const rules = (...list: Array<[module: string, field: string]>) => db.query.mockImplementation(async (sql: string) => (String(sql).includes('"ExportSensitiveFieldRule"') ? list.map(([moduleName, fieldKey]) => ({ moduleName, fieldKey })) : []));
const inbuilt = (reportKey: string, reportFilters?: Record<string, string>) => ({ reportKind: "INBUILT", reportKey, ...(reportFilters ? { reportFilters } : {}) });

beforeEach(() => {
  for (const mock of [db.query, db.queryOne, db.execute, mocks.tx, mocks.write, mocks.owner, mocks.enqueue, mocks.rate, mocks.readRecords]) mock.mockReset();
  db.query.mockResolvedValue([]);
  db.execute.mockResolvedValue(1);
  mocks.rate.mockResolvedValue({ allowed: true });
  mocks.tx.mockResolvedValue({ rows: [] });
  mocks.write.mockImplementation(async (storageKey: string, body: Buffer) => ({ driver: "local", bucket: "exports", storageKey, contentType: "text/csv", byteSize: body.length, checksum: "x" }));
  // As the database would: at most the rows asked for.
  mocks.readRecords.mockImplementation(async (_env: unknown, list: string, show: string, page: number, pageSize: number) => ({
    list, show, page, pageSize, total: mocks.total, columns: [{ key: "lead", label: "Lead", type: "text" }, { key: "number", label: "Number", type: "text" }],
    rows: Array.from({ length: Math.min(mocks.total, pageSize) }, (_, index) => ({ id: `r${index}`, cells: { lead: `Lead ${index}`, number: "+919800000000" } })),
  }));
});

describe("export approval for the call and disposition logs", () => {
  it("the whole Call log and Disposition log need the approval their drill-down needs", async () => {
    rules(["LEADS", "phone"]);
    const drillDown = await sensitiveColumnsForExport("t", "REPORTS", inbuilt("call_attempts", { records: "1" }));
    expect(drillDown).toEqual(["phone"]);
    for (const key of ["call_log", "disposition_log"]) {
      expect(await sensitiveColumnsForExport("t", "REPORTS", inbuilt(key, { from: "2026-12-01", to: "2026-12-24" })), key).toEqual(drillDown);
      expect(await sensitiveColumnsForExport("t", "REPORTS", inbuilt(key)), key).toEqual(drillDown);
    }
    rules(["LEADS", "Name"]);
    expect(await sensitiveColumnsForExport("t", "REPORTS", inbuilt("call_log"))).toEqual(["Name"]);
  });

  it("a file of opportunities needs the approval an admin set for the name, phone and email of leads", async () => {
    // The database gives the opportunities' own rules and those two of the leads.
    db.query.mockImplementation(async (sql: string) => (String(sql).includes('"ExportSensitiveFieldRule"') ? [{ fieldKey: "phone" }] : []));
    expect(await sensitiveColumnsForExport("t", "OPPORTUNITIES")).toEqual(["phone"]);
    const [sql] = db.query.mock.calls.find(([text]) => String(text).includes('"ExportSensitiveFieldRule"'))!;
    expect(sql).toContain(`"moduleName" = 'LEADS' and lower("fieldKey") in ('name', 'phone', 'email')`);
  });

  it("reports that list no lead, and rules about other lead fields, are as before", async () => {
    rules(["LEADS", "phone"]);
    for (const key of ["counsellor_day_summary", "rep_performance", "disposition_summary"]) expect(await sensitiveColumnsForExport("t", "REPORTS", inbuilt(key, { from: "2026-12-01" })), key).toEqual([]);
    rules(["LEADS", "company"], ["REPORTS", "anything"]);
    expect(await sensitiveColumnsForExport("t", "REPORTS", inbuilt("call_log"))).toEqual(["anything"]);
  });

  it("a Call log file waits for approval and isn't queued, also when a schedule asks for it", async () => {
    rules(["LEADS", "phone"]);
    db.queryOne.mockResolvedValue({ id: "e1", status: "PENDING_APPROVAL" });
    // What a scheduled file sends (report-schedules-postgres.ts createDelivery): the report and its dates.
    for (const filters of [inbuilt("call_log", { from: "2026-12-23", to: "2026-12-23" }), inbuilt("disposition_log")]) {
      db.execute.mockClear();
      await createExportRequestForUser(admin, { moduleName: "REPORTS", filters, exportType: "CSV" });
      const saved = db.execute.mock.calls.find(([sql]) => String(sql).includes('insert into "ExportRequest"'))!;
      expect(saved[1][5]).toBe("PENDING_APPROVAL");
      expect(JSON.parse(saved[1][8]).sensitiveColumns).toEqual(["phone"]);
    }
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});

describe("a file of call records holds 25,000 rows", () => {
  const params = (text = "") => new URLSearchParams(text);

  it("reads one row more than a file holds, once, and says when it was cut", async () => {
    mocks.total = 30_000;
    const cutFile = await getCallRecordsForFile(admin, "call_log", params("list=calls&show=connected"));
    expect(mocks.readRecords).toHaveBeenCalledTimes(1);
    expect(mocks.readRecords.mock.calls[0].slice(1)).toEqual(["calls", "connected", 1, EXPORT_ROW_LIMIT + 1]);
    expect(cutFile.rows).toHaveLength(EXPORT_ROW_LIMIT);
    expect(cutFile.cut).toEqual({ kind: "rows", most: EXPORT_ROW_LIMIT });

    for (const total of [3, EXPORT_ROW_LIMIT]) {
      mocks.total = total;
      const whole = await getCallRecordsForFile(admin, "disposition_log", params());
      expect([whole.rows.length, whole.cut]).toEqual([total, null]);
    }
  });

  it("the whole log's file is cut the same way", async () => {
    mocks.total = EXPORT_ROW_LIMIT + 500;
    const report: any = await getCallReportForFile(admin, "call_log", params("from=2026-01-01&to=2026-12-24"));
    expect(report.records.rows).toHaveLength(EXPORT_ROW_LIMIT);
    for (const chosen of [{ from: "2026-01-01" }, { from: "2026-01-01", records: "1" }]) {
      const file = await reportExportSheets(admin, "call_log", chosen, "Asia/Kolkata", "data");
      expect(file.cut).toEqual({ kind: "rows", most: EXPORT_ROW_LIMIT });
      expect(Math.max(...file.sheets.map((sheet) => sheet.rows.length))).toBe(EXPORT_ROW_LIMIT);
    }
    mocks.total = 10;
    expect((await reportExportSheets(admin, "call_log", {}, "Asia/Kolkata", "data")).cut).toBeNull();
    // A report without records has nothing to cut.
    expect((await reportExportSheets(admin, "counsellor_day_summary", {}, "Asia/Kolkata", "data")).cut).toBeNull();
  });

  it("the finished export says so in its name, its notification and on the Exports page", async () => {
    mocks.total = 26_000;
    const request = { id: "e1", tenantId: "t", userId: "admin", moduleName: "REPORTS", exportType: "CSV", status: "QUEUED", attempts: 0, filters: inbuilt("call_log", { records: "1", list: "calls", show: "all" }), columns: [], metadata: { exportType: "CSV" } };
    db.queryOne.mockResolvedValueOnce(request).mockResolvedValueOnce({ ...request, status: "RUNNING", attempts: 1 }).mockResolvedValue({ ...request, status: "COMPLETED" });
    mocks.owner.mockResolvedValue(admin);

    await processExportRequest("e1");

    expect(String(mocks.write.mock.calls[0][0])).toContain(`-first-${EXPORT_ROW_LIMIT}-rows-`);
    const completed = mocks.tx.mock.calls.find(([sql]) => String(sql).includes("status = 'COMPLETED'"))!;
    expect(completed[1][0]).toBe(EXPORT_ROW_LIMIT);
    expect(completed[1][5].cut).toEqual({ kind: "rows", most: EXPORT_ROW_LIMIT });
    const notified = mocks.tx.mock.calls.find(([sql]) => String(sql).includes('insert into "Notification"'))!;
    expect(notified[1][4]).toContain(exportCutNote({ kind: "rows", most: EXPORT_ROW_LIMIT }));
  });
});
