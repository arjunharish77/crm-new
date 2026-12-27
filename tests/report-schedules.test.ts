import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  // Claims (round-2 plan B11) go through queryOneAsSystem; they succeed unless a test says otherwise.
  const claim = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: claim, executeAsSystem: execute, claim };
});
const entitlementsMocks = vi.hoisted(() => ({
  assertFeatureEnabled: vi.fn().mockResolvedValue(undefined),
  isFeatureEnabledForTenant: vi.fn().mockResolvedValue(true),
}));
const exportsMocks = vi.hoisted(() => ({
  createExportRequestForUser: vi.fn(),
  processExportRequest: vi.fn(),
}));
const communicationsMocks = vi.hoisted(() => ({ queueCommunicationForTenant: vi.fn().mockResolvedValue(undefined) }));
const fileStorageMocks = vi.hoisted(() => ({ readPrivateFile: vi.fn() }));
const authMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
const notificationMocks = vi.hoisted(() => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const inbuiltReportsMocks = vi.hoisted(() => ({
  getRepPerformanceReportForTenant: vi.fn().mockResolvedValue({ rows: [] }),
}));

vi.mock("@/lib/server/date-format", async (original) => ({ ...(await original<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/entitlements", () => entitlementsMocks);
vi.mock("@/lib/server/exports", () => exportsMocks);
vi.mock("@/lib/server/communications", () => communicationsMocks);
vi.mock("@/lib/storage/file-storage", () => fileStorageMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/notifications", () => notificationMocks);
vi.mock("@/lib/repositories/auth-admin-postgres", () => authMocks);
vi.mock("@/lib/server/inbuilt-reports", () => inbuiltReportsMocks);

import { computeNextRun, createReportScheduleForTenant, nextRunAfter, processDueReportSchedules, retryFailedReportSchedules, getReportDeliveryDownload, updateReportScheduleForTenant } from "@/lib/repositories/report-schedules-postgres";
import { ReportScheduleError } from "@/lib/server/reports/calls/email";
import { approvalFingerprint } from "@/lib/server/report-schedule-approvals";

function scheduleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "sched-1",
    tenantId: "tenant-a",
    userId: "user-1",
    reportKey: "rep_performance",
    queryDefinition: null,
    recipients: ["user1@x.com"], // a file goes only to its owner
    format: "CSV",
    frequency: "WEEKLY",
    dayOfWeek: 1,
    dayOfMonth: null,
    nextRunAt: "2026-01-01T00:00:00.000Z",
    lastRunAt: null,
    lastStatus: null,
    isActive: true,
    retryCount: 0,
    nextRetryAt: null,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const userRow = {
  id: "user-1",
  email: "user1@x.com",
  name: "User One",
  tenantId: "tenant-a",
  isTenantAdmin: true,
};

describe("processDueReportSchedules", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    authMocks.getCurrentUserById.mockReset().mockResolvedValue(userRow);
    dbMocks.claim.mockReset().mockResolvedValue({ id: "claimed" });
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    entitlementsMocks.isFeatureEnabledForTenant.mockReset().mockResolvedValue(true);
    exportsMocks.createExportRequestForUser.mockReset();
    exportsMocks.processExportRequest.mockReset();
    communicationsMocks.queueCommunicationForTenant.mockReset().mockResolvedValue(undefined);
    inbuiltReportsMocks.getRepPerformanceReportForTenant.mockReset().mockResolvedValue({ rows: [] });
  });

  it("CSV-format schedule creates a real export and queues a real email with a working download link", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow()]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-1", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({
      id: "exp-1",
      status: "COMPLETED",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed).toEqual([{ scheduleId: "sched-1", deliveryId: "delivery-1", status: "SENT" }]);
    // Never PENDING: the communications worker would email that again, as raw data. Failed until an email is queued.
    const saved = dbMocks.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "ReportEmailDelivery"'));
    expect(saved![1][8]).toBe("FAILED");
    expect(exportsMocks.processExportRequest).not.toHaveBeenCalled();
    expect(communicationsMocks.queueCommunicationForTenant).toHaveBeenCalledTimes(1);
    const [, firstMessage] = communicationsMocks.queueCommunicationForTenant.mock.calls[0];
    expect(firstMessage.body).toContain("/dashboard/reports/files/delivery-1");

    const bodyUpdateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "ReportEmailDelivery"'));
    expect(bodyUpdateCall?.[1][0].downloadUrl).toContain("/dashboard/reports/files/delivery-1");
    expect(bodyUpdateCall?.[1][0].failedRecipients).toEqual([]);
  });

  it("resolves a QUEUED export via processExportRequest before treating it as completed", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow()]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-1b", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({ id: "exp-1b", status: "QUEUED" });
    exportsMocks.processExportRequest.mockResolvedValueOnce({ id: "exp-1b", status: "COMPLETED", expiresAt: null });

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(exportsMocks.processExportRequest).toHaveBeenCalledWith("exp-1b");
    expect(result.processed[0].status).toBe("SENT");
  });

  it("LINK-format schedule queues an email with an app-view link and validates the report resolves first", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", recipients: ["a@x.com"] })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-2", status: "FAILED" });

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(inbuiltReportsMocks.getRepPerformanceReportForTenant).toHaveBeenCalled();
    expect(result.processed[0]).toEqual({ scheduleId: "sched-1", deliveryId: "delivery-2", status: "SENT" });
    expect(communicationsMocks.queueCommunicationForTenant).toHaveBeenCalledTimes(1);
    const [, message] = communicationsMocks.queueCommunicationForTenant.mock.calls[0];
    expect(message.body).toContain("/dashboard/reports/standard/rep_performance");
  });

  // Q4: checked for the owner as they are when it is sent, not when they made the schedule.
  it.each(["LINK", "CSV"])("doesn't send a %s report its owner may no longer open, and doesn't retry it", async (format) => {
    authMocks.getCurrentUserById.mockResolvedValue({ ...userRow, isTenantAdmin: false, role: { permissions: { recordAccess: "OWN" } } });
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format, reportKey: "lead_source_roi" })]);
    dbMocks.queryOne.mockImplementationOnce(async (_sql: string, values: unknown[]) => ({ id: "delivery-x", status: values[8], error: values[9] }));

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed[0].status).toBe("FAILED");
    expect(dbMocks.queryOne.mock.calls[0][1]).toContain("REPORT_ACCESS_DENIED");
    expect(exportsMocks.createExportRequestForUser).not.toHaveBeenCalled();
    expect(communicationsMocks.queueCommunicationForTenant).not.toHaveBeenCalled();
    const saved = dbMocks.execute.mock.calls.find(([sql]) => String(sql).includes('"retryCount" = $3'));
    expect(saved?.[1].slice(2, 4)).toEqual([0, null]);
  });

  // Owner decision, 23 Dec 2026: nothing goes out in the name of someone who has left.
  it.each([{ status: "INACTIVE" }, { status: "ACTIVE", deletedAt: "2026-01-01" }])("sends nothing for an owner who is %o, on a normal run or a retry", async (state) => {
    authMocks.getCurrentUserById.mockResolvedValue({ ...userRow, ...state });
    dbMocks.query.mockResolvedValue([scheduleRow({ retryCount: 1 })]);

    expect((await processDueReportSchedules()).processed).toEqual([]);
    expect((await retryFailedReportSchedules()).retried).toEqual([]);
    expect(exportsMocks.createExportRequestForUser).not.toHaveBeenCalled();
    expect(communicationsMocks.queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  // Owner decision, 23 Dec 2026: the dates follow how often it is sent, in the workspace's days.
  // 20:00 UTC on 28 February is already 1 March in India.
  it.each([
    ["DAILY", { from: "2026-02-28", to: "2026-02-28" }, " for 28/02/2026 is ready"],
    ["WEEKLY", { from: "2026-02-22", to: "2026-02-28" }, " for 22/02/2026 to 28/02/2026 is ready"],
    ["MONTHLY", { from: "2026-02-01", to: "2026-02-28" }, " for 01/02/2026 to 28/02/2026 is ready"],
  ])("a %s report covers the days before it is sent", async (frequency, period, words) => {
    const now = new Date("2026-02-28T20:00:00.000Z");
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ frequency })]).mockResolvedValueOnce([scheduleRow({ frequency, format: "LINK" })]);
    dbMocks.queryOne.mockResolvedValue({ id: "delivery-p", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({ id: "exp-p", status: "COMPLETED", expiresAt: null });
    await processDueReportSchedules(now);
    await processDueReportSchedules(now);
    expect(exportsMocks.createExportRequestForUser).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ filters: { reportKind: "INBUILT", reportKey: "rep_performance", reportFilters: period } }));
    const bodies = communicationsMocks.queueCommunicationForTenant.mock.calls.map(([, message]) => message.body);
    expect(bodies.every((body) => body.includes(words))).toBe(true);
    expect(bodies.at(-1)).toContain(`/rep_performance?from=${period.from}&to=${period.to}`);
  });

  it("a retry after midnight keeps the dates of the run that failed", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ frequency: "DAILY", retryCount: 1, lastRunAt: "2026-02-28T10:00:00.000Z" })]);
    dbMocks.queryOne.mockResolvedValue({ id: "delivery-r", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({ id: "exp-r", status: "COMPLETED", expiresAt: null });
    await retryFailedReportSchedules(new Date("2026-02-28T22:00:00.000Z"));
    expect(exportsMocks.createExportRequestForUser.mock.calls[0][1].filters.reportFilters).toEqual({ from: "2026-02-27", to: "2026-02-27" });
  });

  it("says no dates for a report that has none to choose", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ reportKey: "forecast" })]);
    dbMocks.queryOne.mockResolvedValue({ id: "delivery-f", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({ id: "exp-f", status: "COMPLETED", expiresAt: null });
    await processDueReportSchedules();
    expect(exportsMocks.createExportRequestForUser.mock.calls[0][1].filters).toEqual({ reportKind: "INBUILT", reportKey: "forecast" });
    expect(communicationsMocks.queueCommunicationForTenant.mock.calls[0][1].body).toContain('"Next 7 days" is ready');
  });

  it("names the report as people know it, never by its key", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK" })]);
    dbMocks.queryOne.mockResolvedValueOnce({ id: "delivery-n", status: "FAILED" });
    await processDueReportSchedules();
    const [, message] = communicationsMocks.queueCommunicationForTenant.mock.calls[0];
    expect(message.subject).toBe("Your scheduled report: Rep performance");
    expect(message.body.split("http")[0]).not.toContain("rep_performance");
  });

  it("sends a saved report as a file, under its own name", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ reportKey: "custom:r1", queryDefinition: { root: "lead", fields: ["name"] } })]);
    // Its name, its content (for the approval fingerprint), then the delivery.
    dbMocks.queryOne.mockResolvedValueOnce({ name: "June leads", config: {} }).mockResolvedValueOnce({ content: "[]" }).mockResolvedValueOnce({ id: "delivery-c", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({ id: "exp-c", status: "COMPLETED", expiresAt: null });
    const result = await processDueReportSchedules();
    expect(result.processed[0].status).toBe("SENT");
    expect(exportsMocks.createExportRequestForUser).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ filters: { reportKind: "CUSTOM", customReportId: "r1" } }));
    expect(communicationsMocks.queueCommunicationForTenant.mock.calls[0][1].subject).toBe("Your scheduled report: June leads");
  });

  it("marks a LINK-format schedule FAILED, without queueing an email, when the report fails to resolve", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", reportKey: "unknown_key" })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-2b", status: "FAILED" });

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed[0].status).toBe("FAILED");
    expect(communicationsMocks.queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("PDF-format schedule creates a real export (gap checklist Module 17, item 19) and queues a real email", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "PDF" })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-3", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({
      id: "exp-3",
      status: "COMPLETED",
      expiresAt: null,
    });

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed[0]).toEqual({ scheduleId: "sched-1", deliveryId: "delivery-3", status: "SENT" });
    expect(exportsMocks.createExportRequestForUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ exportType: "PDF" }),
    );
    expect(communicationsMocks.queueCommunicationForTenant).toHaveBeenCalledTimes(1);
  });

  it("XLSX-format schedule creates a real export (gap checklist Module 17, item 19) and queues a real email", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "XLSX" })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-3b", status: "FAILED" });
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({
      id: "exp-3b",
      status: "COMPLETED",
      expiresAt: null,
    });

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed[0]).toEqual({ scheduleId: "sched-1", deliveryId: "delivery-3b", status: "SENT" });
    expect(exportsMocks.createExportRequestForUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ exportType: "XLSX" }),
    );
  });

  it("a format-schedule for a reportKey outside FILE_EXPORTABLE_REPORT_KEYS is marked FAILED with <FORMAT>_EXPORT_NOT_AVAILABLE", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ reportKey: "not_a_real_key" })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-4", status: "FAILED" });

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed[0].status).toBe("FAILED");
    expect(exportsMocks.createExportRequestForUser).not.toHaveBeenCalled();
    const insertCall = dbMocks.queryOne.mock.calls[0];
    expect(insertCall[1]).toContain("CSV_EXPORT_NOT_AVAILABLE");
  });

  // Owner, 24 Dec 2026 ("B"): it waits for an admin instead of failing; one approval covers later runs.
  it("a file that needs approval waits: no failure, no email, and the schedule remembers which file", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow()]).mockResolvedValueOnce([{ id: "admin-1" }]);
    exportsMocks.createExportRequestForUser.mockResolvedValueOnce({ id: "exp-2", status: "PENDING_APPROVAL" });
    notificationMocks.createUserNotification.mockClear();

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed[0]).toEqual({ scheduleId: "sched-1", deliveryId: null, status: "WAITING_APPROVAL" });
    expect(communicationsMocks.queueCommunicationForTenant).not.toHaveBeenCalled();
    expect(dbMocks.queryOne).not.toHaveBeenCalled(); // no delivery is recorded until there is a file
    const saved = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('"fileApproval" = $1'))!;
    expect(JSON.parse(saved[1][0]).waiting).toMatchObject({ exportRequestId: "exp-2", runAt: "2026-01-08T00:00:00.000Z" });
    expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: "admin-1", title: "A scheduled report needs your approval" }));
    const finished = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('"lastStatus" = $2'))!;
    expect(finished[1].slice(1, 4)).toEqual(["WAITING_APPROVAL", 0, null]); // and it isn't retried
  });

  it("an approved schedule hands its approved columns to the export; a changed one doesn't", async () => {
    const { key } = await approvalFingerprint(scheduleRow() as any);
    const approved = { key, columns: ["phone"], by: "admin-1", at: "2026-01-01T00:00:00.000Z" };
    for (const [change, third] of [[{}, { scheduleId: "sched-1", columns: ["phone"] }], [{ frequency: "DAILY" }, undefined], [{ reportKey: "funnel_conversion_by_stage" }, undefined]] as const) {
      exportsMocks.createExportRequestForUser.mockReset().mockResolvedValueOnce({ id: "exp-3", status: "COMPLETED" });
      dbMocks.query.mockResolvedValueOnce([scheduleRow({ ...change, fileApproval: { approved } })]);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "delivery-6", status: "FAILED" });
      await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));
      expect(exportsMocks.createExportRequestForUser.mock.calls[0][2]).toEqual(third);
    }
  });

  it.each(["CSV", "XLSX", "PDF"])("a %s file set up for other people isn't made or sent: the schedule is paused and its owner told", async (format) => {
    notificationMocks.createUserNotification.mockClear();
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format, recipients: ["user1@x.com", "other@x.com"] })]);
    dbMocks.queryOne.mockResolvedValueOnce({ id: "delivery-r", status: "FAILED", error: "REPORT_ACCESS_DENIED" });
    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));
    expect(result.processed[0].status).toBe("FAILED");
    expect(exportsMocks.createExportRequestForUser).not.toHaveBeenCalled();
    expect(communicationsMocks.queueCommunicationForTenant).not.toHaveBeenCalled();
    expect(dbMocks.execute.mock.calls.some((call) => String(call[0]).includes('set "isActive" = false') && call[1].includes("sched-1"))).toBe(true);
    expect(notificationMocks.createUserNotification).toHaveBeenCalledTimes(1);
    expect(notificationMocks.createUserNotification.mock.calls[0][0]).toMatchObject({ userId: "user-1", title: "A scheduled report was paused" });
  });

  it("isolates per-recipient email-queueing failures -- one bad recipient doesn't block others", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", recipients: ["bad@x.com", "good@x.com"] })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-6", status: "FAILED" });
    communicationsMocks.queueCommunicationForTenant
      .mockRejectedValueOnce(new Error("suppressed"))
      .mockResolvedValueOnce(undefined);

    await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(communicationsMocks.queueCommunicationForTenant).toHaveBeenCalledTimes(2);
    const bodyUpdateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "ReportEmailDelivery"'));
    expect(bodyUpdateCall?.[1][0].failedRecipients).toEqual(["bad@x.com"]);
  });

  it("is a failed run, tried again, when no email could be queued", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", recipients: ["a@x.com", "b@x.com"] })]);
    dbMocks.queryOne.mockResolvedValueOnce({ id: "delivery-7", status: "FAILED" });
    communicationsMocks.queueCommunicationForTenant.mockRejectedValueOnce(new Error("refused")).mockRejectedValueOnce(new Error("refused"));

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed).toEqual([{ scheduleId: "sched-1", deliveryId: "delivery-7", status: "FAILED" }]);
    const settled = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "ReportEmailDelivery"'));
    expect(settled![1].slice(2)).toEqual(["FAILED", "EMAILS_NOT_QUEUED", null]);
    const schedule = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('"retryCount" = $3'));
    expect(schedule![1][2]).toBe(1);
    expect(schedule![1][3]).toBeTruthy();
  });

  it("deactivates a schedule and skips delivery when the tenant's Reports feature has since been disabled", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow()]);
        entitlementsMocks.isFeatureEnabledForTenant.mockResolvedValueOnce(false);

    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    expect(result.processed).toEqual([]);
    expect(exportsMocks.createExportRequestForUser).not.toHaveBeenCalled();
    const deactivateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('"isActive" = false'));
    expect(deactivateCall).toBeTruthy();
  });

  // Gap checklist Module 17, item 19 ("scheduled extracts" -- automatic retry of a failed
  // report generation, mirroring webhook-outbox.ts's own backoff ladder).
  it("schedules a retry (backoff step 1) when a report generation failure looks transient", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK" })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-retry-1", status: "FAILED", error: "Database connection reset" });
    inbuiltReportsMocks.getRepPerformanceReportForTenant.mockRejectedValueOnce(new Error("Database connection reset"));

    const now = new Date("2026-01-08T00:00:00.000Z");
    await processDueReportSchedules(now);

    const scheduleUpdateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "ReportSchedule"'));
    expect(scheduleUpdateCall).toBeTruthy();
    const params = scheduleUpdateCall![1] as unknown[];
    expect(params[2]).toBe(1); // retryCount
    expect(params[3]).toBe(new Date(now.getTime() + 60_000).toISOString()); // 1-minute backoff
  });

  it("claims a due run before sending, and skips it when another worker already has (round-2 plan B11)", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK" })]);
    dbMocks.claim.mockResolvedValueOnce(null);
    const result = await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));
    expect(result.processed).toEqual([]);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
    expect(communicationsMocks.queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("counts the next run from the run that was due, not from when the worker got to it (B11)", async () => {
    // A daily schedule due 2026-01-07 09:00, processed at 09:07, runs next at 2026-01-08 09:00.
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", frequency: "DAILY", nextRunAt: "2026-01-07T09:00:00.000Z" })]);
    dbMocks.queryOne.mockResolvedValueOnce({ id: "delivery-b11", status: "FAILED" });
    await processDueReportSchedules(new Date("2026-01-07T09:07:00.000Z"));
    expect(dbMocks.claim.mock.calls[0][1][0]).toBe("2026-01-08T09:00:00.000Z");
  });

  it("skips runs missed while the server was down instead of sending them all", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", frequency: "DAILY", nextRunAt: "2026-01-01T09:00:00.000Z" })]);
    dbMocks.queryOne.mockResolvedValueOnce({ id: "delivery-b11", status: "FAILED" });
    await processDueReportSchedules(new Date("2026-01-07T10:00:00.000Z"));
    expect(dbMocks.claim.mock.calls[0][1][0]).toBe("2026-01-08T09:00:00.000Z");
  });

  it("does not schedule a retry for a non-retryable failure (a report that no longer exists)", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow()]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-retry-2", status: "FAILED", error: "UNKNOWN_REPORT_KEY" });
    exportsMocks.createExportRequestForUser.mockRejectedValueOnce(new Error("UNKNOWN_REPORT_KEY"));

    await processDueReportSchedules(new Date("2026-01-08T00:00:00.000Z"));

    const scheduleUpdateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "ReportSchedule"'));
    const params = scheduleUpdateCall![1] as unknown[];
    expect(params[2]).toBe(0);
    expect(params[3]).toBeNull();
  });
});

