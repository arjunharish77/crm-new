import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const legacy = { query: vi.fn(), release: vi.fn() };
  const runtime = { query: vi.fn(), release: vi.fn() };
  return { legacy, runtime, legacyConnect: vi.fn(async () => legacy), runtimeConnect: vi.fn(async () => runtime) };
});
vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({ connect: db.legacyConnect }),
  getRuntimePool: () => ({ connect: db.runtimeConnect }),
}));
import { RESTRICTED_CONTEXT_SQL, withRestrictedTenantTransaction, withTransaction } from "@/lib/db/transaction";

const safeRole = { superuser: false, bypass: false, createRole: false, createDatabase: false, ownsTables: false, ownsSchema: false, privilegedMembership: false, callableDefiner: false };

describe("restricted transactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("ENFORCE_TENANT_RLS", "false");
    vi.stubEnv("TENANT_DATABASE_URL", "postgresql://restricted@localhost/isolated-test");
    db.legacy.query.mockResolvedValue({ rows: [], command: "COMMIT" });
    db.runtime.query.mockImplementation(async (sql: string) => ({ rows: sql.includes("from pg_catalog.pg_roles") ? [safeRole] : [], command: sql === "commit" ? "COMMIT" : "SELECT" }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("keeps the legacy pool and SQL behavior when enforcement is off", async () => {
    await withTransaction({ id: "u", tenantId: "a" }, async () => "ok");
    expect(db.legacyConnect).toHaveBeenCalledOnce();
    expect(db.runtimeConnect).not.toHaveBeenCalled();
    expect(db.legacy.query.mock.calls.map(c => c[0])).toEqual(["begin", "select set_config($1, $2, true)", "select set_config($1, $2, true)", "commit"]);
  });

  it("routes explicit transactions through the verified runtime pool when enforcement is on", async () => {
    vi.stubEnv("ENFORCE_TENANT_RLS", "true");
    await expect(withTransaction({ id: "u", tenantId: "a", roleId: "r" }, async tx => {
      expect(tx).toBe(db.runtime);
      return "scoped";
    })).resolves.toBe("scoped");
    expect(db.legacyConnect).not.toHaveBeenCalled();
    // WP-3P F6: the three settings in one round trip, in this order.
    expect(db.runtime.query.mock.calls.filter(c => c[0].includes("set_config")).map(c => c[1])).toEqual([["a", "u", "r"]]);
    expect(db.runtime.query.mock.calls.find(c => c[0].includes("set_config"))![0]).toBe(RESTRICTED_CONTEXT_SQL);
    expect(db.runtime.release).toHaveBeenCalledOnce();
  });

  it("allows explicit restricted jobs while the global flag stays off", async () => {
    await withRestrictedTenantTransaction({ id: "job-user", tenantId: "a" }, async () => undefined);
    expect(db.runtimeConnect).toHaveBeenCalledOnce();
    expect(db.legacyConnect).not.toHaveBeenCalled();
  });

  it("requires an explicit restricted URL and tenant for tenant jobs", async () => {
    vi.stubEnv("TENANT_DATABASE_URL", "");
    await expect(withRestrictedTenantTransaction({ id: "u", tenantId: "a" }, async () => undefined)).rejects.toThrow("TENANT_DATABASE_URL_REQUIRED");
    await expect(withRestrictedTenantTransaction({ id: "u", tenantId: "" }, async () => undefined)).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
    expect(db.runtimeConnect).not.toHaveBeenCalled();
    expect(db.legacyConnect).not.toHaveBeenCalled();
  });

  it.each(["superuser", "bypass", "createRole", "createDatabase", "ownsTables", "ownsSchema", "privilegedMembership", "callableDefiner"] as const)("refuses a runtime role with %s privileges before application work", async key => {
    db.runtime.query.mockImplementation(async (sql: string) => ({ rows: sql.includes("from pg_catalog.pg_roles") ? [{ ...safeRole, [key]: true }] : [] }));
    const work = vi.fn();
    await expect(withRestrictedTenantTransaction({ id: "u", tenantId: "a" }, work)).rejects.toThrow("TENANT_RUNTIME_ROLE_UNSAFE");
    expect(work).not.toHaveBeenCalled();
    expect(db.runtime.query).toHaveBeenLastCalledWith("rollback");
    expect(db.runtime.release).toHaveBeenCalledOnce();
  });

  it("refuses missing role metadata instead of assuming that the role is safe", async () => {
    db.runtime.query.mockResolvedValue({ rows: [] });
    await expect(withRestrictedTenantTransaction({ id: "u", tenantId: "a" }, vi.fn())).rejects.toThrow("TENANT_RUNTIME_ROLE_UNSAFE");
  });

  it("clears all settings for a missing context rather than inheriting a pooled session's tenant", async () => {
    vi.stubEnv("ENFORCE_TENANT_RLS", "true");
    await withTransaction(null, async () => undefined);
    expect(db.runtime.query.mock.calls.filter(c => c[0].includes("set_config")).map(c => c[1])).toEqual([["", "", ""]]);
  });

  it("rolls back callback failures and rejects an aborted commit", async () => {
    await expect(withRestrictedTenantTransaction({ id: "u", tenantId: "a" }, async () => { throw new Error("failed"); })).rejects.toThrow("failed");
    db.runtime.query.mockImplementation(async (sql: string) => ({ rows: sql.includes("from pg_catalog.pg_roles") ? [safeRole] : [], command: sql === "commit" ? "ROLLBACK" : "SELECT" }));
    await expect(withRestrictedTenantTransaction({ id: "u", tenantId: "a" }, async () => "not saved")).rejects.toThrow("TRANSACTION_ROLLED_BACK");
  });
});
