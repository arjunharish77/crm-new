import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Leaving a support session (audit Jan 2027, AUTH-03). The route used to answer with a brand-new 7-day
// platform-admin session for whoever the token named. It now puts the admin back on the session they
// started the visit from, only while that session is still good, and only with a two-factor code of
// that admin (owner decision, 1 Jan 2027): something acting inside the visit can call this route, but
// it has no code. Without a code the visit can always be ended, which goes to the sign-in page.
// No session row is ever created here.
const authMocks = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
vi.mock("@/lib/server/auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/auth")>()), requireCurrentUser: authMocks.requireCurrentUser }));

const repoMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: repoMocks.getCurrentUserById }));

// Nothing here may start a session: both ways of making one are watched.
const loginFlowMocks = vi.hoisted(() => ({ issueSessionForUser: vi.fn() }));
vi.mock("@/lib/server/login-flow", () => ({ issueSessionForUser: loginFlowMocks.issueSessionForUser }));

const db = vi.hoisted(() => {
  const rows = () => vi.fn(async (..._args: any[]): Promise<any> => []);
  const one = () => vi.fn(async (..._args: any[]): Promise<any> => null);
  const count = () => vi.fn(async (..._args: any[]): Promise<any> => 1);
  return { queryOneAsSystem: one(), queryAsSystem: rows(), executeAsSystem: count(), query: rows(), queryOne: one(), execute: count() };
});
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/mcp/close-on-sign-out", () => ({ closeMcpConnectionsOfSession: vi.fn(async () => false), closeMcpConnectionsOfUser: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/push/sealed", () => ({ endAlerts: vi.fn(async () => undefined) }));
const policyMocks = vi.hoisted(() => ({ getEffectiveSecurityPolicyForAuthUser: vi.fn() }));
vi.mock("@/lib/server/security-policy", () => ({ ...policyMocks, DEFAULT_SECURITY_POLICY: { enforceSessionTimeout: true, sessionTimeoutMinutes: 60 } }));

// B21: ending the support session and its platform audit row commit together.
const platformAuditMocks = vi.hoisted(() => {
  const tx = { query: vi.fn(async (..._args: any[]): Promise<any> => ({ rows: [] })) };
  return {
    tx,
    withPlatformAdminTransaction: vi.fn(async (_actor: unknown, _scope: unknown, work: (client: unknown) => unknown) => work(tx)),
    writePlatformAuditRow: vi.fn(async (..._args: any[]): Promise<any> => "platform-audit-1"),
  };
});
vi.mock("@/lib/server/platform-audit", () => platformAuditMocks);

// The admin's two-factor check and the count of wrong tries.
const mfaMocks = vi.hoisted(() => ({ verifyMfaLoginCode: vi.fn(async (..._args: any[]): Promise<any> => ({ valid: false, usedBackupCode: false })) }));
vi.mock("@/lib/server/mfa", () => mfaMocks);
const limits = vi.hoisted(() => {
  const counts = new Map<string, number>();
  const answer = (count: number, limit: number, windowSeconds: number, peek: boolean) => ({ allowed: peek ? count < limit : count <= limit, remaining: Math.max(0, limit - count), resetSeconds: windowSeconds });
  return {
    counts,
    giveBackRateLimit: vi.fn(async (key: string) => { counts.set(key, Math.max(0, (counts.get(key) ?? 0) - 1)); }),
    checkRateLimit: vi.fn(async ({ key, limit, windowSeconds }: { key: string; limit: number; windowSeconds: number }) => { counts.set(key, (counts.get(key) ?? 0) + 1); return answer(counts.get(key)!, limit, windowSeconds, false); }),
    peekRateLimit: vi.fn(async ({ key, limit, windowSeconds }: { key: string; limit: number; windowSeconds: number }) => answer(counts.get(key) ?? 0, limit, windowSeconds, true)),
  };
});
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()), checkRateLimit: limits.checkRateLimit, peekRateLimit: limits.peekRateLimit, giveBackRateLimit: limits.giveBackRateLimit }));
const accountEvents = vi.hoisted(() => ({ recordAccountSecurityEvent: vi.fn(async (..._args: any[]): Promise<any> => undefined) }));
vi.mock("@/lib/server/password-policy", () => accountEvents);