// Review 24 Dec 2026: the weekday and the day of the month were counted in UTC, the dates a report
// covers in workspace days. India is 5:30 ahead, so a run before 05:30 fell on the day before.
describe("when a schedule runs next", () => {
  const india = "Asia/Kolkata";
  const next = (frequency: string, from: string, zone: string, day: { week?: number; month?: number } = {}) => computeNextRun(frequency, day.week ?? null, day.month ?? null, new Date(from), zone).toISOString();

  it("a weekly run stays on the chosen weekday of the workspace, at the same time on its clock", () => {
    // Monday 21 Dec 2026, 01:00 in India is Sunday 19:30 in UTC. Every Monday: next is Monday 28 Dec, 01:00.
    expect(next("WEEKLY", "2026-12-20T19:30:00.000Z", india, { week: 1 })).toBe("2026-12-27T19:30:00.000Z");
    // Counted in UTC it was the next day, a Tuesday in India.
    expect(next("WEEKLY", "2026-12-20T19:30:00.000Z", "UTC", { week: 1 })).toBe("2026-12-21T19:30:00.000Z");
    // In working hours both agree, which is why most schedules were right.
    expect(next("WEEKLY", "2026-12-21T06:00:00.000Z", india, { week: 1 })).toBe("2026-12-28T06:00:00.000Z");
    expect(next("WEEKLY", "2026-12-21T06:00:00.000Z", india, { week: 3 })).toBe("2026-12-23T06:00:00.000Z");
  });

  it("a monthly run stays on the chosen day of the workspace's month, and the 31st doesn't skip February", () => {
    // 1 Dec 2026, 01:30 in India is 30 Nov, 20:00 in UTC. Day 1 of every month: next is 1 Jan, 01:30.
    expect(next("MONTHLY", "2026-11-30T20:00:00.000Z", india, { month: 1 })).toBe("2026-12-31T20:00:00.000Z");
    expect(next("MONTHLY", "2027-01-31T06:00:00.000Z", india, { month: 28 })).toBe("2027-02-28T06:00:00.000Z");
    expect(next("MONTHLY", "2027-01-31T06:00:00.000Z", india)).toBe("2027-02-28T06:00:00.000Z");
    expect(next("MONTHLY", "2026-12-15T06:00:00.000Z", india, { month: 31 })).toBe("2027-01-28T06:00:00.000Z");
  });

  it("a daily run is the next day at the same time, and missed runs are skipped in the same zone", () => {
    expect(next("DAILY", "2026-12-23T02:30:00.000Z", india)).toBe("2026-12-24T02:30:00.000Z");
    const schedule = { frequency: "WEEKLY", dayOfWeek: 1, dayOfMonth: null, nextRunAt: "2026-12-06T19:30:00.000Z" }; // Monday 7 Dec, 01:00 in India
    expect(nextRunAfter(schedule, new Date("2026-12-22T10:00:00.000Z"), india).toISOString()).toBe("2026-12-27T19:30:00.000Z");
  });

  describe("saved with the workspace's zone", () => {
    const owner: any = { id: "user-1", tenantId: "tenant-a", email: "user1@x.com", isTenantAdmin: true };
    beforeEach(() => {
      dbMocks.query.mockReset();
      dbMocks.queryOne.mockReset().mockResolvedValue({ id: "sched-1", reportKey: "rep_performance", queryDefinition: null, recipients: ["user1@x.com"], format: "LINK" });
      dbMocks.claim.mockReset().mockResolvedValue({ id: "sched-1" });
      dbMocks.execute.mockReset().mockResolvedValue(undefined);
      authMocks.getCurrentUserById.mockReset().mockResolvedValue(null); // nothing is sent: only the claim matters here
    });

    it("a schedule for a report that isn't there is refused when it is made, not at every run", async () => {
      const make = (reportKey: string) => createReportScheduleForTenant(owner, { reportKey, recipients: ["user1@x.com"], frequency: "WEEKLY", dayOfWeek: 1 });
      await expect(make("lead-funnel")).rejects.toMatchObject({ userMessage: "There is no report with this key." });
      expect(dbMocks.queryOne.mock.calls.some(([sql]) => String(sql).includes('insert into "ReportSchedule"'))).toBe(false);
    });

    it("a new weekly schedule made at 01:00 on a Monday in India first runs the next Monday", async () => {
      vi.useFakeTimers({ now: new Date("2026-12-20T19:30:20.000Z") });
      try {
        await createReportScheduleForTenant(owner, { reportKey: "rep_performance", recipients: ["user1@x.com"], frequency: "WEEKLY", dayOfWeek: 1 });
      } finally {
        vi.useRealTimers();
      }
      const saved = dbMocks.queryOne.mock.calls.find(([sql]) => String(sql).includes('insert into "ReportSchedule"'))!;
      expect(saved[1][10]).toBe("2026-12-27T19:30:00.000Z");
    });

    it("the worker moves a due run on in the workspace's days", async () => {
      dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", frequency: "WEEKLY", dayOfWeek: 1, nextRunAt: "2026-12-20T19:30:00.000Z" })]);
      await processDueReportSchedules(new Date("2026-12-20T19:31:00.000Z"));
      expect(dbMocks.claim.mock.calls[0][1][0]).toBe("2026-12-27T19:30:00.000Z");
    });

    it("a time that can't be read is refused in words, not with a server error; a readable one is kept", async () => {
      for (const unreadable of ["next tuesday", "2026-13-45", {}]) {
        await expect(createReportScheduleForTenant(owner, { reportKey: "rep_performance", recipients: ["user1@x.com"], nextRunAt: unreadable as any })).rejects.toBeInstanceOf(ReportScheduleError);
        await expect(updateReportScheduleForTenant(owner, "sched-1", { nextRunAt: unreadable as any })).rejects.toBeInstanceOf(ReportScheduleError);
      }
      expect(dbMocks.queryOne.mock.calls.some(([sql]) => /insert into "ReportSchedule"|update "ReportSchedule"/.test(String(sql)))).toBe(false);

      await createReportScheduleForTenant(owner, { reportKey: "rep_performance", recipients: ["user1@x.com"], frequency: "DAILY", nextRunAt: "2026-12-25T08:00:00+05:30" });
      expect(dbMocks.queryOne.mock.calls.find(([sql]) => String(sql).includes('insert into "ReportSchedule"'))![1][10]).toBe("2026-12-25T02:30:00.000Z");
      await updateReportScheduleForTenant(owner, "sched-1", { nextRunAt: "2026-12-26T08:00:00+05:30" });
      await updateReportScheduleForTenant(owner, "sched-1", { nextRunAt: null });
      const changed = dbMocks.queryOne.mock.calls.filter(([sql]) => String(sql).includes('update "ReportSchedule"')).map(([, values]) => (values as unknown[])[1]);
      expect(changed).toEqual(["2026-12-26T02:30:00.000Z", null]);
    });
  });
});

