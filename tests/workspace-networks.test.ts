import { beforeEach, describe, expect, it, vi } from "vitest";

// A workspace can limit sign-in, and every signed-in request, to approved networks.
const fixtures = vi.hoisted(() => ({ getUser: vi.fn(), validate: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: fixtures.getUser }));
vi.mock("@/lib/server/rate-limit", () => ({ assertGeneralRateLimit: vi.fn(), RateLimitExceededError: class extends Error {} }));
vi.mock("@/lib/server/sessions", () => ({ validateSession: fixtures.validate, touchSessionIfStale: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/db/query", () => ({
  query: vi.fn().mockResolvedValue([]), queryOne: fixtures.queryOne, execute: fixtures.execute,
  queryAsSystem: vi.fn().mockResolvedValue([]), queryOneAsSystem: fixtures.queryOne, executeAsSystem: fixtures.execute,
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));

import { getCurrentUser, getCurrentUserForSignOut, getUserFromToken, requireCurrentUser, signAuthToken } from "@/lib/server/auth";
import { serverError } from "@/lib/server/http";
import { NetworkNotAllowedError } from "@/lib/server/network-not-allowed-error";
import {
  forgetWorkspaceNetworkPolicy, isNetworkAllowedForWorkspace, networkDecision, NetworkPolicyValidationError, parseCidr,
  resetNetworkRefusalAuditForTests, validateNetworkPolicyInput,
} from "@/lib/server/workspace-networks";
import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";

const OFFICE = { enforce: true, allowed: ["203.0.113.0/24", "2001:db8:abcd::/48"], blocked: ["203.0.113.66/32"] };
const OFFICE_ROW = { enforceIpRestrictions: true, allowedIpRanges: OFFICE.allowed, blockedIpRanges: OFFICE.blocked, ipRestrictionsApplyToPartners: true };
const PARTNER_ROLE_ROW = { isPartner: "true" };

const member = (overrides: Record<string, unknown> = {}) => ({
  id: "u-1", email: "rep@example.invalid", tenantId: "t-1", isPartner: false, isTenantAdmin: false,
  isPlatformAdmin: false, platformAdminId: null, tenantStatus: "ACTIVE", status: "ACTIVE", deletedAt: null, mfaEnabled: true,
  role: { permissions: { recordAccess: "OWN", modules: {} } }, ...overrides,
});
const token = (extra: Record<string, unknown> = {}) =>
  signAuthToken({ sub: "u-1", email: "rep@example.invalid", tenantId: "t-1", sid: "session-1", ...extra });
// Caddy puts the client first in X-Forwarded-For; the second entry is an internal hop.
const requestFrom = async (ip: string, extra: Record<string, unknown> = {}) =>
  new Request("http://localhost/api/auth/me", { headers: { Authorization: `Bearer ${await token(extra)}`, "x-forwarded-for": `${ip}, 172.18.0.5` } });
const policyReads = () => fixtures.queryOne.mock.calls.filter(([sql]) => String(sql).includes('"SecurityPolicy"')).length;
const refusalAudits = () => fixtures.execute.mock.calls.filter(([sql]) => String(sql).includes("NETWORK_NOT_ALLOWED")).length;
const errorsOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof NetworkPolicyValidationError) return error.errors.join(" ");
    throw error;
  }
  return "";
};

beforeEach(() => {
  vi.clearAllMocks();
  forgetWorkspaceNetworkPolicy("t-1");
  resetNetworkRefusalAuditForTests();
  fixtures.validate.mockResolvedValue({ valid: true, row: { lastActiveAt: new Date().toISOString() } });
  fixtures.getUser.mockResolvedValue(member());
  fixtures.queryOne.mockImplementation(async (sql: string) => (sql.includes('"SecurityPolicy"') ? OFFICE_ROW : sql.includes('"Role"') ? PARTNER_ROLE_ROW : null));
  fixtures.execute.mockResolvedValue(undefined);
});

describe("address ranges", () => {
  it("reads IPv4 and IPv6 ranges and single addresses", () => {
    expect(parseCidr("203.0.113.0/24")?.text).toBe("203.0.113.0/24");
    expect(parseCidr(" 203.0.113.7 ")?.text).toBe("203.0.113.7/32");
    expect(parseCidr("2001:DB8::/32")?.text).toBe("2001:db8::/32");
    expect(parseCidr("2001:db8::1")?.text).toBe("2001:db8::1/128");
  });

  it.each(["", "office", "203.0.113.0/33", "2001:db8::/129", "203.0.113.0/24/1", "203.0.113.0/-1", "300.1.1.1", "203.0.113.0/2a"])(
    "rejects %j",
    (value) => expect(parseCidr(value)).toBeNull(),
  );
});

