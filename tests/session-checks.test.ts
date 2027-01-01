import { beforeEach, describe, expect, it, vi } from "vitest";

// Audit of January 2027, AUTH-04: a signed-in session (or whoever copied it) gets five wrong passwords and five wrong
// codes in 15 minutes, each written down; and a wrong code costs next to nothing to refuse.
const mocks = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://127.0.0.1:1";
  return {
    user: { id: "user-1", tenantId: "tenant-a" as string | null, email: "demo@example.invalid", sessionId: "session-1" },
    row: { mfaEnabled: true, mfaSecret: "SEED" as string | null, password: "hashed:right" },
    codes: [] as Array<{ id: string; codeHash: string; used: boolean }>,
    audit: vi.fn(async (..._args: any[]) => undefined),
    platformAudit: vi.fn(async (..._args: any[]) => "audit"),
    compared: 0,
    change: vi.fn(),
  };
});
vi.mock("ioredis", () => ({
  default: vi.fn().mockImplementation(function RedisMock() {
    const down = async () => { throw new Error("unreachable"); };
    const batch: any = { incr: () => batch, expire: () => batch, ttl: () => batch, exec: down };
    return { on() {}, multi: () => batch, get: down, ttl: down, del: down, eval: down };
  }),
}));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => mocks.user) }));
vi.mock("@/lib/db/query", () => {
  const queryOne = vi.fn(async () => mocks.row);
  const query = vi.fn(async () => mocks.codes.filter((code) => !code.used));
  const execute = vi.fn(async (sql: string, values: any[]) => {
    if (sql.startsWith('insert into "MfaBackupCode"')) mocks.codes.push({ id: values[0], codeHash: values[3], used: false });
    if (sql.startsWith('delete from "MfaBackupCode"')) mocks.codes.length = 0;
    if (sql.startsWith('update "MfaBackupCode"')) { const code = mocks.codes.find((entry) => entry.id === values[1] && !entry.used); if (code) code.used = true; return code ? 1 : 0; }
    return 1;
  });
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
vi.mock("@/lib/server/password-policy", () => ({
  PasswordPolicyError: class extends Error { errors = ["Use at least 12 characters"]; },
  changeOwnPassword: mocks.change,
  recordAccountSecurityEvent: vi.fn(async (user: any, action: string, details?: any) => void (user.tenantId ? await mocks.audit(user, action, details) : await mocks.platformAudit(`PLATFORM_${action}`, details))),
}));
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicyForAuthUser: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/server/sessions", () => ({ revokeAllOtherSessions: vi.fn(async () => undefined), revokeAllSessionsForUser: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/system-email", () => ({ isSystemEmailConfigured: () => false, sendSystemEmail: vi.fn() }));
vi.mock("@/lib/server/totp", async (original) => ({ ...(await original<typeof import("@/lib/server/totp")>()), matchTotpStep: (_seed: string, code: string) => (code === "123456" ? Date.now() : null) }));
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,x") } }));
vi.mock("bcryptjs", () => ({ default: { compare: vi.fn(async (value: string, hash: string) => { mocks.compared += 1; return hash === `hashed:${value}`; }), hash: vi.fn(async (value: string) => `hashed:${value}`) } }));

import { POST as changePassword } from "@/app/api/auth/change-password/route";
import { POST as turnOff } from "@/app/api/mfa/disable/route";
import { POST as newCodes } from "@/app/api/mfa/regenerate-backup-codes/route";
import { POST as startSetup } from "@/app/api/mfa/enroll/start/route";
import { POST as confirmSetup } from "@/app/api/mfa/enroll/confirm/route";
import { resetRateLimitMemoryForTests } from "@/lib/server/rate-limit";
import { regenerateBackupCodes, verifyMfaLoginCode } from "@/lib/server/mfa";
import { PasswordPolicyError } from "@/lib/server/password-policy";

const post = (body: unknown) => new Request("http://localhost/api/x", { method: "POST", body: JSON.stringify(body) });
const send = async (route: (request: Request) => Promise<Response>, body: unknown) => { const answer = await route(post(body)); return { status: answer.status, message: (await answer.json()).message as string, wait: answer.headers.get("retry-after") }; };
const times = async <T>(count: number, run: () => Promise<T>) => { const all: T[] = []; for (let n = 0; n < count; n += 1) all.push(await run()); return all; };
const actions = () => mocks.audit.mock.calls.map((call) => call[1]).filter((action) => /FAILED|STOPPED/.test(action));
const change = (currentPassword: string) => send(changePassword, { currentPassword, newPassword: "something new" });

beforeEach(() => {
  resetRateLimitMemoryForTests();
  Object.assign(mocks.user, { tenantId: "tenant-a" });
  Object.assign(mocks.row, { mfaEnabled: true, mfaSecret: "SEED" });
  mocks.codes.length = 0; mocks.compared = 0;
  mocks.audit.mockClear(); mocks.platformAudit.mockClear();
  mocks.change.mockReset().mockImplementation(async (_user: unknown, current: string) => { if (current !== "right") throw new Error("INVALID_CURRENT_PASSWORD"); });
});

describe("the current password in a session", () => {
  it("may be wrong five times in 15 minutes, written down each time, and then isn't compared", async () => {
    const answers = await times(6, () => change("wrong"));
    expect(answers.map((answer) => answer.status)).toEqual([400, 400, 400, 400, 400, 429]);
    expect(answers[5]!.message).toMatch(/^Too many wrong passwords\. Wait 15 minutes and try again\.$/);
    expect(Number(answers[5]!.wait)).toBeGreaterThan(800);
    expect((await change("right")).status).toBe(429);
    expect(mocks.change).toHaveBeenCalledTimes(5);
    expect(actions()).toEqual([...Array(5).fill("PASSWORD_CHECK_FAILED"), "CHECKS_STOPPED"]);
  });
  it("shares its count with setting two-factor up", async () => {
    Object.assign(mocks.row, { mfaEnabled: false });
    await times(3, () => change("wrong"));
    await times(2, () => send(startSetup, { currentPassword: "wrong" }));
    expect((await send(startSetup, { currentPassword: "right" })).status).toBe(429);
  });
  it("counts nothing for a right one, also when the new password isn't good enough", async () => {
    expect((await times(8, () => change("right"))).every((answer) => answer.status === 200)).toBe(true);
    mocks.change.mockRejectedValue(new (PasswordPolicyError as any)([]));
    expect((await times(8, () => change("right"))).every((answer) => answer.status === 400)).toBe(true);
    Object.assign(mocks.row, { mfaEnabled: false });
    expect((await times(8, () => send(startSetup, { currentPassword: "right" }))).every((answer) => answer.status === 200)).toBe(true);
    expect(actions()).toEqual([]);
  });
  it("can't be got past by many at once", async () => {
    const answers = await Promise.all(Array.from({ length: 20 }, () => change("wrong")));
    expect(answers.filter((answer) => answer.status === 400)).toHaveLength(5);
    expect(mocks.change).toHaveBeenCalledTimes(5);
  });
});

describe("a two-factor code in a session", () => {
  it("may be wrong five times in 15 minutes over turning off, new backup codes and set-up together", async () => {
    await times(2, () => send(turnOff, { token: "000000" }));
    await times(2, () => send(newCodes, { token: "000000" }));
    Object.assign(mocks.row, { mfaEnabled: false });
    expect((await send(confirmSetup, { token: "000000" })).status).toBe(400);
    Object.assign(mocks.row, { mfaEnabled: true });
    for (const route of [turnOff, newCodes, confirmSetup]) {
      const refused = await send(route, { token: "123456" });
      expect([refused.status, refused.message]).toEqual([429, "Too many wrong codes. Wait 15 minutes and try again."]);
    }
    expect(actions()).toEqual([...Array(5).fill("CODE_CHECK_FAILED"), "CHECKS_STOPPED"]);
    // A count of its own: the password can still be checked.
    expect((await change("right")).status).toBe(200);
  });
  it("goes to the platform audit for an account without a workspace", async () => {
    Object.assign(mocks.user, { tenantId: null });
    await times(5, () => send(turnOff, { token: "000000" }));
    expect(mocks.platformAudit.mock.calls.map(([action]) => action)).toEqual([...Array(5).fill("PLATFORM_CODE_CHECK_FAILED"), "PLATFORM_CHECKS_STOPPED"]);
  });
});

describe("backup codes", () => {
  const old = () => { for (let n = 0; n < 10; n += 1) mocks.codes.push({ id: `old-${n}`, codeHash: `hashed:ABCD-234${n}`, used: false }); };
  const check = (code: string) => verifyMfaLoginCode({ id: "user-1", tenantId: "tenant-a" }, code);

  it("aren't compared with something that can't be one", async () => {
    old();
    for (const code of ["000000", "12345", "ABCD-23455", "hello", "ABCD_2345", " "]) expect((await check(code)).valid).toBe(false);
    expect(mocks.compared).toBe(0);
  });
  it("are stored under a key and checked without a slow hash", async () => {
    const { backupCodes } = await regenerateBackupCodes(mocks.user, "123456");
    expect(mocks.codes).toHaveLength(10);
    for (const { codeHash } of mocks.codes) expect(codeHash).toMatch(/^h1\$[0-9a-f]{64}$/);
    expect(new Set(mocks.codes.map((code) => code.codeHash)).size).toBe(10);
    expect((await check("ABCD-2345")).valid).toBe(false);
    expect(await check(backupCodes[3]!)).toEqual({ valid: true, usedBackupCode: true });
    expect((await check(backupCodes[3]!)).valid).toBe(false);
    // As people type them: small letters, no dash, spaces around.
    expect((await check(` ${backupCodes[4]!.toLowerCase().replace("-", "")} `)).valid).toBe(true);
    expect(mocks.compared).toBe(0);
    // Somebody else's code with the same letters has another hash: the person's own seed is the key.
    const own = mocks.codes[0]!.codeHash;
    mocks.row.mfaSecret = "ANOTHER";
    expect((await check(backupCodes[0]!)).valid).toBe(false);
    expect(mocks.codes[0]!.codeHash).toBe(own);
  });
  it("that were stored before still work, once", async () => {
    old();
    expect(await check("abcd-2343")).toEqual({ valid: true, usedBackupCode: true });
    expect((await check("ABCD-2343")).valid).toBe(false);
  });
});