describe("retryFailedReportSchedules", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    authMocks.getCurrentUserById.mockReset().mockResolvedValue(userRow);
    dbMocks.claim.mockReset().mockResolvedValue({ id: "claimed" });
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    entitlementsMocks.isFeatureEnabledForTenant.mockReset().mockResolvedValue(true);
    exportsMocks.createExportRequestForUser.mockReset();
    exportsMocks.processExportRequest.mockReset();
    communicationsMocks.queueCommunicationForTenant.mockReset().mockResolvedValue(undefined);
    inbuiltReportsMocks.getRepPerformanceReportForTenant.mockReset().mockResolvedValue({ rows: [] });
  });

  it("retries a schedule with pending retry state and resets retryCount on success, without touching nextRunAt", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", retryCount: 1, nextRetryAt: "2026-01-08T00:01:00.000Z" })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-retry-3", status: "FAILED" });

    const result = await retryFailedReportSchedules(new Date("2026-01-08T00:02:00.000Z"));

    expect(result.retried).toEqual([{ scheduleId: "sched-1", deliveryId: "delivery-retry-3", status: "SENT" }]);
    const updateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "ReportSchedule"'));
    expect(updateCall![1]).toEqual(["SENT", 0, null, "2026-01-08T00:02:00.000Z", "sched-1"]);
    expect(String(updateCall![0])).not.toContain("nextRunAt");
  });

  it("gives up after exhausting the backoff ladder, resetting retry state until the schedule's next natural cadence", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ format: "LINK", retryCount: 5, nextRetryAt: "2026-01-08T00:01:00.000Z" })]);
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "delivery-retry-4", status: "FAILED", error: "Still broken" });
    inbuiltReportsMocks.getRepPerformanceReportForTenant.mockRejectedValueOnce(new Error("Still broken"));

    await retryFailedReportSchedules(new Date("2026-01-08T00:02:00.000Z"));

    const updateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "ReportSchedule"'));
    expect(updateCall![1]).toEqual(["FAILED", 0, null, "2026-01-08T00:02:00.000Z", "sched-1"]);
  });

  it("resets retry state without attempting delivery when the tenant's Reports feature has since been disabled", async () => {
    dbMocks.query.mockResolvedValueOnce([scheduleRow({ retryCount: 2, nextRetryAt: "2026-01-08T00:01:00.000Z" })]);
        entitlementsMocks.isFeatureEnabledForTenant.mockResolvedValueOnce(false);

    const result = await retryFailedReportSchedules(new Date("2026-01-08T00:02:00.000Z"));

    expect(result.retried).toEqual([]);
    const resetCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('"retryCount" = 0, "nextRetryAt" = null'));
    expect(resetCall).toBeTruthy();
  });
});

