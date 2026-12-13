import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A platform admin without two-factor has no platform powers.
const fixtures = vi.hoisted(() => ({ getUser: vi.fn(), validate: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: fixtures.getUser }));
vi.mock("@/lib/server/rate-limit", () => ({ assertGeneralRateLimit: vi.fn(), RateLimitExceededError: class extends Error {} }));
vi.mock("@/lib/server/sessions", () => ({ validateSession: fixtures.validate, touchSessionIfStale: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/workspace-networks", () => ({ assertWorkspaceNetworkAllowed: vi.fn().mockResolvedValue(undefined) }));

import { getUserFromToken, requirePlatformAdmin, signAuthToken } from "@/lib/server/auth";

const platformAdmin = (mfaEnabled: boolean) => ({
  id: "pa-user", email: "ops@example.invalid", tenantId: null, isPartner: false, isTenantAdmin: false,
  isPlatformAdmin: true, platformAdminId: "pa-1", tenantStatus: "ACTIVE", status: "ACTIVE", deletedAt: null, mfaEnabled,
  role: { permissions: { modules: { admin: "full" }, recordAccess: "ALL", platform: true } },
});
const token = () => signAuthToken({ sub: "pa-user", email: "ops@example.invalid", tenantId: null, sid: "session-1" });
const request = async () => new Request("http://localhost/api/platform-admin/tenants", { headers: { Authorization: `Bearer ${await token()}` } });

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.validate.mockResolvedValue({ valid: true, row: { lastActiveAt: new Date().toISOString() } });
});
afterEach(() => vi.unstubAllEnvs());

describe("platform admin two-factor", () => {
  it("without two-factor: not a platform admin, flagged as pending", async () => {
    fixtures.getUser.mockResolvedValue(platformAdmin(false));
    const user = await getUserFromToken(await token());
    expect(user?.isPlatformAdmin).toBe(false);
    expect(user?.platformAdminMfaPending).toBe(true);
    await expect(requirePlatformAdmin(await request())).rejects.toThrow("FORBIDDEN");
  });

  it("with two-factor: a platform admin", async () => {
    fixtures.getUser.mockResolvedValue(platformAdmin(true));
    const user = await getUserFromToken(await token());
    expect(user?.isPlatformAdmin).toBe(true);
    expect(user?.platformAdminMfaPending).toBe(false);
    await expect(requirePlatformAdmin(await request())).resolves.toMatchObject({ id: "pa-user" });
  });

  it("the development waiver works outside production only", async () => {
    fixtures.getUser.mockResolvedValue(platformAdmin(false));
    vi.stubEnv("ALLOW_PLATFORM_ADMIN_WITHOUT_MFA", "true");
    expect((await getUserFromToken(await token()))?.isPlatformAdmin).toBe(true);
    vi.stubEnv("NODE_ENV", "production");
    expect((await getUserFromToken(await token()))?.isPlatformAdmin).toBe(false);
  });

  it("ordinary tenant users are unaffected", async () => {
    fixtures.getUser.mockResolvedValue({ ...platformAdmin(false), id: "u-1", tenantId: "t-1", isPlatformAdmin: false, platformAdminId: null });
    const user = await getUserFromToken(await signAuthToken({ sub: "u-1", email: "x", tenantId: "t-1", sid: "session-1" }));
    expect(user?.isPlatformAdmin).toBe(false);
    expect(user?.platformAdminMfaPending).toBe(false);
  });
});
