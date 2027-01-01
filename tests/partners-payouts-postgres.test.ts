// Business-data tests use an enabled catalog; combined gate behavior is tested separately.
vi.mock("@/lib/server/module-entitlements", () => ({isModuleEnabledForTenant:vi.fn().mockResolvedValue(true)}));
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
const readPrivateFileMock = vi.fn();

vi.mock("@/lib/db/access-mode", () => ({
  isPostgresMode: () => true,
}));

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
  execute: executeMock,
}));

vi.mock("@/lib/server/crm", () => ({
  createAuditLog: vi.fn(async () => null),
  automationConditionMatches: vi.fn(() => true),
}));

vi.mock("@/lib/storage/file-storage", () => ({
  readPrivateFile: readPrivateFileMock,
  writePrivateFile: vi.fn(async (path: string) => path),
}));

describe("direct Postgres partners, payouts, and invoices", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
    executeMock.mockReset();
    readPrivateFileMock.mockReset();
  });

  it("rolls multiple partner logins into one organization, on the caller's transaction", async () => {
    queryOneMock.mockImplementation(async (_sql: string, [, userId]: string[]) => ({ userId, partnerOrganizationId: "org-1", status: "ACTIVE" }));
    queryMock.mockResolvedValue([
      { userId: "partner-primary", partnerLoginRole: "PRIMARY", status: "ACTIVE" },
      { userId: "partner-finance", partnerLoginRole: "FINANCE", status: "ACTIVE" },
    ]);
    const { resolvePartnerRollupTargets } = await import("@/lib/server/partner-access");
    const client = { query: vi.fn() };
    const targets = await resolvePartnerRollupTargets("tenant-1", ["partner-finance", "partner-primary"], client);
    expect([...targets.values()].map((target) => [target.partnerId, target.partnerOrganizationId])).toEqual([["partner-primary", "org-1"], ["partner-primary", "org-1"]]);
    for (const call of [...queryMock.mock.calls, ...queryOneMock.mock.calls]) expect(call[2]).toBe(client);
  });

  it("returns local invoice PDF bytes in Postgres mode", async () => {
    queryOneMock
      .mockResolvedValueOnce({
      id: "invoice-1",
      partnerId: "partner-primary",
      pdfStoragePath: "partner-invoices/tenant-1/partner-primary/invoice-1.pdf",
    }).mockResolvedValueOnce({
      storageKey: "partner-invoices/tenant-1/partner-primary/invoice-1.pdf",
      contentType: "application/pdf",
    });
    readPrivateFileMock.mockResolvedValueOnce(Buffer.from("%PDF-1.4"));

    const { getPartnerInvoicePdfSignedUrl } = await import("@/lib/server/partner-invoices");
    const result = await getPartnerInvoicePdfSignedUrl({ id: "partner-primary", tenantId: "tenant-1" }, "invoice-1");

    expect(result).toMatchObject({ partnerId: "partner-primary", contentType: "application/pdf" });
    expect((result as any).file.toString()).toBe("%PDF-1.4");
    expect(readPrivateFileMock).toHaveBeenCalledWith("partner-invoices/tenant-1/partner-primary/invoice-1.pdf");
  });

  it("gives no file, and draws none, for somebody whose invoice it isn't", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "invoice-1", partnerId: "partner-primary", invoiceNumber: "INV-1", pdfStoragePath: null });
    const { getPartnerInvoicePdfSignedUrl } = await import("@/lib/server/partner-invoices");
    expect(await getPartnerInvoicePdfSignedUrl({ id: "partner-other", tenantId: "tenant-1" }, "invoice-1")).toMatchObject({ partnerId: "partner-primary", file: null });
    expect(queryOneMock).toHaveBeenCalledTimes(1);
    expect(readPrivateFileMock).not.toHaveBeenCalled();
  });

  it("matches payout targeting by team and sales group without Supabase", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "user-1", teamId: "team-1" });

    const { userMatchesTargetingConfig } = await import("@/lib/server/partner-access");
    await expect(
      userMatchesTargetingConfig(
        "tenant-1",
        "user-1",
        { mode: "SELECTED", userIds: [], teamIds: ["team-1"], salesGroupIds: [], partnerOrganizationIds: [] },
        "ALL_PARTNERS",
      ),
    ).resolves.toBe(true);

    expect(queryOneMock.mock.calls[0][0]).toContain('from "User"');
  });
});
