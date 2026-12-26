import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (v: unknown) => v };
});
const jobQueueMocks = vi.hoisted(() => ({ enqueueExportJob: vi.fn().mockResolvedValue(undefined) }));
const authMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
const notificationMocks = vi.hoisted(() => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));
const payoutMocks = vi.hoisted(() => ({ canCurrentUserAccessPayoutModule: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn() }));
vi.mock("@/lib/storage/file-storage", () => ({ writePrivateFile: vi.fn(), readPrivateFile: vi.fn(), deletePrivateFile: vi.fn() }));
vi.mock("@/lib/server/job-queue", () => jobQueueMocks);
vi.mock("@/lib/repositories/auth-admin-postgres", () => authMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), exportCustomReportForTenant: vi.fn(), exportFormSubmissionsForTenant: vi.fn() }));
vi.mock("@/lib/server/partner-invoices", () => ({ generateCycleFinanceCsv: vi.fn() }));
vi.mock("@/lib/server/inbuilt-reports", () => ({}));
vi.mock("@/lib/server/notifications", () => notificationMocks);
vi.mock("@/lib/server/payouts", () => payoutMocks);

import { createExportRequestForUser, exportAccessDenial, fetchExportRows, processExportRequest } from "@/lib/server/exports";

const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
const rep = { id: "rep-1", tenantId: "tenant-a", isTenantAdmin: false, role: { permissions: { recordAccess: "OWN" } } };
const teamLead = { id: "lead-1", tenantId: "tenant-a", teamId: "team-1", isTenantAdmin: false, role: { permissions: { recordAccess: "TEAM" } } };
const partner = { id: "partner-1", tenantId: "tenant-a", isPartner: true, role: { permissions: { isPartnerRole: true } } };

describe("exportAccessDenial (SEC-5)", () => {
  it("keeps the audit log and the partner list for admins", () => {
    expect(exportAccessDenial(rep, "AUDIT_LOGS")).toBe("ADMIN_ONLY");
    expect(exportAccessDenial(teamLead, "PARTNERS")).toBe("ADMIN_ONLY");
    expect(exportAccessDenial(admin, "AUDIT_LOGS")).toBeNull();
    expect(exportAccessDenial(admin, "PARTNERS")).toBeNull();
  });

  it("lets only admins and partners (their own) export payouts", () => {
    expect(exportAccessDenial(teamLead, "PAYOUTS")).toBe("ADMIN_ONLY");
    expect(exportAccessDenial(admin, "PAYOUTS")).toBeNull();
    expect(exportAccessDenial(partner, "PAYOUTS")).toBeNull();
  });

  it("refuses partners everything except leads, opportunities and their payouts", () => {
    for (const moduleName of ["ACTIVITIES", "TASKS", "PARTNERS", "REPORTS", "FORMS", "AUDIT_LOGS"] as const) {
      expect(exportAccessDenial(partner, moduleName)).toBe("PARTNER");
    }
    expect(exportAccessDenial(partner, "LEADS")).toBeNull();
  });

  it("follows the role's module permission", () => {
    const noLeads = { ...rep, role: { permissions: { recordAccess: "OWN", modules: { leads: "none" } } } };
    expect(exportAccessDenial(noLeads, "LEADS")).toBe("ROLE:leads");
    expect(exportAccessDenial(rep, "LEADS")).toBeNull();
  });

  it("refuses an export whose workspace module is off", () => {
    expect(exportAccessDenial({ ...rep, moduleEntitlements: { OPPORTUNITIES: "DISABLED" } }, "OPPORTUNITIES")).toBe("MODULE_DISABLED:OPPORTUNITIES");
    expect(exportAccessDenial({ ...admin, moduleEntitlements: { PAYOUTS: "SUSPENDED" } }, "PAYOUTS")).toBe("MODULE_DISABLED:PAYOUTS");
  });

  // The list of workspace modules each export needs moved to module-access.ts (25 Dec 2026), shared with
  // the Access check page. What is refused is exactly what was refused before.
  it("needs the same workspace modules as before the list moved", () => {
    const allOff = { OPPORTUNITIES: "DISABLED", FORMS: "DISABLED", AUTOMATIONS: "DISABLED", REPORTS: "DISABLED", PAYOUTS: "DISABLED", PARTNERS: "DISABLED", VOICE_BOT: "DISABLED", TELEPHONY: "DISABLED" };
    const answers = Object.fromEntries((["LEADS", "OPPORTUNITIES", "ACTIVITIES", "TASKS", "PARTNERS", "PAYOUTS", "REPORTS", "FORMS", "AUDIT_LOGS", "USERS"] as const).map((moduleName) => [moduleName, exportAccessDenial({ ...admin, moduleEntitlements: allOff }, moduleName)]));
    expect(answers).toEqual({
      LEADS: null, OPPORTUNITIES: "MODULE_DISABLED:OPPORTUNITIES", ACTIVITIES: null, TASKS: null, PARTNERS: "MODULE_DISABLED:PARTNERS", PAYOUTS: "MODULE_DISABLED:PAYOUTS",
      REPORTS: null, FORMS: "MODULE_DISABLED:FORMS", AUDIT_LOGS: null, USERS: null,
    });
    // Payouts also needs Partners; nothing else needs a second module.
    expect(exportAccessDenial({ ...admin, moduleEntitlements: { PARTNERS: "SUSPENDED" } }, "PAYOUTS")).toBe("MODULE_DISABLED:PARTNERS");
    expect(exportAccessDenial({ ...admin, moduleEntitlements: { PAYOUTS: "DISABLED" } }, "PARTNERS")).toBeNull();
    expect(exportAccessDenial({ ...admin, moduleEntitlements: { AUTOMATIONS: "DISABLED", VOICE_BOT: "DISABLED" } }, "OPPORTUNITIES")).toBeNull();
    // A platform admin is not held to a workspace's modules, as before.
    expect(exportAccessDenial({ ...admin, isPlatformAdmin: true, moduleEntitlements: allOff }, "OPPORTUNITIES")).toBeNull();
  });
});

