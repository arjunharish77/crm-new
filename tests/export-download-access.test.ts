import { beforeEach, describe, expect, it, vi } from "vitest";

// Old parked minors (25 Dec 2026): a built export is handed out only to someone who could still ask
// for it (final-review messaging M-16), and a build that fails after writing its file removes the file.

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (v: unknown) => v };
});
const storageMocks = vi.hoisted(() => ({ writePrivateFile: vi.fn(), readPrivateFile: vi.fn(), deletePrivateFile: vi.fn() }));
const txMocks = vi.hoisted(() => ({ withTransaction: vi.fn() }));
const authMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn(), exportCustomReportFileForTenant: vi.fn(), exportFormSubmissionsForTenant: vi.fn() }));
const reportMocks = vi.hoisted(() => ({ getCustomReportForTenant: vi.fn(), customReportVisibilityClause: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/db/transaction", () => txMocks);
vi.mock("@/lib/storage/file-storage", () => storageMocks);
vi.mock("@/lib/server/job-queue", () => ({ enqueueExportJob: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => authMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/repositories/reports-dashboards-postgres", () => reportMocks);
vi.mock("@/lib/server/partner-invoices", () => ({ generateCycleFinanceCsv: vi.fn() }));
vi.mock("@/lib/server/inbuilt-reports", () => ({}));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));

import { getExportDownloadByToken, getExportDownloadForUser, mintExportDownloadToken, processExportRequest } from "@/lib/server/exports";
import { generateSignedDownloadToken } from "@/lib/server/signed-urls";

const rep = { id: "rep-1", tenantId: "tenant-a", isTenantAdmin: false, role: { permissions: { recordAccess: "OWN" } } };
const repWithoutLeads = { ...rep, role: { permissions: { recordAccess: "OWN", modules: { leads: "none" } } } };
const builtLeadsExport = {
  id: "export-1", tenantId: "tenant-a", userId: "rep-1", status: "COMPLETED", moduleName: "LEADS", filters: {},
  fileObjectId: "file-1", storageKey: "exports/tenant-a/rep-1/leads.csv", originalFilename: "leads.csv", contentType: "text/csv", expiresAt: null,
};

/** Answers by what the statement reads, so a test doesn't depend on the order of the lookups. */
function routeQueryOne(rows: { exportRequest?: unknown; fileObject?: unknown }) {
  dbMocks.queryOne.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('from "User" u')) return { status: "ACTIVE", tenantStatus: "ACTIVE" }; // the account is still on
    if (text.includes('from "FileObject"')) return rows.fileObject ?? null;
    if (text.includes('"ExportRequest"')) return rows.exportRequest ?? null;
    return null;
  });
}

beforeEach(() => {
  Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
  Object.values(storageMocks).forEach((mock) => mock.mockReset());
  storageMocks.readPrivateFile.mockResolvedValue(Buffer.from("id,name\n"));
  storageMocks.deletePrivateFile.mockResolvedValue(undefined);
  txMocks.withTransaction.mockReset();
  authMocks.getCurrentUserById.mockReset();
  crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  crmMocks.exportCustomReportFileForTenant.mockReset();
  reportMocks.getCustomReportForTenant.mockReset();
  dbMocks.query.mockResolvedValue([]);
  dbMocks.execute.mockResolvedValue(1);
  vi.stubEnv("FILE_DOWNLOAD_SIGNING_SECRET", `unit-${Math.random().toString(36).slice(2)}-${Date.now()}`);
});

describe("downloading a built export checks the export right again", () => {
  it("gives the file to someone who may still export the module", async () => {
    routeQueryOne({ exportRequest: builtLeadsExport });
    const file = await getExportDownloadForUser(rep, "export-1");
    expect(file.filename).toBe("leads.csv");
    expect(storageMocks.readPrivateFile).toHaveBeenCalledWith("exports/tenant-a/rep-1/leads.csv");
  });

  it("refuses someone whose role lost the module since the file was built, without reading the file", async () => {
    routeQueryOne({ exportRequest: builtLeadsExport });
    await expect(getExportDownloadForUser(repWithoutLeads, "export-1")).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(storageMocks.readPrivateFile).not.toHaveBeenCalled();
    expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("refuses an admin-only file (audit log) to someone who is no longer an admin", async () => {
    routeQueryOne({ exportRequest: { ...builtLeadsExport, moduleName: "AUDIT_LOGS" } });
    await expect(getExportDownloadForUser(rep, "export-1")).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(storageMocks.readPrivateFile).not.toHaveBeenCalled();
  });

  it("refuses when the workspace module of the file was switched off", async () => {
    routeQueryOne({ exportRequest: { ...builtLeadsExport, moduleName: "OPPORTUNITIES" } });
    await expect(getExportDownloadForUser({ ...rep, moduleEntitlements: { OPPORTUNITIES: "DISABLED" } } as never, "export-1")).rejects.toThrow("EXPORT_NOT_ALLOWED");
  });

  it("does not make a shareable link for a file the person may no longer export", async () => {
    routeQueryOne({ exportRequest: builtLeadsExport });
    await expect(mintExportDownloadToken(repWithoutLeads, "export-1")).rejects.toThrow("EXPORT_NOT_ALLOWED");
    await expect(mintExportDownloadToken(rep, "export-1")).resolves.toMatchObject({ token: expect.any(String) });
  });

  it("a shareable link works while its requester may export, and stops when they may not", async () => {
    const { token } = generateSignedDownloadToken("export-request", "export-1", 600);
    routeQueryOne({ exportRequest: builtLeadsExport });

    authMocks.getCurrentUserById.mockResolvedValue(rep);
    await expect(getExportDownloadByToken("export-1", token)).resolves.toMatchObject({ filename: "leads.csv" });

    storageMocks.readPrivateFile.mockClear();
    authMocks.getCurrentUserById.mockResolvedValue(repWithoutLeads);
    await expect(getExportDownloadByToken("export-1", token)).rejects.toThrow("EXPORT_NOT_ALLOWED");
    // The requester's account was removed, or they moved to another workspace.
    authMocks.getCurrentUserById.mockResolvedValue(null);
    await expect(getExportDownloadByToken("export-1", token)).rejects.toThrow("EXPORT_NOT_ALLOWED");
    authMocks.getCurrentUserById.mockResolvedValue({ ...rep, tenantId: "tenant-b" });
    await expect(getExportDownloadByToken("export-1", token)).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(storageMocks.readPrivateFile).not.toHaveBeenCalled();
  });

  it("a shareable link stops when its requester's account is switched off", async () => {
    const { token } = generateSignedDownloadToken("export-request", "export-1", 600);
    authMocks.getCurrentUserById.mockResolvedValue(rep);
    dbMocks.queryOne.mockImplementation(async (sql: string) => (String(sql).includes('from "User" u') ? { status: "INACTIVE", tenantStatus: "ACTIVE" } : builtLeadsExport));
    await expect(getExportDownloadByToken("export-1", token)).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(storageMocks.readPrivateFile).not.toHaveBeenCalled();
  });
});

describe("an export that fails after its file is written", () => {
  const queued = { id: "export-9", tenantId: "tenant-a", userId: "rep-1", moduleName: "REPORTS", exportType: "CSV", status: "QUEUED", filters: { reportKind: "CUSTOM", customReportId: "report-1" }, columns: [], metadata: {}, attempts: 0 };

  function arrange(fileObject: unknown) {
    authMocks.getCurrentUserById.mockResolvedValue(rep);
    reportMocks.getCustomReportForTenant.mockResolvedValue({ id: "report-1", config: {} });
    crmMocks.exportCustomReportFileForTenant.mockResolvedValue({ csv: "name\nAsha\n", partial: false });
    storageMocks.writePrivateFile.mockImplementation(async (storageKey: string) => ({ driver: "local", bucket: "exports", storageKey, contentType: "text/csv", byteSize: 10, checksum: "x" }));
    txMocks.withTransaction.mockRejectedValue(new Error("could not save the file's rows"));
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "FileObject"')) return fileObject;
      if (text.includes("status = 'RUNNING'")) return { ...queued, status: "RUNNING", attempts: 1 }; // the claim
      if (text.includes('"ExportRequest"')) return queued;
      return null;
    });
  }

  it("removes the file, since no row points at it", async () => {
    arrange(null);
    await expect(processExportRequest("export-9")).rejects.toThrow("could not save the file's rows");
    const writtenKey = storageMocks.writePrivateFile.mock.calls[0][0];
    expect(String(writtenKey)).toMatch(/^exports\/tenant-a\/rep-1\/custom-report-/);
    expect(storageMocks.deletePrivateFile).toHaveBeenCalledWith(writtenKey);
    expect(dbMocks.execute.mock.calls.some((call) => String(call[0]).includes("status = 'FAILED'"))).toBe(true);
  });

  it("keeps the file when a row points at it after all (another run of the same export finished)", async () => {
    arrange({ id: "file-7" });
    await expect(processExportRequest("export-9")).rejects.toThrow("could not save the file's rows");
    expect(storageMocks.deletePrivateFile).not.toHaveBeenCalled();
  });

  it("removes nothing when the build fails before a file is written", async () => {
    arrange(null);
    crmMocks.exportCustomReportFileForTenant.mockRejectedValue(new Error("report failed"));
    await expect(processExportRequest("export-9")).rejects.toThrow("report failed");
    expect(storageMocks.writePrivateFile).not.toHaveBeenCalled();
    expect(storageMocks.deletePrivateFile).not.toHaveBeenCalled();
  });
});
