import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ execute: vi.fn(), executeAsSystem: vi.fn(), queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { createUserNotification, createUserNotificationForActor, createPlatformAdminNotification } from "@/lib/server/notifications";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";

const actor = { id: "u1", tenantId: "t1" };
const input = { tenantId: "t1", userId: "u2", title: "Task due", message: "Check task", category: "TASKS" as const };
const scope = <T>(tenantId: string | null, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: tenantId ? actor.id : null, roleId: null }, work);
beforeEach(() => { vi.stubEnv("ENFORCE_TENANT_RLS", "true"); vi.clearAllMocks(); db.execute.mockResolvedValue(1); db.executeAsSystem.mockResolvedValue(1); });
afterEach(() => vi.unstubAllEnvs());

describe("notification execution contracts (preferences/ownership also tested on real PostgreSQL)", () => {
  it("refuses unscoped restricted writes rather than trusting input tenant", async () => {
    await expect(scope(null, () => createUserNotification(input))).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
    expect(db.execute).not.toHaveBeenCalled();
  });
  it("refuses foreign ambient tenant with either RLS setting", async () => {
    for (const flag of ["true", "false"]) {
      vi.stubEnv("ENFORCE_TENANT_RLS", flag);
      await expect(scope("foreign", () => createUserNotification(input))).rejects.toThrow("FORBIDDEN");
    }
    expect(db.execute).not.toHaveBeenCalled();
  });
  it("passes a caller's client without opening another connection", async () => {
    const client = { query: vi.fn() };
    await scope(null, () => createUserNotification(input, client));
    expect(db.execute).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(["t1", "u2", "TASKS"]), client);
    expect(db.executeAsSystem).not.toHaveBeenCalled();
  });
  it("establishes only the resolved actor's tenant and restores parent context", async () => {
    await scope(null, async () => {
      db.execute.mockImplementationOnce(async () => { expect(getTenantContext()?.tenantId).toBe("t1"); return 1; });
      await createUserNotificationForActor(actor, input);
      expect(getTenantContext()?.tenantId).toBeNull();
      await expect(createUserNotificationForActor(actor, { ...input, tenantId: "foreign" })).rejects.toThrow("FORBIDDEN");
    });
  });
  it("routes platform-only notices through the bounded platform destination", async () => {
    await createPlatformAdminNotification({ ...input, userId: "platform" });
    expect(db.executeAsSystem.mock.calls[0][1]).toEqual(expect.arrayContaining([null, "platform"]));
    expect(db.execute).not.toHaveBeenCalled();
    await expect(createUserNotificationForActor(actor, { ...input, tenantId: null })).rejects.toThrow("FORBIDDEN");
  });
  it("preserves context-free legacy CLI writes only while enforcement is off", async () => {
    vi.stubEnv("ENFORCE_TENANT_RLS", "false");
    await scope(null, () => createUserNotification(input));
    expect(db.execute).toHaveBeenCalledTimes(1);
  });
});
