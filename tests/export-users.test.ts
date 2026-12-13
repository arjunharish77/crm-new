import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return {
    query,
    queryOne,
    execute,
    queryAsSystem: query,
    queryOneAsSystem: queryOne,
    executeAsSystem: execute,
    jsonbParam: (v: unknown) => v,
  };
});

const storageMocks = vi.hoisted(() => ({
  writePrivateFile: vi.fn(),
  readPrivateFile: vi.fn(),
  deletePrivateFile: vi.fn().mockResolvedValue(undefined),
}));

const jobQueueMocks = vi.hoisted(() => ({
  enqueueExportJob: vi.fn().mockResolvedValue(undefined),
}));

const authMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));

const notificationMocks = vi.hoisted(() => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));

const crmMocks = vi.hoisted(() => ({
  createAuditLog: vi.fn().mockResolvedValue(undefined),
  exportCustomReportForTenant: vi.fn(),
  exportFormSubmissionsForTenant: vi.fn(),
}));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn() }));
vi.mock("@/lib/storage/file-storage", () => storageMocks);
vi.mock("@/lib/server/job-queue", () => jobQueueMocks);
vi.mock("@/lib/repositories/auth-admin-postgres", () => authMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/notifications", () => notificationMocks);
vi.mock("@/lib/server/partner-invoices", () => ({ generateCycleFinanceCsv: vi.fn() }));
vi.mock("@/lib/server/inbuilt-reports", () => ({}));

import { phoneInputText } from "@/lib/phone";
import { createExportRequestForUser, exportNeedsAdmin, fetchExportRows, processExportRequest, toCsv } from "@/lib/server/exports";

const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
const rep = { id: "rep-1", tenantId: "tenant-a", isTenantAdmin: false, role: { permissions: { recordAccess: "ALL" } } };
const partner = { id: "partner-1", tenantId: "tenant-a", isTenantAdmin: false, isPartner: true, role: { permissions: { isPartnerRole: true } } };

// A user list export for workspace admins, carrying the phone and its two export-only parts.
describe("Users export", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    jobQueueMocks.enqueueExportJob.mockReset().mockResolvedValue(undefined);
    authMocks.getCurrentUserById.mockReset();
    notificationMocks.createUserNotification.mockClear();
  });

  it("is for workspace admins only", () => {
    expect(exportNeedsAdmin(admin, "USERS")).toBe(false);
    expect(exportNeedsAdmin({ ...rep, isPlatformAdmin: true }, "USERS")).toBe(false);
    expect(exportNeedsAdmin(rep, "USERS")).toBe(true);
    expect(exportNeedsAdmin(partner, "USERS")).toBe(true);
    expect(exportNeedsAdmin(rep, "LEADS")).toBe(false);
  });

  it("refuses a rep's or a partner's request and stores nothing", async () => {
    for (const who of [rep, partner]) await expect(createExportRequestForUser(who, { moduleName: "USERS" })).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
    expect(jobQueueMocks.enqueueExportJob).not.toHaveBeenCalled();
  });

  it("queues an admin's request", async () => {
    dbMocks.query.mockResolvedValue([]);
    dbMocks.queryOne.mockResolvedValue({ id: "export-1", moduleName: "USERS", status: "QUEUED" });
    await createExportRequestForUser(admin, { moduleName: "USERS" });
    const insert = dbMocks.execute.mock.calls.find(([sql]) => String(sql).includes('insert into "ExportRequest"'))!;
    expect(insert[1]).toEqual(expect.arrayContaining(["USERS", "QUEUED"]));
    expect(jobQueueMocks.enqueueExportJob).toHaveBeenCalled();
  });

  it("the worker refuses it if the requester stopped being an admin", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", tenantId: "tenant-a", userId: "admin-1", moduleName: "USERS", status: "QUEUED", filters: {}, columns: [], metadata: {} });
    authMocks.getCurrentUserById.mockResolvedValue({ ...admin, isTenantAdmin: false });
    await expect(processExportRequest("export-1")).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.query.mock.calls.some(([sql]) => String(sql).includes('from "User" u'))).toBe(false);
    const failed = dbMocks.execute.mock.calls.find(([sql]) => String(sql).includes("status = 'FAILED'"))!;
    expect(failed[1]).toEqual(["export-1", "EXPORT_NOT_ALLOWED"]);
    expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: "admin-1", title: "Export failed" }));
  });

  it("the worker marks the request FAILED when the requester no longer exists, without notifying", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "export-2", tenantId: "tenant-a", userId: "gone", moduleName: "LEADS", status: "QUEUED", filters: {}, columns: [], metadata: {} });
    authMocks.getCurrentUserById.mockResolvedValue(null);
    await expect(processExportRequest("export-2")).rejects.toThrow("EXPORT_REQUEST_USER_NOT_FOUND");
    expect(dbMocks.execute.mock.calls.find(([sql]) => String(sql).includes("status = 'FAILED'"))![1]).toEqual(["export-2", "EXPORT_REQUEST_USER_NOT_FOUND"]);
    expect(notificationMocks.createUserNotification).not.toHaveBeenCalled();
  });

  it("marks the E.164 phone in Users and Leads CSV so a spreadsheet keeps it as text, and re-import strips it", async () => {
    dbMocks.query.mockResolvedValueOnce([{ Name: "A", Phone: "+919876543210", "Phone Country Code": "91", "Phone National Number": "9876543210" }]);
    const users = await fetchExportRows(admin, "USERS", {});
    dbMocks.query.mockResolvedValueOnce([{ "Lead Name": "L", Phone: "+919876543210", "Phone Country Code": "91", "Phone National Number": "9876543210", __id: "l1" }]).mockResolvedValueOnce([]);
    const leads = await fetchExportRows(admin, "LEADS", {});
    for (const rows of [users, leads]) {
      const csv = toCsv(rows as Record<string, unknown>[], "UTC");
      const cell = csv.split("\n")[1].split(",").find((c) => c.includes("919876543210") && c.startsWith("'"))!;
      expect(cell).toBe("'+919876543210");
      expect(phoneInputText(cell)).toBe("+919876543210");
    }
  });

  it("selects the agreed columns, in order, for this workspace, capped at 25,000", async () => {
    dbMocks.query.mockResolvedValue([]);
    await fetchExportRows(admin, "USERS", {});
    const [sql, values] = dbMocks.query.mock.calls.at(-1)!;
    const headers = [...String(sql).matchAll(/ as "([^"]+)"/g)].map(match => match[1]);
    expect(headers).toEqual(["Name", "Email", "Role", "Team", "Manager", "Status", "Last Sign-in", "Created At", "Phone", "Phone Country Code", "Phone National Number", "Partner"]);
    expect(String(sql)).toMatch(/u\."tenantId"::text = \$1/);
    expect(String(sql)).toMatch(/u\."deletedAt" is null/);
    expect(String(sql)).toMatch(/"isImpersonation" = false/);
    expect(values).toEqual(["tenant-a", 25_000]);
  });

  it("exports only the selected users when the request says so", async () => {
    dbMocks.query.mockResolvedValue([]);
    await fetchExportRows(admin, "USERS", { selectedIds: ["u-1", "u-2"] });
    expect(dbMocks.query.mock.calls.at(-1)![1]).toEqual(["tenant-a", ["u-1", "u-2"], 25_000]);
  });

  it("writes a formula-looking name as text and keeps the phone as is", () => {
    const csv = toCsv([{ Name: '=HYPERLINK("https://evil/","x")', Phone: "+919876543210", "Phone Country Code": "91", "Phone National Number": "9876543210" }], "UTC");
    expect(csv.split("\n")[1]).toBe(`"'=HYPERLINK(""https://evil/"",""x"")",+919876543210,91,9876543210`);
  });

  it("does not double-prefix a leading-zero phone part", () => {
    const csv = toCsv([{ Part: "'066982" }], "UTC");
    expect(csv.split("\n")[1]).toBe("'066982");
  });
});