describe("networkDecision", () => {
  it("lets everyone in when restrictions are off", () => {
    expect(networkDecision({ ...OFFICE, enforce: false }, "198.51.100.1")).toEqual({ allowed: true });
  });

  it("allows addresses inside an approved range: IPv4, IPv4-mapped IPv6, IPv6, with or without brackets and port", () => {
    for (const ip of ["203.0.113.10", "::ffff:203.0.113.10", "2001:db8:abcd:12::9", "[2001:db8:abcd::1]:443"]) {
      expect(networkDecision(OFFICE, ip)).toEqual({ allowed: true });
    }
  });

  it("refuses addresses outside, blocked ones even inside an approved range, and an unknown address", () => {
    expect(networkDecision(OFFICE, "198.51.100.1")).toEqual({ allowed: false, reason: "NOT_ALLOWED" });
    expect(networkDecision(OFFICE, "2001:db8:ffff::1")).toEqual({ allowed: false, reason: "NOT_ALLOWED" });
    expect(networkDecision(OFFICE, "203.0.113.66")).toEqual({ allowed: false, reason: "BLOCKED" });
    expect(networkDecision(OFFICE, "unknown")).toEqual({ allowed: false, reason: "UNKNOWN_IP" });
    expect(networkDecision(OFFICE, null)).toEqual({ allowed: false, reason: "UNKNOWN_IP" });
  });

  it("with only a blocked list, refuses just those", () => {
    const blockOnly = { enforce: true, allowed: [], blocked: ["198.51.100.0/24"] };
    expect(networkDecision(blockOnly, "198.51.100.9").allowed).toBe(false);
    expect(networkDecision(blockOnly, "192.0.2.1").allowed).toBe(true);
  });
});

