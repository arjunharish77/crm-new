import { afterEach, beforeEach, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ execute: vi.fn(), queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { writeAuditRow } from "@/lib/server/audit-write";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
const actor = { id: "user-a", tenantId: "a" };
const row = { action: "UPDATE", entityType: "LEAD", entityId: "lead-a" };
beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("ENFORCE_TENANT_RLS", "true"); db.execute.mockResolvedValue(1); });
afterEach(() => vi.unstubAllEnvs());
it("establishes real actor scope for standalone audit and restores its parent", async () => {
  await runWithTenantContext({ tenantId: null, userId: null, roleId: null }, async () => {
    db.execute.mockImplementationOnce(async () => { expect(getTenantContext()?.tenantId).toBe("a"); return 1; });
    await writeAuditRow(actor, row);
    expect(getTenantContext()?.tenantId).toBeNull();
  });
});
it("refuses foreign ambient tenant without a verified platform actor", async () => {
  await expect(runWithTenantContext({ tenantId: "b", userId: "other", roleId: null }, () => writeAuditRow(actor, row))).rejects.toThrow("FORBIDDEN");
  expect(db.execute).not.toHaveBeenCalled();
});
it("rejects a zero-row actor/transaction scope match instead of reporting audit success", async () => {
  db.execute.mockResolvedValueOnce(0);
  await expect(writeAuditRow(actor, row)).rejects.toThrow("AUDIT_ACTOR_SCOPE_INVALID");
});
it("requires saved platform membership and keeps audit source plus real user id", async () => {
  db.queryOneAsSystem.mockResolvedValue(null);
  await expect(writeAuditRow({ ...actor, isPlatformAdmin: true }, row)).rejects.toThrow("FORBIDDEN");
  db.queryOneAsSystem.mockResolvedValue({ id: "membership" });
  await writeAuditRow({ ...actor, isPlatformAdmin: true, apiKeyId: "key", changeSource: { kind: "SCIM" } }, row);
  expect(db.execute.mock.calls[0][1][2]).toBe(actor.id);
  expect(db.execute.mock.calls[0][1][9]).toEqual({ apiKeyId: "key", source: { kind: "SCIM" } });
});
it("reuses the client so a caller rollback includes its audit", async () => {
  const client = { query: vi.fn() };
  await writeAuditRow(actor, row, client);
  expect(db.execute).toHaveBeenCalledWith(expect.any(String), expect.any(Array), client);
});
it("does not invent a null-tenant AuditLog scope or a synthetic User foreign key", async () => {
  await expect(writeAuditRow({ id: "system", tenantId: null }, row)).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
  expect(db.execute).not.toHaveBeenCalled();
});

it("reuses the held owner client for platform membership checks while RLS is off", async () => {
  vi.stubEnv("ENFORCE_TENANT_RLS", "false");
  db.queryOneAsSystem.mockResolvedValue({ id: "membership" });
  const client = { query: vi.fn() };
  await writeAuditRow({ ...actor, isPlatformAdmin: true }, row, client);
  expect(db.queryOneAsSystem).toHaveBeenCalledWith(expect.any(String), [actor.id], client);
  expect(db.execute).toHaveBeenCalledWith(expect.any(String), expect.any(Array), client);
});
