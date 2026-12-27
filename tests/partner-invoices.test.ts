import { describe, it, expect, vi, beforeEach } from "vitest";

const { queryOneMock, queryMock } = vi.hoisted(() => ({
  queryOneMock: vi.fn(),
  queryMock: vi.fn(),
}));

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
  queryOneAsSystem: queryOneMock,
}));
vi.mock("@/lib/server/crm", () => ({
  createAuditLog: vi.fn(async () => null),
}));
vi.mock("@/lib/server/payouts", () => ({
  getPartnerPayoutSettingsForTenant: vi.fn(async () => ({})),
}));
vi.mock("@/lib/server/partner-access", () => ({
  getPayoutVisiblePartnerUserIds: vi.fn(async () => []),
  resolvePartnerRollupTarget: vi.fn(async () => ({ memberUserIds: [] })),
}));
vi.mock("@/lib/storage/file-storage", () => ({
  readPrivateFile: vi.fn(),
  writePrivateFile: vi.fn(),
}));
vi.mock("@/lib/repositories/files-postgres", () => ({
  getFileObjectForEntity: vi.fn(),
  upsertFileObjectForTenant: vi.fn(),
}));

import {
  formatInvoiceNumber,
  getCurrentFinancialYear,
  computeTaxSplit,
  cancelAndReissuePartnerInvoice,
} from "@/lib/server/partner-invoices";

describe("formatInvoiceNumber", () => {
  it("simple {prefix}-{counter} pattern", () => {
    expect(formatInvoiceNumber("{prefix}-{counter}", { prefix: "INV", counter: 1, fy: "" })).toBe("INV-1");
    expect(formatInvoiceNumber("{prefix}-{counter}", { prefix: "INV", counter: 42, fy: "" })).toBe("INV-42");
  });

  it("zero-pads the counter when a width is specified", () => {
    expect(formatInvoiceNumber("{prefix}/{counter:04d}", { prefix: "INV", counter: 7, fy: "" })).toBe("INV/0007");
    expect(formatInvoiceNumber("{counter:03d}", { prefix: "INV", counter: 1234, fy: "" })).toBe("1234"); // wider than pad width, unchanged
  });

  it("includes the financial year when the pattern references it", () => {
    expect(formatInvoiceNumber("{prefix}/{fy}/{counter:04d}", { prefix: "INV", counter: 3, fy: "2026-27" })).toBe(
      "INV/2026-27/0003"
    );
  });

  it("leaves unrecognized placeholders untouched", () => {
    expect(formatInvoiceNumber("{prefix}-{unknown}", { prefix: "INV", counter: 1, fy: "" })).toBe("INV-{unknown}");
  });
});

describe("getCurrentFinancialYear — Indian FY (Apr 1 - Mar 31)", () => {
  it("a date in January belongs to the FY that started the previous April", () => {
    expect(getCurrentFinancialYear(new Date("2026-01-15T00:00:00.000Z"))).toBe("2025-26");
  });

  it("March 31 is still the previous FY", () => {
    expect(getCurrentFinancialYear(new Date("2026-03-31T23:59:59.000Z"))).toBe("2025-26");
  });

  it("April 1 rolls into the new FY", () => {
    expect(getCurrentFinancialYear(new Date("2026-04-01T00:00:00.000Z"))).toBe("2026-27");
  });

  it("a date in December belongs to the FY that started that same year's April", () => {
    expect(getCurrentFinancialYear(new Date("2026-12-25T00:00:00.000Z"))).toBe("2026-27");
  });

  it("rolls the short year correctly across a century boundary", () => {
    expect(getCurrentFinancialYear(new Date("2099-06-01T00:00:00.000Z"))).toBe("2099-00");
  });
});

describe("computeTaxSplit — GST place-of-supply logic", () => {
  it("unregistered supplier: no GST at all, total equals taxable value", () => {
    const result = computeTaxSplit(1000, 18, "Karnataka", "Karnataka", false);
    expect(result).toEqual({ cgstAmount: 0, sgstAmount: 0, igstAmount: 0, totalAmount: 1000 });
  });

  it("same state: splits evenly into CGST + SGST, no IGST", () => {
    const result = computeTaxSplit(1000, 18, "Karnataka", "Karnataka", true);
    expect(result.cgstAmount).toBe(90);
    expect(result.sgstAmount).toBe(90);
    expect(result.igstAmount).toBe(0);
    expect(result.totalAmount).toBe(1180);
  });

  it("different states: full rate as IGST, no CGST/SGST", () => {
    const result = computeTaxSplit(1000, 18, "Karnataka", "Maharashtra", true);
    expect(result.cgstAmount).toBe(0);
    expect(result.sgstAmount).toBe(0);
    expect(result.igstAmount).toBe(180);
    expect(result.totalAmount).toBe(1180);
  });

  it("state comparison is case/whitespace insensitive", () => {
    const result = computeTaxSplit(1000, 18, "  karnataka ", "KARNATAKA", true);
    expect(result.igstAmount).toBe(0);
    expect(result.cgstAmount).toBe(90);
  });

  it("rounds to the nearest paisa rather than accumulating drift", () => {
    // 5.5% of 333 same-state -> 18.315 total tax -> 9.1575 each way -> rounds to 9.16 each
    const result = computeTaxSplit(333, 5.5, "Delhi", "Delhi", true);
    expect(result.cgstAmount).toBe(9.16);
    expect(result.sgstAmount).toBe(9.16);
  });

  it("treats a missing supplier or recipient state as different states (never silently assumes same-state)", () => {
    const result = computeTaxSplit(1000, 18, null, "Karnataka", true);
    expect(result.igstAmount).toBe(180);
    expect(result.cgstAmount).toBe(0);
  });
});

