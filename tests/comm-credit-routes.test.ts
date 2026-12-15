import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-I: credit route authorization and error mapping. Super Admin only for every
// write (each needs a reason and is audited); Tenant Admin read only, workspace from the session.
// The SQL itself is exercised on PostgreSQL 16 by scripts/comm-credit-ledger-smoke.ts.

const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn(), requirePlatformAdmin: vi.fn() }));
const platform = vi.hoisted(() => ({
  queries: [] as string[],
  withPlatformAdminTransaction: vi.fn(async (_actor: any, _scope: any, work: any) => work({
    query: vi.fn(async (sql: string) => {
      platform.queries.push(sql.replace(/\s+/g, " ").trim());
      if (/from "Tenant" where id/.test(sql)) return { rowCount: 1, rows: [{ id: "t-1" }] };
      if (/pg_locks/.test(sql)) return { rowCount: 1, rows: [{ held: true }] };
      if (/select now\(\) as now/.test(sql)) return { rowCount: 1, rows: [{ now: new Date("2026-12-13T10:00:00Z") }] };
      if (/from "CommunicationCreditAccount"/.test(sql)) return { rowCount: 1, rows: [{ currency: "INR", includedQuotaPerPeriod: "0", postpaidEnabled: false, postpaidCapCredits: "0" }] };
      return { rowCount: 0, rows: [] };
    }),
  })),
  writePlatformAuditRow: vi.fn(async () => "p-1"),
  writePlatformTenantCopy: vi.fn(async () => "c-1"),
}));

vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/platform-audit", () => platform);
vi.mock("@/lib/server/date-format", async (original) => ({ ...(await original<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));

const admin = { id: "admin-1", tenantId: null, isPlatformAdmin: true };
const json = (body: unknown) => new Request("http://local/api", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("Super Admin credit routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platform.queries.length = 0;
    auth.requirePlatformAdmin.mockResolvedValue(admin);
  });

  it("refuses non platform admins", async () => {
    auth.requirePlatformAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    const { POST } = await import("@/app/api/platform-admin/communications/credits/[tenantId]/route");
    const response = await POST(json({ action: "GRANT", credits: 10, reason: "pack" }), { params: Promise.resolve({ tenantId: "t-1" }) });
    expect(response.status).toBe(403);
    expect(platform.withPlatformAdminTransaction).not.toHaveBeenCalled();
  });

  it("requires a reason for every ledger change", async () => {
    const { POST } = await import("@/app/api/platform-admin/communications/credits/[tenantId]/route");
    for (const action of ["ACCOUNT", "GRANT", "ADJUST", "SETTLE"]) {
      const response = await POST(json({ action, credits: 10, includedQuotaPerPeriod: 1, postpaidEnabled: false, postpaidCapCredits: 0, amountMinor: 100, settlementKind: "PREPAID", bucketId: "b", deltaCredits: 1 }), { params: Promise.resolve({ tenantId: "t-1" }) });
      expect(response.status).toBe(400);
      expect((await response.json()).errorCode).toBe("REASON_REQUIRED");
    }
    expect(platform.writePlatformAuditRow).not.toHaveBeenCalled();
  });

  it("rejects an unknown action", async () => {
    const { POST } = await import("@/app/api/platform-admin/communications/credits/[tenantId]/route");
    const response = await POST(json({ action: "DELETE" }), { params: Promise.resolve({ tenantId: "t-1" }) });
    expect(response.status).toBe(400);
  });

  it("grants a prepaid pack with an audited, journaled write on the route's workspace (not the body's)", async () => {
    const { POST } = await import("@/app/api/platform-admin/communications/credits/[tenantId]/route");
    const response = await POST(json({ action: "GRANT", tenantId: "t-other", credits: 5000, amountMinor: 25000, reason: "Pack paid by transfer" }), { params: Promise.resolve({ tenantId: "t-1" }) });
    expect(response.status).toBe(201);
    expect(platform.withPlatformAdminTransaction.mock.calls[0][1]).toEqual({ tenantId: "t-1" });
    expect(platform.queries.some(sql => sql.startsWith('insert into "CommunicationCreditBucket"'))).toBe(true);
    expect(platform.queries.some(sql => sql.startsWith('insert into "CommunicationCreditEntry"'))).toBe(true);
    expect(platform.writePlatformAuditRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "COMMUNICATION_CREDIT_GRANTED", reason: "Pack paid by transfer", target: { type: "TENANT", id: "t-1", tenantId: "t-1" } }), expect.anything());
    expect(platform.writePlatformTenantCopy).toHaveBeenCalled();
  });

  it("refuses a backdated price version", async () => {
    const { POST } = await import("@/app/api/platform-admin/communications/credits/route");
    const response = await POST(json({ currency: "INR", unitPriceMinor: 3500, unitCredits: 1000, effectiveFrom: "2020-01-01T00:00:00Z", reason: "I3 prices" }));
    expect(response.status).toBe(400);
    expect((await response.json()).errorCode).toBe("INVALID_ARGUMENT");
  });

  it("creates a platform price version and audits it", async () => {
    const { POST } = await import("@/app/api/platform-admin/communications/credits/route");
    const response = await POST(json({ currency: "INR", unitPriceMinor: 3500, unitCredits: 1000, reason: "Owner input I3" }));
    expect(response.status).toBe(201);
    expect(platform.writePlatformAuditRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "COMMUNICATION_PRICE_VERSION_CREATED" }), expect.anything());
  });
});

describe("Tenant Admin credit view", () => {
  it("is refused to non admins and has no write method", async () => {
    auth.requireTenantAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    const route = await import("@/app/api/communications/credits/route");
    expect((await route.GET(new Request("http://local/api"))).status).toBe(403);
    expect(Object.keys(route)).toEqual(["GET"]);
  });
});