describe("createExportRequestForUser access", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    jobQueueMocks.enqueueExportJob.mockReset().mockResolvedValue(undefined);
    payoutMocks.canCurrentUserAccessPayoutModule.mockReset();
  });

  it("refuses a non-admin audit-log export and stores nothing", async () => {
    await expect(createExportRequestForUser(rep, { moduleName: "AUDIT_LOGS" })).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
    expect(jobQueueMocks.enqueueExportJob).not.toHaveBeenCalled();
  });

  it("refuses a partner the cycle finance export (every partner's rows) even with payout access", async () => {
    payoutMocks.canCurrentUserAccessPayoutModule.mockResolvedValue(true);
    const filters = { exportScope: "CYCLE_FINANCE", payoutCycleId: "cycle-1" };
    await expect(createExportRequestForUser(partner, { moduleName: "PAYOUTS", filters })).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("refuses a partner whose payout access is off", async () => {
    payoutMocks.canCurrentUserAccessPayoutModule.mockResolvedValue(false);
    await expect(createExportRequestForUser(partner, { moduleName: "PAYOUTS" })).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });
});

describe("processExportRequest re-checks access", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    authMocks.getCurrentUserById.mockReset();
  });

  it("fails a queued audit-log export when the requester is no longer an admin", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", tenantId: "tenant-a", userId: "rep-1", moduleName: "AUDIT_LOGS", status: "QUEUED", filters: {}, columns: [], metadata: {} });
    authMocks.getCurrentUserById.mockResolvedValue(rep);
    dbMocks.execute.mockResolvedValue(1);

    await expect(processExportRequest("export-1")).rejects.toThrow("EXPORT_NOT_ALLOWED");

    const failCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'FAILED'"));
    expect(failCall?.[1]).toEqual(["export-1", "EXPORT_NOT_ALLOWED"]);
    expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes("status = 'RUNNING'"))).toBe(false);
  });
});

describe("cycle finance export at build time", () => {
  it("fails a queued cycle finance export whose requester is a partner", async () => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    payoutMocks.canCurrentUserAccessPayoutModule.mockResolvedValue(true);
    dbMocks.queryOne.mockResolvedValueOnce({ id: "export-2", tenantId: "tenant-a", userId: "partner-1", moduleName: "PAYOUTS", status: "QUEUED", filters: { exportScope: "CYCLE_FINANCE", payoutCycleId: "c1" }, columns: [], metadata: {} });
    authMocks.getCurrentUserById.mockResolvedValue(partner);
    dbMocks.execute.mockResolvedValue(1);
    await expect(processExportRequest("export-2")).rejects.toThrow("EXPORT_NOT_ALLOWED");
  });
});

describe("activities export scope", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
  });

  it("limits a TEAM user to activities on leads or opportunities they can see", async () => {
    await fetchExportRows(teamLead, "ACTIVITIES", {});
    const sql = String(dbMocks.query.mock.calls[0][0]);
    expect(sql).toContain('exists (select 1 from "Lead" scope_l where scope_l.id = a."leadId"');
    expect(sql).toContain('exists (select 1 from "Opportunity" scope_o where scope_o.id = a."opportunityId"');
    expect(sql).not.toContain('a."createdBy" = $');
  });

  it("adds no scope for an ALL-access admin", async () => {
    await fetchExportRows(admin, "ACTIVITIES", {});
    expect(String(dbMocks.query.mock.calls[0][0])).not.toContain("scope_l");
  });
});