describe("cancelAndReissuePartnerInvoice — entitlement gating ordering", () => {
  beforeEach(() => {
    queryOneMock.mockReset();
    queryMock.mockReset();
  });

  it("rejects the cancellation before writing any state when Payouts is disabled for the tenant", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
      // If the gate check didn't run first, the code would reach this select next --
      // returning a real row here would let the bug (cancel-before-gate) proceed further.
      if (String(sql).includes('from "PartnerInvoice"')) return { id: "invoice-1", status: "ISSUED", payoutId: "payout-1" };
      return null;
    });

    await expect(
      cancelAndReissuePartnerInvoice(
        { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true },
        "invoice-1",
        "Wrong amount",
      ),
    ).rejects.toThrow("FEATURE_DISABLED");

    // The concrete regression this guards against: no cancellation UPDATE should ever
    // be issued for a disabled tenant, not even a since-reverted one.
    expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes('set "status" = \'CANCELLED\''))).toBe(false);
  });
});

describe("listPartnerInvoiceHistoryForPayout", () => {
  it("answers only while the workspace has Payouts on", async () => {
    const { listPartnerInvoiceHistoryForPayout } = await import("@/lib/server/partner-invoices");
    let status = "DISABLED";
    queryOneMock.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('from "TenantModuleEntitlement"') ? { status } : null));
    queryMock.mockReset().mockResolvedValue([{ id: "invoice-1" }]);
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
    await expect(listPartnerInvoiceHistoryForPayout(admin, "payout-1")).rejects.toThrow("FEATURE_DISABLED");
    expect(queryMock.mock.calls.some(([sql]) => String(sql).includes('from "PartnerInvoice"'))).toBe(false);
    status = "ENABLED";
    await expect(listPartnerInvoiceHistoryForPayout(admin, "payout-1")).resolves.toEqual([{ id: "invoice-1" }]);
  });
});

describe("the download link of an invoice", () => {
  it("works without signing in, and stops working when Payouts is switched off (27 Dec 2026)", async () => {
    vi.stubEnv("FILE_DOWNLOAD_SIGNING_SECRET", "a-secret-for-this-test-only");
    const { getPartnerInvoiceDownloadByToken } = await import("@/lib/server/partner-invoices");
    const { generateSignedDownloadToken } = await import("@/lib/server/signed-urls");
    const { readPrivateFile } = await import("@/lib/storage/file-storage");
    const { getTenantContext } = await import("@/lib/db/tenant-context");
    let status = "ENABLED";
    queryOneMock.mockReset().mockImplementation(async (sql: string) => {
      if (String(sql).includes('from "TenantModuleEntitlement"')) return { status };
      if (String(sql).includes('from "PartnerInvoice"')) return { id: "invoice-1", tenantId: "tenant-1", partnerId: null, invoiceNumber: "INV-1", pdfStoragePath: "invoice-1.pdf" };
      return null;
    });
    const readIn: unknown[] = [];
    vi.mocked(readPrivateFile).mockReset().mockImplementation(async () => { readIn.push(getTenantContext()?.tenantId); return Buffer.from("pdf"); });
    const { token } = generateSignedDownloadToken("partner-invoice", "invoice-1", 3600);
    await expect(getPartnerInvoiceDownloadByToken("invoice-1", token)).resolves.toMatchObject({ filename: "Invoice-INV-1.pdf" });
    status = "DISABLED";
    await expect(getPartnerInvoiceDownloadByToken("invoice-1", token)).rejects.toThrow("FEATURE_DISABLED:payoutsEnabled");
    expect(readIn).toEqual(["tenant-1"]); // Read once, as that workspace.
    vi.unstubAllEnvs();
  });
});

describe("generateCycleFinanceCsv", () => {
  it("refuses a partner, who would otherwise see every partner's payout in the cycle", async () => {
    const { generateCycleFinanceCsv } = await import("@/lib/server/partner-invoices");
    queryMock.mockClear();
    await expect(generateCycleFinanceCsv({ id: "p1", tenantId: "t1", isPartner: true } as any, "cycle-1")).rejects.toThrow("FORBIDDEN");
    await expect(generateCycleFinanceCsv({ id: "p2", tenantId: "t1", role: { permissions: { isPartnerRole: true } } } as any, "cycle-1")).rejects.toThrow("FORBIDDEN");
    expect(queryMock).not.toHaveBeenCalled();
  });
});
