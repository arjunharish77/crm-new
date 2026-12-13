import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), system: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: mocks.query, queryAsSystem: mocks.system }));
import { findNotificationRecipients, readNotificationBatch, readUnreadNotificationSnapshot } from "@/lib/server/notification-reader";
import { getTenantContext } from "@/lib/db/tenant-context";

beforeEach(() => { vi.clearAllMocks(); mocks.query.mockResolvedValue([]); mocks.system.mockResolvedValue([]); });
const scope = { userId: "u", tenantId: "a" };

describe("authorized notification reader", () => {
  it("discovers only bounded recipient metadata, without content", async () => {
    await findNotificationRecipients(["n"]);
    expect(mocks.system).toHaveBeenCalledWith('select id, "userId", "tenantId" from "Notification" where id = any($1::text[])', [["n"]]);
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("sets independent tenant context and explicit user/tenant/ID predicates", async () => {
    mocks.query.mockImplementation(async (sql: string, values: unknown[]) => {
      expect(getTenantContext()).toMatchObject({ tenantId: "a", userId: "u" });
      expect(sql).toContain('n."userId" = $1');
      expect(sql).toContain('n."tenantId" is not distinct from $2::text');
      expect(sql).toContain('n.id = any($3::text[])');
      expect(sql).toContain('u."deletedAt" is null');
      expect(sql).toContain("u.status = 'ACTIVE'");
      expect(sql).toContain("t.status = 'ACTIVE'");
      expect(sql).toContain('n."isRead" = false');
      expect(values).toEqual(["u", "a", ["n"]]);
      return [];
    });
    await readNotificationBatch(scope, ["n"]);
    expect(mocks.system).not.toHaveBeenCalled();
    expect(getTenantContext()).toBeNull();
  });
  it("rejects ordinary null-tenant readers, empty scopes and empty/oversized batches", async () => {
    expect(await readNotificationBatch({ userId: "u", tenantId: null }, ["n"])).toEqual([]);
    expect(await readNotificationBatch({ userId: "", tenantId: "a" }, ["n"])).toEqual([]);
    expect(await readNotificationBatch(scope, [])).toEqual([]);
    expect(await findNotificationRecipients([])).toEqual([]);
    await expect(readNotificationBatch(scope, Array(101).fill("n"))).rejects.toThrow("NOTIFICATION_BATCH_TOO_LARGE");
    await expect(findNotificationRecipients(Array(101).fill("n"))).rejects.toThrow("NOTIFICATION_BATCH_TOO_LARGE");
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.system).not.toHaveBeenCalled();
  });
  it("uses a separately guarded platform-only read for a verified platform subscriber", async () => {
    await readNotificationBatch({ userId: "p", tenantId: null, isPlatformAdmin: true }, ["n"]);
    expect(mocks.system).toHaveBeenCalledWith(expect.stringContaining('p."isActive" = true'), ["p", null, ["n"]]);
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("preserves the snapshot shape and strips routing metadata", async () => {
    mocks.query.mockResolvedValue([{ id: "n", userId: "u", tenantId: "a", title: "Title", message: "Message", data: {}, createdAt: "today" }]);
    expect(await readUnreadNotificationSnapshot(scope)).toEqual([{ id: "n", title: "Title", message: "Message", data: {}, createdAt: "today" }]);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining('limit 20'), ["u", "a"]);
  });
});