describe("getReportDeliveryDownload", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset().mockResolvedValueOnce({ status: "ACTIVE", tenantStatus: "ACTIVE" }); // the account check
    authMocks.getCurrentUserById.mockReset().mockResolvedValue(userRow);
    fileStorageMocks.readPrivateFile.mockReset();
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  });

  it("throws REPORT_DELIVERY_NOT_FOUND when the delivery id doesn't exist", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(getReportDeliveryDownload(userRow, "missing")).rejects.toThrow("REPORT_DELIVERY_NOT_FOUND");
  });

  // Owner, 24 Dec 2026 ("A"): a forwarded email gives nobody the file.
  it("looks only among the files made for this person, in their workspace", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(getReportDeliveryDownload(userRow, "delivery-1")).rejects.toThrow("REPORT_DELIVERY_NOT_FOUND");
    const [sql, values] = dbMocks.queryOne.mock.calls[1];
    expect(sql).toContain(`d."tenantId" = $2 and coalesce(er."userId", s."userId") = $3`);
    expect(values).toEqual(["delivery-1", "tenant-a", "user-1"]);
  });

  it("refuses a switched-off account before looking for the file", async () => {
    dbMocks.queryOne.mockReset().mockResolvedValueOnce({ status: "INACTIVE", tenantStatus: "ACTIVE" });
    await expect(getReportDeliveryDownload(userRow, "delivery-1")).rejects.toThrow("ACCOUNT_DEACTIVATED");
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
  });

  it("the old public address hands out nothing: it leads to the page that asks for sign-in", async () => {
    const { GET } = await import("@/app/api/public/report-deliveries/[deliveryId]/download/route");
    const response = await GET(new Request("https://crm.test/api/public/report-deliveries/d%201/download"), { params: Promise.resolve({ deliveryId: "d 1" }) });
    expect([response.status, response.headers.get("location"), await response.text()]).toEqual([303, "/dashboard/reports/files/d%201", ""]);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
  });

  it("throws REPORT_DELIVERY_HAS_NO_FILE when the delivery never generated an export", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "delivery-1",
      reportKey: "rep_performance",
      exportRequestId: null,
      exportStatus: null,
      expiresAt: null,
      storageKey: null,
      originalFilename: null,
      contentType: null,
    });
    await expect(getReportDeliveryDownload(userRow, "delivery-1")).rejects.toThrow("REPORT_DELIVERY_HAS_NO_FILE");
  });

  it("throws REPORT_DELIVERY_EXPIRED when the export status is EXPIRED", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "delivery-1",
      reportKey: "rep_performance",
      exportRequestId: "exp-1",
      exportStatus: "EXPIRED",
      expiresAt: null,
      storageKey: "reports/exp-1.csv",
      originalFilename: "report.csv",
      contentType: "text/csv",
    });
    await expect(getReportDeliveryDownload(userRow, "delivery-1")).rejects.toThrow("REPORT_DELIVERY_EXPIRED");
  });

  it("throws REPORT_DELIVERY_EXPIRED when expiresAt has already passed", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "delivery-1",
      reportKey: "rep_performance",
      exportRequestId: "exp-1",
      exportStatus: "COMPLETED",
      expiresAt: "2020-01-01T00:00:00.000Z",
      storageKey: "reports/exp-1.csv",
      originalFilename: "report.csv",
      contentType: "text/csv",
    });
    await expect(getReportDeliveryDownload(userRow, "delivery-1")).rejects.toThrow("REPORT_DELIVERY_EXPIRED");
  });

  it("throws REPORT_DELIVERY_NOT_READY when the export hasn't completed yet", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "delivery-1",
      reportKey: "rep_performance",
      exportRequestId: "exp-1",
      exportStatus: "RUNNING",
      expiresAt: null,
      storageKey: null,
      originalFilename: null,
      contentType: null,
    });
    await expect(getReportDeliveryDownload(userRow, "delivery-1")).rejects.toThrow("REPORT_DELIVERY_NOT_READY");
  });

  it("returns the file and writes an audit log for the person who downloaded it", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "delivery-1",
      reportKey: "rep_performance",
      exportRequestId: "exp-1",
      exportStatus: "COMPLETED",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      storageKey: "reports/exp-1.csv",
      originalFilename: "rep_performance.csv",
      contentType: "text/csv; charset=utf-8",
    });
    fileStorageMocks.readPrivateFile.mockResolvedValueOnce(Buffer.from("id,name\n1,a"));

    const file = await getReportDeliveryDownload(userRow, "delivery-1");

    expect(file.filename).toBe("rep_performance.csv");
    expect(file.contentType).toBe("text/csv; charset=utf-8");
    expect(file.buffer.toString()).toBe("id,name\n1,a");
    expect(fileStorageMocks.readPrivateFile).toHaveBeenCalledWith("reports/exp-1.csv");
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(
      userRow,
      "DOWNLOAD",
      "REPORT_EMAIL_DELIVERY",
      "delivery-1",
      null,
      { filename: "rep_performance.csv" },
      null,
    );
  });
});
