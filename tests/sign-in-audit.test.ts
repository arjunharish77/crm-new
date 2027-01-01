import { beforeEach, describe, expect, it, vi } from "vitest";

// Owner decision 10 (25 Dec 2026): a lockout is its own audit line, and a failed sign-in with an email
// nobody has goes to the platform audit (Super Admin only), never to a workspace's audit log.
const mocks = vi.hoisted(() => ({
  getLoginUserByEmail: vi.fn(),
  createAuditLog: vi.fn(async (..._args: unknown[]) => undefined),
  platformAudit: vi.fn(async (..._args: unknown[]) => "audit-1"),
  // One counter per key, like the real limiter: checkRateLimit counts, peekRateLimit only looks.
  counters: new Map<string, number>(),
  limited: new Set<string>(),
}));

vi.mock("@/lib/repositories/auth-admin-postgres", () => ({
  getLoginUserByEmail: mocks.getLoginUserByEmail,
  getActivePlatformAdminByUserId: vi.fn(async () => null),
  isTenantSuspended: vi.fn(async () => false),
}));
vi.mock("@/lib/server/rate-limit", () => ({
  checkRateLimit: vi.fn(async ({ key, limit }: { key: string; limit: number }) => {
    if (mocks.limited.has(key)) return { allowed: false, remaining: 0, resetSeconds: 600 };
    const count = (mocks.counters.get(key) ?? 0) + 1;
    mocks.counters.set(key, count);
    return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetSeconds: 600 };
  }),
  peekRateLimit: vi.fn(async ({ key, limit }: { key: string; limit: number }) => {
    const count = mocks.counters.get(key) ?? 0;
    return { allowed: count < limit, remaining: Math.max(0, limit - count), resetSeconds: 600 };
  }),
  giveBackRateLimit: vi.fn(async (key: string) => { mocks.counters.set(key, Math.max(0, (mocks.counters.get(key) ?? 0) - 1)); }),
  clientIpFromRequest: vi.fn(() => "203.0.113.5"), connectionFromRequest: vi.fn(() => "203.0.113.5"),
}));
vi.mock("@/lib/server/security-policy", () => ({
  DEFAULT_SECURITY_POLICY: { maxLoginAttempts: 5, lockoutDurationMinutes: 30 },
  getEffectiveSecurityPolicyForAuthUser: vi.fn(async () => ({ maxLoginAttempts: 3, lockoutDurationMinutes: 30, passwordExpiryDays: 0 })),
}));
vi.mock("@/lib/server/sign-in-notices", () => ({ tellAboutSignIn: vi.fn() }));
vi.mock("@/lib/server/workspace-networks", () => ({ isNetworkAllowedForWorkspace: vi.fn(async () => true) }));
vi.mock("@/lib/server/password-policy", () => ({ passwordRuleForForms: vi.fn(() => ({ rules: [] })), isPasswordExpired: vi.fn(() => false) }));
vi.mock("@/lib/server/mfa", () => ({ isTrustedDevice: vi.fn(async () => false), resolveMfaRequirement: vi.fn(async () => ({ required: false })), isPastMfaGracePeriod: vi.fn(() => false) }));
vi.mock("@/lib/server/login-flow", () => ({ issueSessionForUser: vi.fn(async () => ({ accessToken: "session", expiresInSeconds: 3600 })) }));
vi.mock("@/lib/server/auth", () => ({ signMfaPendingToken: vi.fn(), signPasswordChangeToken: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: mocks.createAuditLog }));
vi.mock("@/lib/server/platform-audit", () => ({ recordPlatformAuditBestEffort: mocks.platformAudit }));
vi.mock("bcryptjs", () => ({
  default: { compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`), hash: vi.fn(async (value: string) => `hashed:${value}`) },
}));

import { POST as signIn } from "@/app/api/auth/login/route";
import { UNKNOWN_EMAIL_AUDIT_PER_HOUR, reachedLockout, recordUnknownEmailSignIn, unknownEmailForAudit } from "@/lib/server/sign-in-audit";

const KNOWN = { id: "user-1", email: "asha@example.invalid", name: "Asha", password: "hashed:right", tenantId: "tenant-a", roleId: null, status: "ACTIVE", mfaEnabled: false };
const attempt = (email: string, password: string) => signIn(new Request("http://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) }));
const actionsOf = (calls: unknown[][]) => calls.map((call) => call[1]);

beforeEach(() => {
  mocks.counters.clear();
  mocks.limited.clear();
  mocks.createAuditLog.mockClear();
  mocks.platformAudit.mockClear();
  mocks.getLoginUserByEmail.mockReset().mockImplementation(async (email: string) => (email === KNOWN.email ? KNOWN : null));
  vi.stubEnv("NODE_ENV", "production"); // the plain answers, without the development details
});

describe("a lockout is its own audit line", () => {
  it("knows the one failure that locks the account", () => {
    expect(reachedLockout({ allowed: true, remaining: 2, resetSeconds: 60 }, 3)).toBe(false);
    expect(reachedLockout({ allowed: true, remaining: 0, resetSeconds: 60 }, 3)).toBe(true);
    // A late request that slipped past the check while the account was already locked: not a second lockout.
    expect(reachedLockout({ allowed: false, remaining: 0, resetSeconds: 60 }, 3)).toBe(false);
    // No Redis: no counter, no lockout.
    expect(reachedLockout({ allowed: true, remaining: 3, resetSeconds: 60 }, 3)).toBe(false);
    expect(reachedLockout({ allowed: true, remaining: 0, resetSeconds: 60 }, 0)).toBe(false);
  });

  it("writes ACCOUNT_LOCKED once, after the failure that reaches the workspace's limit", async () => {
    expect((await attempt(KNOWN.email, "wrong")).status).toBe(401);
    expect((await attempt(KNOWN.email, "wrong")).status).toBe(401);
    expect(actionsOf(mocks.createAuditLog.mock.calls)).toEqual(["LOGIN_FAILED", "LOGIN_FAILED"]);

    expect((await attempt(KNOWN.email, "wrong")).status).toBe(401);
    expect(actionsOf(mocks.createAuditLog.mock.calls)).toEqual(["LOGIN_FAILED", "LOGIN_FAILED", "LOGIN_FAILED", "ACCOUNT_LOCKED"]);
    const [actor, action, entityType, entityId, before, after, diff] = mocks.createAuditLog.mock.calls[3];
    expect([actor, action, entityType, entityId, before, after]).toEqual([{ id: "user-1", tenantId: "tenant-a" }, "ACCOUNT_LOCKED", "AUTH", "user-1", null, null]);
    expect(diff).toEqual({ maxAttempts: 3, minutes: 30, ip: "203.0.113.5" });

    // While locked the route refuses before the password, and records nothing more.
    expect((await attempt(KNOWN.email, "wrong")).status).toBe(429);
    expect((await attempt(KNOWN.email, "right")).status).toBe(429);
    expect(mocks.createAuditLog).toHaveBeenCalledTimes(4);
    expect(mocks.platformAudit).not.toHaveBeenCalled();
  });

  it("a sign-in that works writes no lockout line", async () => {
    await attempt(KNOWN.email, "wrong");
    expect((await attempt(KNOWN.email, "right")).status).toBe(200);
    expect(actionsOf(mocks.createAuditLog.mock.calls)).toEqual(["LOGIN_FAILED"]);
  });

  it("a platform account's lockout goes to the platform audit", async () => {
    mocks.getLoginUserByEmail.mockImplementation(async () => ({ ...KNOWN, tenantId: null }));
    for (let n = 0; n < 3; n++) await attempt(KNOWN.email, "wrong");
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    expect(mocks.platformAudit.mock.calls.map(([entry]: any[]) => entry.action)).toEqual(["PLATFORM_SIGN_IN_FAILED", "PLATFORM_SIGN_IN_FAILED", "PLATFORM_SIGN_IN_FAILED", "PLATFORM_ACCOUNT_LOCKED"]);
    expect(mocks.platformAudit.mock.calls[3][0]).toMatchObject({ actor: { kind: "ANONYMOUS" }, outcome: "DENIED", target: { type: "USER", id: "user-1" }, sourceIp: "203.0.113.5", metadata: { maxAttempts: 3, minutes: 30 } });
  });
});

describe("a failed sign-in with an email nobody has", () => {
  it("locks like an account under the usual policy: five wrong tries, then the lockout's own answer, and nothing more recorded", async () => {
    for (let i = 0; i < 5; i++) expect((await attempt("nobody@example.invalid", "whatever")).status).toBe(401);
    const recorded = mocks.platformAudit.mock.calls.length;
    const sixth = await attempt("nobody@example.invalid", "whatever");
    expect([sixth.status, (await sixth.json()).message]).toEqual([429, expect.stringMatching(/^Too many wrong passwords\. Wait \d+ minutes, /)]);
    expect(mocks.platformAudit).toHaveBeenCalledTimes(recorded);
    // Another address nobody has is not held to it.
    expect((await attempt("someone-else@example.invalid", "whatever")).status).toBe(401);
  });
  it("is recorded in the platform audit only, with the email and the network address", async () => {
    const response = await attempt("Nobody@Example.invalid", "whatever");
    expect(response.status).toBe(401);
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    expect(mocks.platformAudit).toHaveBeenCalledTimes(1);
    expect(mocks.platformAudit.mock.calls[0][0]).toEqual({
      actor: { kind: "ANONYMOUS" }, action: "PLATFORM_SIGN_IN_UNKNOWN_EMAIL", outcome: "DENIED", target: { type: "SIGN_IN" },
      metadata: { stage: "user_lookup", email: "nobody@example.invalid" }, sourceIp: "203.0.113.5", channel: "HTTP",
    });
  });

  it("is answered exactly like a wrong password for an email somebody has", async () => {
    const unknown = await attempt("nobody@example.invalid", "whatever");
    const known = await attempt(KNOWN.email, "wrong");
    expect([unknown.status, await unknown.json()]).toEqual([known.status, await known.json()]);
    expect([...unknown.headers.keys()].sort()).toEqual([...known.headers.keys()].sort());
  });

  it("is answered the same whether or not the line could be written", async () => {
    const written = await attempt("nobody@example.invalid", "whatever");
    mocks.platformAudit.mockResolvedValueOnce(null as never); // the best-effort writer failed
    const failed = await attempt("someone-else@example.invalid", "whatever");
    mocks.limited.add("login-unknown-email-audit"); // the hourly cap is used up
    const capped = await attempt("a-third@example.invalid", "whatever");
    expect([failed.status, await failed.json()]).toEqual([written.status, await written.clone().json()]);
    expect([capped.status, await capped.json()]).toEqual([written.status, await written.json()]);
  });

  it("is bounded: the route's own limits come first, then an hourly cap for the whole platform", async () => {
    // The sign-in route's limit refused the try: nothing is recorded.
    mocks.limited.add("login:ip:203.0.113.5");
    expect((await attempt("nobody@example.invalid", "whatever")).status).toBe(429);
    expect(mocks.platformAudit).not.toHaveBeenCalled();
    mocks.limited.clear();
    // Past the cap the line is left out.
    for (let n = 0; n < UNKNOWN_EMAIL_AUDIT_PER_HOUR + 5; n++) await recordUnknownEmailSignIn(`n${n}@example.invalid`, "203.0.113.5");
    expect(mocks.platformAudit).toHaveBeenCalledTimes(UNKNOWN_EMAIL_AUDIT_PER_HOUR);
  });

  it("keeps an email address as typed and nothing else (a password typed into the wrong box)", () => {
    expect(unknownEmailForAudit("  Asha@Example.COM ")).toBe("asha@example.com");
    expect(unknownEmailForAudit("my-secret-password")).toBe("(not an email address)");
    expect(unknownEmailForAudit("two words@example.com")).toBe("(not an email address)");
    expect(unknownEmailForAudit(`${"a".repeat(300)}@example.com`)).toBe("(not an email address)");
  });

  it("both new lines are platform events with no workspace, written for someone not signed in", async () => {
    const real = await vi.importActual<typeof import("@/lib/server/platform-audit")>("@/lib/server/platform-audit");
    for (const action of ["PLATFORM_SIGN_IN_UNKNOWN_EMAIL", "PLATFORM_ACCOUNT_LOCKED"]) {
      expect(real.PLATFORM_AUDIT_ACTIONS[action]).toEqual({ actors: ["ANONYMOUS"], tenant: "forbidden", fields: [] });
    }
    // A workspace can't be named on it, even by mistake.
    expect(() => real.preparePlatformAuditRow({ actor: { kind: "ANONYMOUS" }, action: "PLATFORM_SIGN_IN_UNKNOWN_EMAIL", target: { type: "SIGN_IN", tenantId: "tenant-a" }, channel: "HTTP" })).toThrow("PLATFORM_AUDIT_TENANT_FORBIDDEN");
    const row = real.preparePlatformAuditRow({ actor: { kind: "ANONYMOUS" }, action: "PLATFORM_SIGN_IN_UNKNOWN_EMAIL", outcome: "DENIED", target: { type: "SIGN_IN" }, metadata: { stage: "user_lookup", email: "nobody@example.invalid" }, sourceIp: "203.0.113.5", channel: "HTTP" });
    expect(row).toMatchObject({ targetTenantId: null, targetId: null, sourceIp: "203.0.113.5", outcome: "DENIED", metadata: { stage: "user_lookup", email: "nobody@example.invalid" } });
  });
});
