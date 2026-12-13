import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);

import { getEffectiveSecurityPolicy, getEffectiveSecurityPolicyForAuthUser, getOrCreateSecurityPolicy, updateSecurityPolicy, DEFAULT_SECURITY_POLICY } from "@/lib/server/security-policy";

beforeEach(() => {
  dbMocks.query.mockReset();
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset();
  dbMocks.queryOneAsSystem.mockReset();
});

describe("getEffectiveSecurityPolicy", () => {
  it("returns the hardcoded defaults when neither a tenant-specific nor a global policy row exists", async () => {
    dbMocks.query.mockResolvedValueOnce([]);
    const policy = await getEffectiveSecurityPolicy("tenant-a");
    expect(policy).toEqual(DEFAULT_SECURITY_POLICY);
  });

  it("prefers a tenant-specific row over the global row when both exist", async () => {
    dbMocks.query.mockResolvedValueOnce([
      { tenantId: "tenant-a", maxLoginAttempts: 3 },
      { tenantId: null, maxLoginAttempts: 10 },
    ]);
    const policy = await getEffectiveSecurityPolicy("tenant-a");
    expect(policy.maxLoginAttempts).toBe(3);
    expect(dbMocks.queryOneAsSystem).not.toHaveBeenCalled();
  });

  it("falls back to the global row when no tenant-specific row exists", async () => {
    dbMocks.query.mockResolvedValueOnce([{ tenantId: null, maxLoginAttempts: 10 }]);
    const policy = await getEffectiveSecurityPolicy("tenant-a");
    expect(policy.maxLoginAttempts).toBe(10);
  });

  it("uses only the global-row query shape when tenantId is null", async () => {
    dbMocks.query.mockResolvedValueOnce([]);
    await getEffectiveSecurityPolicy(null);
    expect(dbMocks.query.mock.calls[0][0]).toContain('"tenantId" is null');
    expect(dbMocks.query.mock.calls[0][1]).toEqual([]);
  });
});

describe("authentication-only policy resolution", () => {
  const user = { id: "user-a", tenantId: "tenant-a" };

  it("uses a saved user/tenant binding and returns only its effective policy", async () => {
    const policy = { ...DEFAULT_SECURITY_POLICY, tenantId: "tenant-a", minPasswordLength: 14 };
    dbMocks.queryOneAsSystem.mockResolvedValueOnce({ subjectId: user.id, policy });
    expect(await getEffectiveSecurityPolicyForAuthUser(user)).toBe(policy);
    const [sql, values] = dbMocks.queryOneAsSystem.mock.calls[0];
    expect(values).toEqual([user.id, user.tenantId]);
    expect(sql).toContain('u."tenantId" is not distinct from $2::text');
    expect(sql).toContain('u."deletedAt" is null');
    expect(sql).toContain('"tenantId" = u."tenantId" or "tenantId" is null');
    expect(sql).toContain('order by "tenantId" nulls last limit 1');
    expect(dbMocks.query).not.toHaveBeenCalled();
  });

  it("retains a global policy for a subject without a tenant-specific policy", async () => {
    const policy = { ...DEFAULT_SECURITY_POLICY, tenantId: null, minPasswordLength: 12 };
    dbMocks.queryOneAsSystem.mockResolvedValueOnce({ subjectId: user.id, policy });
    expect((await getEffectiveSecurityPolicyForAuthUser(user)).minPasswordLength).toBe(12);
  });

  it("uses built-in defaults only for an existing subject with no policy row", async () => {
    dbMocks.queryOneAsSystem.mockResolvedValueOnce({ subjectId: user.id, policy: null });
    expect(await getEffectiveSecurityPolicyForAuthUser(user)).toEqual(DEFAULT_SECURITY_POLICY);
  });

  it("supports an existing null-tenant subject without inventing a tenant", async () => {
    dbMocks.queryOneAsSystem.mockResolvedValueOnce({ subjectId: user.id, policy: null });
    await getEffectiveSecurityPolicyForAuthUser({ ...user, tenantId: null });
    expect(dbMocks.queryOneAsSystem.mock.calls[0][1]).toEqual([user.id, null]);
  });

  it("refuses missing, deleted or mismatched subjects instead of falling back", async () => {
    dbMocks.queryOneAsSystem.mockResolvedValueOnce(null);
    await expect(getEffectiveSecurityPolicyForAuthUser(user)).rejects.toThrow("AUTH_POLICY_SUBJECT_NOT_FOUND");
    dbMocks.queryOneAsSystem.mockResolvedValueOnce({ subjectId: "other-user", policy: null });
    await expect(getEffectiveSecurityPolicyForAuthUser(user)).rejects.toThrow("AUTH_POLICY_SUBJECT_NOT_FOUND");
  });

  it("propagates database failure rather than weakening policy", async () => {
    dbMocks.queryOneAsSystem.mockRejectedValueOnce(new Error("connection failed"));
    await expect(getEffectiveSecurityPolicyForAuthUser(user)).rejects.toThrow("connection failed");
  });
});

describe("getOrCreateSecurityPolicy", () => {
  it("returns the existing row for a real tenantId without inserting", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" });
    const policy = await getOrCreateSecurityPolicy("tenant-a");
    expect(policy).toMatchObject({ id: "policy-1" });
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it('treats "global" as a real sentinel for a null tenantId', async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "policy-global", tenantId: null });
    await getOrCreateSecurityPolicy("global");
    expect(dbMocks.queryOne.mock.calls[0][0]).toContain('"tenantId" is null');
  });

  it("creates a new row on first access for a tenant with no policy yet", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "policy-new", tenantId: "tenant-b" });
    const policy = await getOrCreateSecurityPolicy("tenant-b");
    expect(policy).toMatchObject({ id: "policy-new" });
  });
});

describe("updateSecurityPolicy", () => {
  it("only updates whitelisted fields present in the patch", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" }) // getOrCreateSecurityPolicy
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", maxLoginAttempts: 3 });

    await updateSecurityPolicy("tenant-a", { maxLoginAttempts: 3, notARealColumn: "ignored" });

    const updateCall = dbMocks.queryOne.mock.calls[1];
    expect(updateCall[0]).toContain('"maxLoginAttempts" = $1');
    expect(updateCall[0]).not.toContain("notARealColumn");
  });

  it("updates the global row with exactly as many parameters as placeholders (B21 finding)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-global", tenantId: null })
      .mockResolvedValueOnce({ id: "policy-global", tenantId: null, maxLoginAttempts: 7 });
    await updateSecurityPolicy("global", { maxLoginAttempts: 7 });
    const [sql, values] = dbMocks.queryOne.mock.calls[1];
    expect(sql).toContain('"tenantId" is null');
    const placeholders = new Set(String(sql).match(/\$\d+/g));
    expect(values).toHaveLength(placeholders.size);
  });

  it("ignores enforceAuditLogging because audit logging always runs", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" })
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" });
    await updateSecurityPolicy("tenant-a", { enforceAuditLogging: false });
    expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes('"enforceAuditLogging" ='))).toBe(false);
  });

  it("returns the unmodified current policy when the patch has no whitelisted fields", async () => {
    // getOrCreateSecurityPolicy is called twice on this path: once as the "ensure a row
    // exists" guard, once again to fetch-and-return since there's nothing to update.
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" })
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" });
    const result = await updateSecurityPolicy("tenant-a", { notARealColumn: "x" });
    expect(result).toMatchObject({ id: "policy-1" });
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });
});