const HOUR = 60 * 60 * 1000;
const CODE = "123456";
const OWN_ENDED = "Your own session ended while you were visiting. Sign in again.";
const admin = { id: "admin-1", email: "admin@example.invalid", name: "Admin", tenantId: null, roleId: null, status: "ACTIVE", deletedAt: null, mfaEnabled: true, isPlatformAdmin: true, platformAdminId: "platform-admin-1" };
const visitor = { id: "target-user", tenantId: "tenant-a", isImpersonating: true, impersonatedBy: "admin-1", sessionId: "support-session-1", impersonatorSessionId: "admin-session-1" };
const ownSession = (changes: Record<string, unknown> = {}) => ({
  id: "admin-session-1", tenantId: null, userId: "admin-1", isImpersonation: false, impersonatedBy: null,
  createdAt: new Date(Date.now() - HOUR).toISOString(), lastActiveAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 5 * HOUR).toISOString(), revokedAt: null,
  policySubject: "admin-1", enforceSessionTimeout: null, sessionTimeoutMinutes: null, ...changes,
});

/** The admin's own session row as the database has it; the support session ends with one update. */
function sessionsAre(row: Record<string, unknown> | null) {
  db.queryOneAsSystem.mockImplementation(async (sql: string) => (String(sql).includes('from "UserSession"') ? row : null));
  db.queryOne.mockImplementation(async (sql: string) => (String(sql).startsWith('update "UserSession"') ? { id: "support-session-1" } : null));
}

beforeEach(() => {
  vi.clearAllMocks();
  limits.counts.clear();
  process.env.JWT_SECRET = "exit-impersonation-test-signing-value";
  authMocks.requireCurrentUser.mockResolvedValue(visitor);
  repoMocks.getCurrentUserById.mockResolvedValue(admin);
  policyMocks.getEffectiveSecurityPolicyForAuthUser.mockResolvedValue({ enforceSessionTimeout: true, sessionTimeoutMinutes: 60, maxConcurrentSessions: 0 });
  sessionsAre(ownSession());
  // The admin's authenticator shows 123456; ABCD-2345 is one of their backup codes. Nobody else's code counts.
  mfaMocks.verifyMfaLoginCode.mockImplementation(async (user: { id: string }, code: string) => ({ valid: user.id === "admin-1" && (code === CODE || code === "ABCD-2345"), usedBackupCode: user.id === "admin-1" && code === "ABCD-2345" }));
});

function request(body?: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/platform-admin/exit-impersonation", {
    method: "POST", headers: { "x-forwarded-for": "203.0.113.9", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}
const post = async (body?: unknown, headers?: Record<string, string>) => (await import("@/app/api/platform-admin/exit-impersonation/route")).POST(request(body, headers));
const madeSessions = () => [...db.executeAsSystem.mock.calls, ...db.execute.mock.calls, ...db.queryOne.mock.calls, ...db.queryOneAsSystem.mock.calls, ...platformAuditMocks.tx.query.mock.calls]
  .filter(([sql]) => /insert into "UserSession"/i.test(String(sql)));
const visitEnded = () => db.queryOne.mock.calls.filter(([sql]) => String(sql).startsWith('update "UserSession"'));

/** A cleared cookie and the words for the sign-in page; no admin session of any kind. */
async function expectSignIn(response: Awaited<ReturnType<typeof post>>, message: string | null = OWN_ENDED) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toEqual(message ? { signedOut: true, message } : { signedOut: true });
  const cookie = response.cookies.get("token")!;
  expect(cookie.value).toBe("");
  expect(new Date(cookie.expires as number | Date).getTime()).toBe(0);
  expect(madeSessions()).toEqual([]);
  expect(loginFlowMocks.issueSessionForUser).not.toHaveBeenCalled();
  expect(visitEnded()).toHaveLength(1);
}

/** The visit goes on: no cookie of any kind, the support session not ended, nothing written about its end. */
async function expectStillVisiting(response: Awaited<ReturnType<typeof post>>, message?: string) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toEqual(message ? { codeNeeded: true, message } : { codeNeeded: true });
  // Nothing about the admin before the code is right.
  expect(JSON.stringify(body)).not.toMatch(/admin-1|admin@example|"Admin"|platform-admin-1|admin-session-1/);
  expect(response.cookies.get("token")).toBeUndefined();
  expect(visitEnded()).toEqual([]);
  expect(platformAuditMocks.writePlatformAuditRow).not.toHaveBeenCalled();
  expect(madeSessions()).toEqual([]);
}

