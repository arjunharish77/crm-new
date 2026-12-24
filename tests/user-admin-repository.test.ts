import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);

import { updateTenantScopedUser, createTenantScopedUser, createTenantRole } from "@/lib/repositories/auth-admin-postgres";

// User-reference validation under test; seat limits are covered by tests/usage-limits.test.ts.
vi.mock("@/lib/server/usage-limits", () => ({ lockTenantSeats: vi.fn(async () => undefined), assertSeatAvailable: vi.fn(async () => undefined), evaluateSeatUsageThresholds: vi.fn(async () => undefined), UsageLimitError: class extends Error {} }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, fn: (tx: unknown) => unknown) => fn({ query: async () => ({ rows: [] }) }) }));


const TENANT = "tenant-1";

describe("updateTenantScopedUser — F28 fix: omitted fields must not be cleared", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset();
  });

  it("only sends the explicitly-supplied field to the update, never touching teamId/managerId/skills", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", isAvailableForAssignment: true });

    await updateTenantScopedUser(TENANT, "user-1", { isAvailableForAssignment: true });

    const [sql, values] = dbMocks.queryOne.mock.calls[0];
    const setClause = sql.split(" where ")[0];
    expect(setClause).toContain('"isAvailableForAssignment" = ');
    expect(setClause).not.toContain('"teamId" = ');
    expect(setClause).not.toContain('"managerId" = ');
    expect(setClause).not.toContain('"skills" = ');
    expect(setClause).not.toContain('"phone" = ');
    expect(values).not.toContain(null); // no incidental null writes from omitted fields
  });

  it("updates or clears an agent phone without changing other profile fields", async () => {
    dbMocks.queryOne.mockResolvedValue({ id: "user-1", phone: "+91-9876543210" });
    await updateTenantScopedUser(TENANT, "user-1", { phone: "+91-9876543210" });
    expect(dbMocks.queryOne.mock.calls[0][0]).toContain('"phone" = ');
    expect(dbMocks.queryOne.mock.calls[0][1]).toEqual(expect.arrayContaining(["+919876543210", "91", "9876543210"]));
    expect(dbMocks.queryOne.mock.calls[0][0]).toContain('"phoneCountryCode" = ');

    dbMocks.queryOne.mockReset().mockResolvedValue({ id: "user-1", phone: null });
    await updateTenantScopedUser(TENANT, "user-1", { phone: "" });
    const values = dbMocks.queryOne.mock.calls[0][1] as unknown[];
    expect(values.filter((value) => value === null)).toHaveLength(3); // phone + both parts
    expect(dbMocks.queryOne.mock.calls[0][0]).toContain('"phoneNational" = ');
  });

  it("rejects an invalid agent phone before writing", async () => {
    await expect(updateTenantScopedUser(TENANT, "user-1", { phone: "call me tomorrow" })).rejects.toThrow("Enter a valid phone number");
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
  });

  it("still allows explicitly clearing teamId with an empty string", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", teamId: null });

    await updateTenantScopedUser(TENANT, "user-1", { teamId: "" });

    const [sql, values] = dbMocks.queryOne.mock.calls[0];
    expect(sql).toContain('"teamId" = ');
    expect(values).toContain(null);
  });

  it("rejects a roleId that does not belong to this tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null); // Role lookup fails
    await expect(updateTenantScopedUser(TENANT, "user-1", { roleId: "other-tenant-role" })).rejects.toThrow(
      "ROLE_NOT_FOUND_FOR_TENANT",
    );
    expect(dbMocks.queryOne.mock.calls[0][0]).toContain('from "Role"');
  });

  it("rejects a managerId that does not belong to this tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null); // manager lookup fails
    await expect(updateTenantScopedUser(TENANT, "user-1", { managerId: "other-tenant-user" })).rejects.toThrow(
      "MANAGER_NOT_FOUND_FOR_TENANT",
    );
  });

  // Release review, 24 Dec 2026: two manager changes checked side by side could close a loop between them.
  it("checks for a manager loop only while holding the workspace's manager lock", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes("pg_advisory_xact_lock") || sql.includes("with recursive above")) return null;
      return { id: "user-1", managerId: "boss-1" };
    });

    await updateTenantScopedUser(TENANT, "user-1", { managerId: "boss-1" });

    const calls = dbMocks.queryOne.mock.calls.map(([sql, values, client]) => ({ sql: String(sql), values, client }));
    const lock = calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock"));
    const loop = calls.findIndex((call) => call.sql.includes("with recursive above"));
    const save = calls.findIndex((call) => call.sql.startsWith('update "User"'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(loop).toBeGreaterThan(lock);
    expect(save).toBeGreaterThan(loop);
    expect(calls[lock].values).toEqual([`user-managers:${TENANT}`]);
    // In the save's own transaction, so it is held until the save commits.
    expect(calls[lock].client).toBeTruthy();
    expect(calls[lock].client).toBe(calls[loop].client);
  });

  it("refuses a manager who already reports to the person", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => (sql.includes("pg_advisory_xact_lock") ? null : { id: "user-1" }));
    await expect(updateTenantScopedUser(TENANT, "user-1", { managerId: "report-1" })).rejects.toThrow("MANAGER_LOOP");
  });

  it("proceeds normally once a same-tenant roleId is verified", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "role-1" }) // role check
      .mockResolvedValueOnce({ id: "user-1", roleId: "role-1" }); // update

    const result = await updateTenantScopedUser(TENANT, "user-1", { roleId: "role-1" });
    expect(result).toEqual({ id: "user-1", roleId: "role-1" });
  });
});

describe("createTenantScopedUser — cross-tenant reference rejection", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
  });

  it("rejects a teamId belonging to a different tenant", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "role-1" }) // role check passes
      .mockResolvedValueOnce(null); // team check fails
    await expect(
      createTenantScopedUser(TENANT, { name: "New User", email: "n@x.invalid", password: "pw", roleId: "role-1", teamId: "other-tenant-team" }),
    ).rejects.toThrow("TEAM_NOT_FOUND_FOR_TENANT");
  });

  it("stores the new agent phone in User.phone", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "role-1" })
      .mockResolvedValueOnce({ id: "new-user", phone: "+91-9876543210" });
    await createTenantScopedUser(TENANT, { name: "Agent", email: "agent@example.invalid", password: "password", roleId: "role-1", phone: "+91-9876543210" });
    const [sql, values] = dbMocks.queryOne.mock.calls[1];
    expect(sql).toContain('"phone"');
    expect(values).toContain("+919876543210");
    expect(sql).toContain('"phoneCountryCode"');
    expect(values).toEqual(expect.arrayContaining(["91", "9876543210"]));
  });

  it("creates a user without a phone with all three columns null", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "role-1" }).mockResolvedValueOnce({ id: "new-user", phone: null });
    await createTenantScopedUser(TENANT, { name: "Agent", email: "a2@example.invalid", password: "password", roleId: "role-1" });
    const [sql] = dbMocks.queryOne.mock.calls[1];
    expect(sql).toContain('"phoneCountryCode"');
  });
});

describe("createTenantRole — F02 fix: permissionTemplateId must belong to the same tenant", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
  });

  it("rejects a permissionTemplateId from a different tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(
      createTenantRole(TENANT, {
        name: "New role",
        permissionTemplateId: "11111111-1111-4111-8111-111111111111",
        permissions: { modules: {}, recordAccess: "OWN" },
      }),
    ).rejects.toThrow("PERMISSION_TEMPLATE_NOT_FOUND_FOR_TENANT");
  });
});
