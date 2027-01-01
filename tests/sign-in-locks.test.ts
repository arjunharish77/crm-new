import { beforeEach, describe, expect, it, vi } from "vitest";

// Audit of January 2027, AUTH-05, AUTH-06 and AUTH-15. Redis is set but can't be reached here, so the limiter counts in
// this process (the fallback everywhere); scripts/sign-in-locks-smoke.ts checks the same with Redis and the database.
const mocks = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://127.0.0.1:1";
  return {
    people: new Map<string, any>(),
    usedBefore: new Map<string, string[]>(),
    audit: vi.fn(async (..._args: any[]) => undefined),
    platformAudit: vi.fn(async (..._args: any[]) => "audit"),
    sent: [] as Array<{ to: string; subject: string; text: string }>,
    compared: 0,
    code: vi.fn(async (_user: unknown, code: string) => ({ valid: code === "123456", usedBackupCode: false })),
  };
});
vi.mock("ioredis", () => ({
  default: vi.fn().mockImplementation(function RedisMock() {
    const down = async () => { throw new Error("unreachable"); };
    const batch: any = { incr: () => batch, expire: () => batch, ttl: () => batch, exec: down };
    return { on() {}, multi: () => batch, get: down, ttl: down, del: down, eval: down, mget: down };
  }),
}));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({
  getLoginUserByEmail: vi.fn(async (email: string) => mocks.people.get(email) ?? null),
  getLoginUserById: vi.fn(async (id: string) => [...mocks.people.values()].find((person) => person.id === id) ?? null),
  getActivePlatformAdminByUserId: vi.fn(async () => null),
  isTenantSuspended: vi.fn(async () => false),
}));
vi.mock("@/lib/db/query", () => ({
  queryAsSystem: vi.fn(async (sql: string, [id]: string[]) => (sql.includes("UserSession") ? (mocks.usedBefore.get(id) ?? []).map((ipAddress) => ({ ipAddress })) : [])),
  queryOneAsSystem: vi.fn(async (sql: string, [id]: string[]) => (sql.includes('"User"') ? [...mocks.people.values()].find((person) => person.id === id) ?? null : null)),
  query: vi.fn(async () => []), queryOne: vi.fn(async () => null), execute: vi.fn(async () => 1), executeAsSystem: vi.fn(async () => 1),
}));
vi.mock("@/lib/server/security-policy", () => ({
  DEFAULT_SECURITY_POLICY: { maxLoginAttempts: 5, lockoutDurationMinutes: 30 },
  getEffectiveSecurityPolicyForAuthUser: vi.fn(async () => ({ maxLoginAttempts: 5, lockoutDurationMinutes: 30, passwordExpiryDays: 0 })),
}));
vi.mock("@/lib/server/workspace-networks", () => ({ isNetworkAllowedForWorkspace: vi.fn(async () => true) }));
vi.mock("@/lib/server/password-policy", () => ({ passwordRuleForForms: vi.fn(() => ({})), isPasswordExpired: vi.fn(() => false) }));
vi.mock("@/lib/server/mfa", () => ({ isTrustedDevice: vi.fn(async () => false), resolveMfaRequirement: vi.fn(async () => ({ required: false })), isPastMfaGracePeriod: vi.fn(() => false), verifyMfaLoginCode: mocks.code, createTrustedDevice: vi.fn() }));
vi.mock("@/lib/server/login-flow", () => ({ issueSessionForUser: vi.fn(async () => ({ accessToken: "session", expiresInSeconds: 3600 })) }));
vi.mock("@/lib/server/auth", () => ({ signMfaPendingToken: vi.fn(), signPasswordChangeToken: vi.fn(), verifyMfaPendingToken: vi.fn(async (token: string) => token) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/server/platform-audit", () => ({ recordPlatformAuditBestEffort: mocks.platformAudit }));
vi.mock("@/lib/server/system-email", () => ({ isSystemEmailConfigured: () => true, sendSystemEmail: vi.fn(async (mail: any) => { mocks.sent.push(mail); }) }));
vi.mock("bcryptjs", () => ({
  default: { compare: vi.fn(async (value: string, hash: string) => { mocks.compared += 1; await new Promise((done) => setTimeout(done, 1)); return hash === `hashed:${value}`; }), hash: vi.fn(async (value: string) => `hashed:${value}`) },
}));

import { POST as signIn } from "@/app/api/auth/login/route";
import { POST as verifyCode } from "@/app/api/auth/mfa/verify/route";
import { getUserFriendlyError } from "@/lib/error-utils";
import { resetRateLimitMemoryForTests } from "@/lib/server/rate-limit";

const person = (id: string, more = {}) => { const email = `${id}@example.invalid`; mocks.people.set(email, { id, email, name: "Demo Person", password: "hashed:right", tenantId: "tenant-a", roleId: null, status: "ACTIVE", mfaEnabled: false, ...more }); return email; };
const post = (path: string, ip: string, body: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });
const attempt = async (email: string, password: string, ip = "203.0.113.5") => { const answer = await signIn(post("/api/auth/login", ip, { email, password })); return { status: answer.status, message: (await answer.json()).message as string, wait: Number(answer.headers.get("retry-after")) }; };
const code = async (id: string, value: string) => { const answer = await verifyCode(post("/api/auth/mfa/verify", "203.0.113.5", { mfaToken: id, code: value })); return { status: answer.status, message: (await answer.json()).message as string, wait: Number(answer.headers.get("retry-after")) }; };
const times = async <T>(count: number, run: (n: number) => Promise<T>) => { const all: T[] = []; for (let n = 0; n < count; n += 1) all.push(await run(n)); return all; };
const mail = async () => { await new Promise((done) => setTimeout(done, 20)); return mocks.sent; };
const auditActions = () => mocks.audit.mock.calls.map((call) => call[1]);
const locks = () => import("@/lib/server/sign-in-locks");

beforeEach(() => {
  resetRateLimitMemoryForTests();
  mocks.people.clear(); mocks.usedBefore.clear(); mocks.sent.length = 0; mocks.compared = 0;
  mocks.audit.mockClear(); mocks.platformAudit.mockClear();
  vi.useRealTimers();
  vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("APP_URL", "https://crm.example.invalid"); vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "smtp");
});

describe("an office behind one address (AUTH-05)", () => {
  it("lets 60 people in who all type the right password, and one person in ten times", async () => {
    const office = await times(60, (n) => attempt(person(`office-${n}`), "right"));
    expect(office.map((answer) => answer.status)).toEqual(Array(60).fill(200));
    const email = person("often");
    expect((await times(10, () => attempt(email, "right"))).every((answer) => answer.status === 200)).toBe(true);
  });
  it("still has a ceiling on all attempts, 300 in 15 minutes", async () => {
    const email = person("busy");
    const answers = await times(301, () => attempt(email, "right"));
    expect(answers.slice(0, 300).every((answer) => answer.status === 200)).toBe(true);
    expect(answers[300]!.status).toBe(429);
    expect(answers[300]!.message).toMatch(/^Too many sign-ins from this network\. Wait \d+ minutes? and try again\.$/);
  });
  it("stops one place that types wrong passwords for account after account", async () => {
    const answers = await times(51, (n) => attempt(person(`spray-${n}`), "wrong"));
    expect(answers.filter((answer) => answer.status === 401)).toHaveLength(50);
    expect(answers[50]!.status).toBe(429);
    const before = mocks.compared;
    expect((await attempt(person("one-more"), "right")).status).toBe(429);
    expect(mocks.compared).toBe(before);
    expect((await attempt("one-more@example.invalid", "right", "203.0.113.77")).status).toBe(200);
  });
});

describe("a locked account (AUTH-06)", () => {
  it("is locked only where the wrong passwords come from", async () => {
    const email = person("target");
    expect((await times(5, () => attempt(email, "wrong", "198.51.100.9"))).map((answer) => answer.status)).toEqual(Array(5).fill(401));
    const locked = await attempt(email, "right", "198.51.100.9");
    expect(locked.status).toBe(429);
    expect(locked.message).toMatch(/^Too many wrong passwords\. Wait 30 minutes, choose a new password with "Forgot password\?", or ask an admin to unlock your account\.$/);
    expect(locked.wait).toBeGreaterThan(1700);
    expect((await attempt(email, "right", "203.0.113.5")).status).toBe(200);
    expect(auditActions().filter((action) => action === "ACCOUNT_LOCKED")).toHaveLength(1);
  });
  it("can't be got past by sending many at once", async () => {
    const email = person("parallel");
    const answers = await Promise.all(Array.from({ length: 30 }, () => attempt(email, "wrong")));
    expect(answers.filter((answer) => answer.status === 401)).toHaveLength(5);
    expect(answers.filter((answer) => answer.status === 429)).toHaveLength(25);
    expect(mocks.compared).toBe(5);
    expect(auditActions().filter((action) => action === "ACCOUNT_LOCKED")).toHaveLength(1);
  });
  it("answers the same for an email nobody has", async () => {
    const email = person("real");
    const real = await times(7, () => attempt(email, "wrong", "198.51.100.1")), nobody = await times(7, () => attempt("nobody@example.invalid", "wrong", "198.51.100.2"));
    expect(nobody).toEqual(real);
    expect((await mail()).map((sent) => sent.to)).toEqual([email]);
  });
  it("asks for a wait after many wrong ones from many places, which isn't a lock", async () => {
    const email = person("spread");
    for (let n = 0; n < 50; n += 1) expect((await attempt(email, "wrong", `198.51.${Math.floor(n / 4)}.1`)).status).toBe(401);
    expect((await attempt(email, "wrong", "192.0.2.1")).status).toBe(401); // the one of this minute
    const next = await attempt(email, "right", "192.0.2.2");
    expect([next.status, next.message]).toEqual([429, "Too many wrong passwords for this account. Wait a minute and try again."]);
    expect(next.wait).toBeLessThanOrEqual(60);
    // Somebody who has signed in from a place before isn't held up by strangers.
    mocks.usedBefore.set("spread", ["203.0.113.5"]);
    expect((await attempt(email, "right", "203.0.113.5")).status).toBe(200);
  });
  it("is over for every place after the locks are ended", async () => {
    const email = person("unlocked");
    for (const ip of ["198.51.100.1", "198.51.100.2"]) { await times(5, () => attempt(email, "wrong", ip)); expect((await attempt(email, "right", ip)).status).toBe(429); }
    const other = person("still-locked");
    await times(5, () => attempt(other, "wrong", "198.51.100.3"));
    await (await locks()).endSignInLocks("unlocked");
    for (const ip of ["198.51.100.1", "198.51.100.2"]) expect((await attempt(email, "right", ip)).status).toBe(200);
    expect((await attempt(other, "right", "198.51.100.3")).status).toBe(429);
    // And it counts again from the start.
    expect((await times(6, () => attempt(email, "wrong", "198.51.100.1"))).map((answer) => answer.status)).toEqual([401, 401, 401, 401, 401, 429]);
  });
  it("sends the person one email for a lock and three a day at most", async () => {
    const email = person("mailed");
    for (let n = 1; n <= 5; n += 1) await times(7, () => attempt(email, "wrong", `198.51.100.${n}`));
    const sent = await mail();
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({ to: email, subject: "Too many wrong passwords for your account" });
    expect(sent[0]!.text).toContain("30 minutes");
  });
});

describe("what the sign-in page shows", () => {
  const shown = async (answer: Response) => { const body = await answer.json(); return body.code === "USER_MESSAGE" ? body.message : getUserFriendlyError({ message: body.message, status: answer.status }); };
  const typed = async (password: string) => shown(await signIn(post("/api/auth/login", "203.0.113.5", { email: "shown@example.invalid", password })));
  it("is what to do next, never a general text", async () => {
    person("shown");
    expect(await typed("wrong")).toBe('The email or password is wrong. Check both and try again, or choose a new password with "Forgot password?".');
    await times(4, () => attempt("shown@example.invalid", "wrong"));
    expect(await typed("wrong")).toContain("Wait 30 minutes, choose a new password");
    const typedCode = async () => shown(await verifyCode(post("/api/auth/mfa/verify", "203.0.113.5", { mfaToken: "shown", code: "000000" })));
    expect(await typedCode()).toBe("That code isn't right. Check it and try again, or use one of your backup codes.");
    await times(4, () => code("shown", "000000"));
    expect(await typedCode()).toContain("Too many wrong codes. Wait 15 minutes");
  });
});

describe("two-factor codes at sign-in (AUTH-15)", () => {
  it("counts wrong codes only", async () => {
    person("coder");
    expect((await times(12, () => code("coder", "123456"))).every((answer) => answer.status === 200)).toBe(true);
    expect((await times(6, () => code("coder", "000000"))).map((answer) => answer.status)).toEqual([401, 401, 401, 401, 401, 429]);
  });
  it("tells the person after five wrong codes, once a day", async () => {
    const email = person("told");
    await times(4, () => code("told", "000000"));
    expect(await mail()).toEqual([]);
    await code("told", "000000");
    expect((await mail()).map(({ to, subject }) => [to, subject])).toEqual([[email, "Wrong two-factor codes for your account"]]);
    await (await locks()).endSignInLocks("told");
    await times(4, () => code("told", "000000"));
    expect(await mail()).toHaveLength(1);
  });
  it("makes the waits longer after ten wrong codes in a day", async () => {
    person("slow");
    vi.useFakeTimers({ now: new Date("2027-01-01T08:00:00Z"), toFake: ["Date"] });
    const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000 + 1000);
    await times(5, () => code("slow", "000000")); later(15);
    await times(5, () => code("slow", "000000"));
    const waits: number[] = [];
    for (let n = 0; n < 5; n += 1) {
      const refused = await code("slow", "123456");
      expect(refused.status).toBe(429);
      waits.push(Math.round(refused.wait / 60));
      later(waits[n]!);
      expect((await code("slow", "000000")).status).toBe(401);
    }
    expect(waits).toEqual([30, 60, 120, 240, 480]);
  });
  it("lets the person in with a right code after a wait, and right after the locks are ended", async () => {
    person("back");
    vi.useFakeTimers({ now: new Date("2027-01-01T08:00:00Z"), toFake: ["Date"] });
    await times(5, () => code("back", "000000"));
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await times(5, () => code("back", "000000"));
    expect((await code("back", "123456")).status).toBe(429);
    await (await locks()).endSignInLocks("back");
    expect((await times(3, () => code("back", "123456"))).map((answer) => answer.status)).toEqual([200, 200, 200]);
  });
});