describe("POST /api/platform-admin/exit-impersonation", () => {
  it("rejects when the caller is not in a support session", async () => {
    authMocks.requireCurrentUser.mockResolvedValue({ id: "user-1", isImpersonating: false });
    const response = await post({ code: CODE });
    expect(response.status).toBe(400);
    expect(response.cookies.get("token")).toBeUndefined();
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
  });

  it("asks for the code when none is sent, and leaves the visit as it is", async () => {
    await expectStillVisiting(await post());
    await expectStillVisiting(await post({}));
    await expectStillVisiting(await post({ code: "   " }));
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
    expect(limits.checkRateLimit).not.toHaveBeenCalled();
  });

  it("does not skip the code for a browser the admin asked to be remembered", async () => {
    await expectStillVisiting(await post(undefined, { cookie: "mfa_trusted_device=a-remembered-browser; token=x" }));
    await expectStillVisiting(await post({ rememberDevice: true, trustedDevice: "a-remembered-browser" }, { cookie: "mfa_trusted_device=a-remembered-browser" }));
  });

  it("puts the admin back on the session they came from with a right code, and makes no new session", async () => {
    const response = await post({ code: CODE });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.user).toMatchObject({ id: "admin-1", isPlatformAdmin: true });
    // The token is only ever a cookie.
    expect(JSON.stringify(body)).not.toMatch(/eyJ/);

    const cookie = response.cookies.get("token")!;
    expect(cookie.httpOnly).toBe(true);
    const claims = jwt.verify(cookie.value, process.env.JWT_SECRET!) as Record<string, any>;
    expect(claims).toMatchObject({ sub: "admin-1", sid: "admin-session-1", isPlatformAdmin: true, platformAdminId: "platform-admin-1" });
    expect(claims.isImpersonating).toBeUndefined();
    // It lives no longer than the session it points at (5 hours here), not a fresh 7 days.
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(5 * 3600);
    expect(claims.exp - claims.iat).toBeGreaterThan(5 * 3600 - 60);
    expect(cookie.maxAge).toBe(claims.exp - claims.iat);

    expect(madeSessions()).toEqual([]);
    expect(loginFlowMocks.issueSessionForUser).not.toHaveBeenCalled();
    // The code was checked against the admin's account, with the request's address for the audit line.
    expect(mfaMocks.verifyMfaLoginCode).toHaveBeenCalledTimes(1);
    expect(mfaMocks.verifyMfaLoginCode).toHaveBeenCalledWith({ id: "admin-1", tenantId: null }, CODE, { sourceIp: "203.0.113.9", metadata: { supportSessionId: "support-session-1" } });
  });

  it("takes one of the admin's backup codes too", async () => {
    const response = await post({ code: " abcd-2345 " });
    expect((await response.json()).user).toMatchObject({ id: "admin-1" });
    expect(mfaMocks.verifyMfaLoginCode).toHaveBeenCalledWith(expect.objectContaining({ id: "admin-1" }), "ABCD-2345", expect.anything());
    expect(jwt.verify(response.cookies.get("token")!.value, process.env.JWT_SECRET!)).toMatchObject({ sid: "admin-session-1" });
  });

  it("ends the support session with its platform audit row, and records the request's address", async () => {
    expect((await (await post({ code: CODE })).json()).user).toBeDefined();
    expect(platformAuditMocks.withPlatformAdminTransaction).toHaveBeenCalledWith(expect.objectContaining({ id: "admin-1" }), { tenantId: "tenant-a" }, expect.any(Function));
    const ended = visitEnded()[0];
    expect(ended[1]).toEqual(expect.arrayContaining(["support-session-1", "target-user", "admin-1", "IMPERSONATION_EXIT"]));
    expect(ended[2]).toBe(platformAuditMocks.tx);
    expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({
      action: "IMPERSONATION_ENDED", target: { type: "USER", id: "target-user", tenantId: "tenant-a" },
      after: { userId: "target-user", sessionId: "support-session-1" }, sourceIp: "203.0.113.9", metadata: { backToOwnSession: true },
    }));
  });

  it("answers a wrong code with a plain message and keeps the visit open", async () => {
    await expectStillVisiting(await post({ code: "000000" }), "That code isn't right. Check it and try again.");
    // The wrong try is written down by the check itself (mfa.ts: the platform audit log), with the address.
    expect(mfaMocks.verifyMfaLoginCode).toHaveBeenCalledWith({ id: "admin-1", tenantId: null }, "000000", { sourceIp: "203.0.113.9", metadata: { supportSessionId: "support-session-1" } });
    // Counted for this visit, and with the admin's own wrong codes elsewhere in a session (AUTH-04).
    expect([...limits.counts.entries()]).toEqual([["support-exit-code:session:support-session-1", 1], ["session-check:code:admin-1", 1]]);
    // A right code afterwards still works.
    expect((await (await post({ code: CODE })).json()).user).toMatchObject({ id: "admin-1" });
  });

  it("refuses a code of the visited person: only the admin's own account is asked", async () => {
    // 654321 is what the visited person's authenticator shows.
    mfaMocks.verifyMfaLoginCode.mockImplementation(async (user: { id: string }, code: string) => ({ valid: (user.id === "target-user" && code === "654321") || (user.id === "admin-1" && code === CODE), usedBackupCode: false }));
    await expectStillVisiting(await post({ code: "654321" }), "That code isn't right. Check it and try again.");
    expect(mfaMocks.verifyMfaLoginCode.mock.calls.map(([user]) => user.id)).toEqual(["admin-1"]);
  });

  it("does not take the same code twice", async () => {
    // As at sign-in: the check claims a code's time step, so a second use of it matches nothing (mfa.ts).
    const used = new Set<string>();
    mfaMocks.verifyMfaLoginCode.mockImplementation(async (_user: unknown, code: string) => { const valid = code === CODE && !used.has(code); used.add(code); return { valid, usedBackupCode: false }; });
    expect((await (await post({ code: CODE })).json()).user).toBeDefined();
    // The admin starts another visit and something inside it sends the code it saw typed.
    vi.clearAllMocks();
    authMocks.requireCurrentUser.mockResolvedValue({ ...visitor, sessionId: "support-session-2" });
    await expectStillVisiting(await post({ code: CODE }), "That code isn't right. Check it and try again.");
  });

  it("ends the visit after five wrong codes and sends the browser to the sign-in page", async () => {
    for (let wrong = 1; wrong <= 4; wrong++) await expectStillVisiting(await post({ code: `00000${wrong}` }), "That code isn't right. Check it and try again.");
    const fifth = await post({ code: "000005" });
    await expectSignIn(fifth, "Too many wrong codes. The visit has ended. Sign in again.");
    expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({ action: "IMPERSONATION_ENDED", sourceIp: "203.0.113.9", metadata: { backToOwnSession: false, ended: "TOO_MANY_WRONG_CODES" } }));
    expect(mfaMocks.verifyMfaLoginCode).toHaveBeenCalledTimes(5);
  });

  it("checks no more than five of many wrong codes sent at the same moment", async () => {
    mfaMocks.verifyMfaLoginCode.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return { valid: false, usedBackupCode: false }; });
    await Promise.all(Array.from({ length: 40 }, (_, index) => post({ code: String(100000 + index) })));
    expect(mfaMocks.verifyMfaLoginCode).toHaveBeenCalledTimes(5);
  });

  it("does not even check a code once the admin's wrong tries are used up in other visits", async () => {
    limits.counts.set("session-check:code:admin-1", 5);
    await expectSignIn(await post({ code: CODE }), "Too many wrong codes. The visit has ended. Sign in again.");
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
  });

  it("does not count right codes: an admin who leaves many visits in a row is never told about wrong codes", async () => {
    mfaMocks.verifyMfaLoginCode.mockResolvedValue({ valid: true, usedBackupCode: false });
    for (let n = 1; n <= 12; n++) {
      authMocks.requireCurrentUser.mockResolvedValue({ ...visitor, sessionId: `support-session-${n}` });
      expect((await (await post({ code: CODE })).json()).user, `visit ${n}`).toMatchObject({ id: "admin-1" });
    }
    expect(limits.counts.get("session-check:code:admin-1")).toBe(0);
  });

  it("writes down that the admin's tries are used up", async () => {
    for (let wrong = 1; wrong <= 5; wrong++) await post({ code: `00000${wrong}` });
    expect(accountEvents.recordAccountSecurityEvent.mock.calls.filter(([, action]) => action === "CHECKS_STOPPED")).toEqual([
      [{ id: "admin-1", tenantId: null }, "CHECKS_STOPPED", { outcome: "DENIED", sourceIp: "203.0.113.9", metadata: { supportSessionId: "support-session-1", check: "CODE", minutes: 15 } }],
    ]);
  });

  it("counts a code that is far too long as a wrong try without checking it", async () => {
    await expectStillVisiting(await post({ code: "9".repeat(201) }), "That code isn't right. Check it and try again.");
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
    expect(limits.counts.get("support-exit-code:session:support-session-1")).toBe(1);
    expect(accountEvents.recordAccountSecurityEvent).toHaveBeenCalledWith({ id: "admin-1", tenantId: null }, "MFA_VERIFICATION_FAILED", { outcome: "DENIED", sourceIp: "203.0.113.9", metadata: { supportSessionId: "support-session-1" } });
  });

  it("refuses a body that is too large before anything else", async () => {
    const response = await post(JSON.stringify({ code: "1".repeat(20_000) }));
    expect(response.status).toBe(413);
    expect(repoMocks.getCurrentUserById).not.toHaveBeenCalled();
    expect(visitEnded()).toEqual([]);
  });

  it("always offers a way out without a code: the visit ends and the browser goes to the sign-in page", async () => {
    await expectSignIn(await post({ endVisit: true }), null);
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
    expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({ action: "IMPERSONATION_ENDED", sourceIp: "203.0.113.9", metadata: { backToOwnSession: false, ended: "WITHOUT_CODE" } }));
  });

  it("the way out gives no admin session even when a right code comes with it", async () => {
    await expectSignIn(await post({ endVisit: true, code: CODE }), null);
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
  });

  it.each([
    ["was signed out or revoked", ownSession({ revokedAt: new Date().toISOString() })],
    ["reached its last day", ownSession({ expiresAt: new Date(Date.now() - 1000).toISOString() })],
    ["sat unused for longer than the idle limit", ownSession({ lastActiveAt: new Date(Date.now() - 2 * HOUR).toISOString() })],
    ["no longer exists", null],
    ["belongs to somebody else", ownSession({ userId: "admin-2" })],
    ["is itself a support session", ownSession({ isImpersonation: true })],
  ])("asks for no code and sends the admin to the sign-in page when their own session %s", async (_why, row) => {
    sessionsAre(row);
    await expectSignIn(await post());
    // The visit is ended and written down all the same.
    expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({ action: "IMPERSONATION_ENDED", sourceIp: "203.0.113.9", metadata: { backToOwnSession: false, ended: "OWN_SESSION_ENDED" } }));
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
  });

  it("a right code does not bring back a session that has ended", async () => {
    sessionsAre(ownSession({ revokedAt: new Date().toISOString() }));
    await expectSignIn(await post({ code: CODE }));
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
  });

  it("sends a support session that names no earlier session to the sign-in page", async () => {
    // A token from before this rule, or one copied from somewhere else: the admin's id alone opens nothing.
    authMocks.requireCurrentUser.mockResolvedValue({ ...visitor, impersonatorSessionId: null });
    await expectSignIn(await post({ code: CODE }));
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
  });

  it.each([
    ["was removed", { ...admin, deletedAt: new Date().toISOString() }],
    ["was deactivated", { ...admin, status: "INACTIVE" }],
    ["is no longer a platform admin", { ...admin, isPlatformAdmin: false, platformAdminId: null }],
    ["has two-factor switched off", { ...admin, mfaEnabled: false }],
    ["is gone", null],
  ])("sends the admin to the sign-in page when their account %s, and still ends the visit", async (_why, account) => {
    repoMocks.getCurrentUserById.mockResolvedValue(account);
    await expectSignIn(await post({ code: CODE }));
    expect(visitEnded()[0][1]).toEqual(expect.arrayContaining(["support-session-1", "IMPERSONATION_EXIT"]));
    expect(mfaMocks.verifyMfaLoginCode).not.toHaveBeenCalled();
  });

  it("answers 500 and gives no admin cookie when the audit cannot be written", async () => {
    platformAuditMocks.writePlatformAuditRow.mockRejectedValueOnce(new Error("injected audit failure"));
    const response = await post({ code: CODE });
    expect(response.status).toBe(500);
    expect(response.cookies.get("token")).toBeUndefined();
    expect(madeSessions()).toEqual([]);
  });
});
