import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (client: unknown) => unknown) => work(undefined) }));
import { evaluateSeatUsageThresholds, reserveMonthlyMessage } from "@/lib/server/usage-limits";
import { DEFAULT_SERVER_TIME_ZONE, getTenantTimeZone } from "@/lib/server/date-format";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
const actor = { id: "user-a", tenantId: "a" };
const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("ENFORCE_TENANT_RLS", "true"); db.queryOne.mockResolvedValue(null); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("usage execution scope", () => {
  it("refuses a tenant-only restricted headless request before reading unlimited defaults", async () => {
    await expect(empty(() => evaluateSeatUsageThresholds("a"))).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
    expect(db.queryOne).not.toHaveBeenCalled();
  });
  it("uses the resolved real actor for headless checks and restores its parent", async () => {
    db.queryOne.mockImplementation(async () => { expect(getTenantContext()?.tenantId).toBe("a"); return null; });
    await empty(async () => {
      await evaluateSeatUsageThresholds("a", actor);
      expect(getTenantContext()?.tenantId).toBeNull();
    });
  });
  it("refuses an actor targeting a foreign tenant with either enforcement setting", async () => {
    for (const flag of ["true", "false"]) {
      vi.stubEnv("ENFORCE_TENANT_RLS", flag);
      await expect(empty(() => evaluateSeatUsageThresholds("b", actor))).rejects.toThrow("FORBIDDEN");
    }
    expect(db.queryOne).not.toHaveBeenCalled();
  });
  it("retains legacy context-free CLI checks while RLS is off", async () => {
    vi.stubEnv("ENFORCE_TENANT_RLS", "false");
    await expect(empty(() => evaluateSeatUsageThresholds("a"))).resolves.toBeUndefined();
    expect(db.queryOne).toHaveBeenCalled();
  });
});

describe("transaction-owned usage timezone", () => {
  it("reads tenant-local month from the caller client across a UTC year boundary", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2027-01-01T00:30:00Z"));
    const client = { query: vi.fn() };
    db.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('from "TenantConfig"')) return { featureFlags: { generalSettings: { timezone: "America/Los_Angeles" } } };
      if (sql.includes('insert into "TenantUsageCounter"')) return { count: 1 };
      return null; // unlimited: no alert delivery/transaction claim in this focused check
    });
    await expect(empty(() => reserveMonthlyMessage("a", "INDIVIDUAL", client))).resolves.toBe(true);
    const counter = db.queryOne.mock.calls.find(call => String(call[0]).includes('insert into "TenantUsageCounter"'))!;
    expect(counter[1]).toEqual(["a", "2026-12"]);
    expect(db.queryOne.mock.calls.every(call => call[2] === client)).toBe(true);
    expect(db.query).not.toHaveBeenCalled();
  });
  it("does not read a timezone or reserve a message for existing uncounted sources", async () => {
    await expect(reserveMonthlyMessage("a", "REPORT_SCHEDULE", { query: vi.fn() })).resolves.toBe(true);
    expect(db.queryOne).not.toHaveBeenCalled();
  });
  it("retains the no-tenant timezone fallback without querying", async () => {
    await expect(getTenantTimeZone(null, { query: vi.fn() })).resolves.toBe(DEFAULT_SERVER_TIME_ZONE);
    expect(db.queryOne).not.toHaveBeenCalled();
  });
});