describe("saving a policy", () => {
  const on = (allowedIpRanges: unknown[], blockedIpRanges: unknown[] = []) => ({ enforceIpRestrictions: true, allowedIpRanges, blockedIpRanges });

  it("cleans the lists: trimmed, de-duplicated, single addresses stored as /32 or /128", () => {
    expect(validateNetworkPolicyInput(on(["203.0.113.0/24", "203.0.113.0/24", " 2001:db8:abcd::/48 ", ""], ["203.0.113.66"]), { savingIp: "203.0.113.10", protectSaver: true })).toEqual({
      enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24", "2001:db8:abcd::/48"], blockedIpRanges: ["203.0.113.66/32"], ipRestrictionsApplyToPartners: true,
    });
  });

  it("keeps the partner switch as sent, on when it is left out", () => {
    const opts = { savingIp: "203.0.113.10", protectSaver: true };
    expect(validateNetworkPolicyInput({ ...on(["203.0.113.0/24"]), ipRestrictionsApplyToPartners: false }, opts).ipRestrictionsApplyToPartners).toBe(false);
    expect(validateNetworkPolicyInput(on(["203.0.113.0/24"]), opts).ipRestrictionsApplyToPartners).toBe(true);
  });

  it("names every invalid entry", () => {
    const errors = errorsOf(() => validateNetworkPolicyInput(on(["office wifi", "10.0.0.0/40", "203.0.113.0/24"]), { savingIp: "203.0.113.10", protectSaver: true }));
    expect(errors).toContain('"office wifi"');
    expect(errors).toContain('"10.0.0.0/40"');
  });

  it("refuses turning it on with no ranges", () => {
    expect(errorsOf(() => validateNetworkPolicyInput(on([]), { savingIp: "203.0.113.10", protectSaver: true }))).toContain("at least one");
  });

  it("refuses a policy that would block the admin saving it, and shows their address", () => {
    const outside = errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"]), { savingIp: "198.51.100.1", protectSaver: true }));
    expect(outside).toContain("block your own connection");
    expect(outside).toContain("198.51.100.1");
    expect(errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"], ["203.0.113.66"]), { savingIp: "203.0.113.66", protectSaver: true }))).toContain("block your own connection");
    expect(errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"]), { savingIp: null, protectSaver: true }))).toContain("couldn't be read");
  });

  it("always allows turning it off, and a platform admin's save isn't checked against their own address", () => {
    expect(errorsOf(() => validateNetworkPolicyInput({ ...on(["203.0.113.0/24"]), enforceIpRestrictions: false }, { savingIp: "198.51.100.1", protectSaver: true }))).toBe("");
    expect(errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"]), { savingIp: null, protectSaver: false }))).toBe("");
  });
});

describe("every signed-in request", () => {
  it("works from an approved network", async () => {
    await expect(requireCurrentUser(await requestFrom("203.0.113.10"))).resolves.toMatchObject({ id: "u-1" });
  });

  it("is refused from elsewhere: signed out for getUserFromToken, a 401 that says why for API routes", async () => {
    expect(await getUserFromToken(await token(), "198.51.100.1")).toBeNull();
    expect(await getUserFromToken(await token())).toBeNull(); // no address known → refused
    const failure = await requireCurrentUser(await requestFrom("198.51.100.1")).catch((error) => error);
    expect(failure).toBeInstanceOf(NetworkNotAllowedError);
    const response = serverError("unused", failure);
    expect(response.status).toBe(401);
    expect(response.headers.get("x-auth-reason")).toBe("network");
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: NETWORK_NOT_ALLOWED_MESSAGE });
  });

  it("applies to partner users when the workspace's partner switch is on", async () => {
    fixtures.getUser.mockResolvedValue(member({ isPartner: true }));
    expect(await getUserFromToken(await token(), "198.51.100.1")).toBeNull();
  });

  it("lets partner users in from anywhere when the partner switch is off, but not staff", async () => {
    fixtures.queryOne.mockImplementation(async (sql: string) => (sql.includes('"SecurityPolicy"') ? { ...OFFICE_ROW, ipRestrictionsApplyToPartners: false } : null));
    fixtures.getUser.mockResolvedValue(member({ isPartner: true }));
    expect(await getUserFromToken(await token(), "198.51.100.1")).not.toBeNull();
    fixtures.getUser.mockResolvedValue(member({ isPartner: false }));
    expect(await getUserFromToken(await token(), "198.51.100.1")).toBeNull();
  });

  it("does not exempt a platform admin whose two-factor is still pending", async () => {
    fixtures.getUser.mockResolvedValue(member({ isPlatformAdmin: true, platformAdminId: "pa-1", mfaEnabled: false }));
    expect(await getUserFromToken(await token(), "198.51.100.1")).toBeNull();
  });

  it("exempts platform admins and impersonation sessions (break-glass)", async () => {
    fixtures.getUser.mockResolvedValue(member({ isPlatformAdmin: true, platformAdminId: "pa-1" }));
    expect(await getUserFromToken(await token(), "198.51.100.1")).not.toBeNull();
    fixtures.getUser.mockResolvedValue(member());
    expect(await getUserFromToken(await token({ isImpersonating: true, impersonatedBy: "pa-user" }), "198.51.100.1")).not.toBeNull();
  });

  it("leaves workspaces without a policy row alone", async () => {
    fixtures.queryOne.mockImplementation(async () => null);
    await expect(requireCurrentUser(await requestFrom("198.51.100.1"))).resolves.toMatchObject({ id: "u-1" });
  });

  it("reads the policy once a minute, not on every request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 0; i < 3; i++) await requireCurrentUser(await requestFrom("203.0.113.10"));
      expect(policyReads()).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      await requireCurrentUser(await requestFrom("203.0.113.10"));
      expect(policyReads()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps audit entries per person at one a minute even when the address keeps changing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 1; i <= 5; i++) await requireCurrentUser(await requestFrom(`2001:db8:ffff::${i}`)).catch(() => undefined);
      expect(refusalAudits()).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      await requireCurrentUser(await requestFrom("2001:db8:ffff::99")).catch(() => undefined);
      expect(refusalAudits()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets sign-out resolve the session from a refused network, while everything else sees signed out", async () => {
    const request = await requestFrom("198.51.100.1");
    expect(await getCurrentUser(request)).toBeNull();
    expect(await getCurrentUserForSignOut(request)).toMatchObject({ id: "u-1", sessionId: "session-1" });
  });

  it("writes one audit entry per person and address, not one per refused request", async () => {
    for (let i = 0; i < 5; i++) await requireCurrentUser(await requestFrom("198.51.100.1")).catch(() => undefined);
    expect(refusalAudits()).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      await requireCurrentUser(await requestFrom("198.51.100.2")).catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
    expect(refusalAudits()).toBe(2);
  });
});

describe("sign-in routes", () => {
  it("refuse a partner from outside while the switch is on, and let them in once it is off", async () => {
    expect(await isNetworkAllowedForWorkspace("t-1", "198.51.100.1", { roleId: "r-partner" })).toBe(false);
    forgetWorkspaceNetworkPolicy("t-1");
    fixtures.queryOne.mockImplementation(async (sql: string) => (sql.includes('"SecurityPolicy"') ? { ...OFFICE_ROW, ipRestrictionsApplyToPartners: false } : sql.includes('"Role"') ? PARTNER_ROLE_ROW : null));
    expect(await isNetworkAllowedForWorkspace("t-1", "198.51.100.1", { roleId: "r-partner" })).toBe(true);
    expect(await isNetworkAllowedForWorkspace("t-1", "198.51.100.1", { roleId: "r-staff", isPartner: false })).toBe(false);
    expect(await isNetworkAllowedForWorkspace("t-1", "203.0.113.5", { roleId: "r-staff", isPartner: false })).toBe(true);
  });
});
