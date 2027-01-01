/**
 * Local-only real-database and Redis check of the limits at sign-in (audit of January 2027, AUTH-04, AUTH-05, AUTH-06
 * and AUTH-15; src/lib/server/sign-in-locks.ts):
 *   - an office behind one address with many right sign-ins isn't blocked;
 *   - wrong passwords from one place lock the account there and nowhere else; many at once don't get past the limit;
 *   - an email nobody has is answered the same; the person gets one email;
 *   - a password reset, the workspace admin's Unlock and the Super Admin's each end it for every place, with audit
 *     lines; an admin of another workspace, a person who isn't an admin and a support session can't unlock;
 *   - the lists show who is locked; wrong two-factor codes wait and end the same way.
 * Temporary workspaces and accounts, removed afterwards.
 * Run: tsx scripts/sign-in-locks-smoke.ts (needs REDIS_URL)
 */
import { createRequire } from "module";
import { randomInt, randomUUID } from "crypto";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { signAuthToken, signMfaPendingToken } from "../src/lib/server/auth";
import { adminGeneratePasswordResetToken, resetPasswordWithToken } from "../src/lib/server/password-policy";
import { sendSignInAlertThroughIntent } from "../src/lib/server/comm-platform-producer";
import { sealSecret } from "../src/lib/server/secret-encryption";
import { credentialRef } from "../src/lib/server/secret-locations";
import { setSystemEmailTransportForTests } from "../src/lib/server/system-email";
import { generateTotpSecret, hotpWithRawKey } from "../src/lib/server/totp";
import { POST as login } from "../src/app/api/auth/login/route";
import { POST as verifyCode } from "../src/app/api/auth/mfa/verify/route";
import { POST as unlockRoute } from "../src/app/api/admin/users/[id]/unlock/route";
import { POST as peopleAction } from "../src/app/api/platform-admin/people/[id]/route";
import { GET as findPeople } from "../src/app/api/platform-admin/people/route";
import { GET as accessStatus } from "../src/app/api/users/access-status/route";

const d = createRequire(import.meta.url)("./db-utils.js");
const PASSWORD = "Demo-Pass-2027!", NEW_PASSWORD = "Another-Demo-2027!";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function codeOf(seed: string) {
  let bits = "";
  for (const letter of seed) bits += BASE32.indexOf(letter).toString(2).padStart(5, "0");
  return hotpWithRawKey(Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2))), Math.floor(Date.now() / 30_000));
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  assert.ok(process.env.REDIS_URL, "REDIS_URL is needed: locks are counted there");
  process.env.JWT_SECRET ||= "sign-in-locks-smoke-local-signing-value";
  process.env.PLATFORM_AUTH_EMAIL_ROUTE = "smtp";
  const mails: Array<{ to: string; subject: string }> = [];
  setSystemEmailTransportForTests({ sendMail: async (mail: any) => { mails.push({ to: mail.to, subject: mail.subject }); } } as any);
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const same = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks += 1; };
  // Addresses of this run only, so that the counts of an earlier one don't matter.
  const block = `10.${randomInt(1, 250)}.${randomInt(1, 250)}`;
  let last = 0;
  const place = () => `${block}.${(last += 1)}`;
  const tag = randomUUID().slice(0, 8), tenants = [randomUUID(), randomUUID()], adminRoles = tenants.map(() => randomUUID()), roles = tenants.map(() => randomUUID()), platformRole = randomUUID();
  const users: string[] = [];
  try {
    const hash = await bcrypt.hash(PASSWORD, 10);
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, $2, '{}', now())`, [platformRole, `Demo platform ${tag}`]);
    for (const [index, id] of tenants.entries()) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, `Demo ${index + 1} ${tag}`]);
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Demo admin', '{"modules":{"admin":"full"},"recordAccess":"ALL"}', now()), ($3, $2, 'Demo counsellor', '{"recordAccess":"OWN"}', now())`, [adminRoles[index], id, roles[index]]);
    }
    const add = async (tenant: number | null, name: string, admin = false) => {
      const id = randomUUID(), email = `${name}.${tag}@example.invalid`;
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, $5, $6, 'ACTIVE', now())`, [id, tenant === null ? null : tenants[tenant], email, `Demo ${name} ${tag}`, hash, tenant === null ? platformRole : admin ? adminRoles[tenant] : roles[tenant]]);
      users.push(id);
      return { id, email, tenantId: tenant === null ? null : tenants[tenant]! };
    };
    const twoFactorOn = async (person: { id: string; tenantId: string | null }) => {
      const seed = generateTotpSecret();
      await q(`update "User" set "mfaEnabled" = true, "mfaSecret" = $2 where id = $1`, [person.id, sealSecret(seed, { purpose: "user.mfa_secret", tenantId: person.tenantId, ref: credentialRef("user.mfa_secret", person.id) })]);
      return seed;
    };
    // Each request in its own context, as on the server.
    const fresh = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
    const call = async (route: (request: Request, context: any) => Promise<Response>, path: string, options: { body?: unknown; from?: string; token?: string; id?: string; method?: string } = {}) => {
      const answer = await fresh(() => route(new Request(`http://localhost:3000/api${path}`, {
        method: options.method ?? "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": options.from ?? `${block}.250`, ...(options.token ? { cookie: `token=${options.token}`, authorization: `Bearer ${options.token}` } : {}) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      }), { params: Promise.resolve({ id: options.id ?? "" }) }));
      return { status: answer.status, body: await answer.json().catch(() => null) };
    };
    const attempt = (email: string, password: string, from: string) => call(login, "/auth/login", { body: { email, password }, from });
    const many = async (count: number, email: string, password: string, from: string) => { const all: number[] = []; for (let n = 0; n < count; n += 1) all.push((await attempt(email, password, from)).status); return all; };
    const signedIn = async (person: { id: string; tenantId: string | null }, more: Record<string, unknown> = {}) => {
      const sid = randomUUID();
      await q(`insert into "UserSession" (id, "userId", "tenantId", "isImpersonation", "impersonatedBy", "expiresAt") values ($1, $2, $3, $4, $5, now() + interval '1 hour')`, [sid, person.id, person.tenantId, !!more.isImpersonating, more.impersonatedBy ?? null]);
      return signAuthToken({ sub: person.id, email: "x", name: "x", tenantId: person.tenantId, roleId: null, isPlatformAdmin: false, platformAdminId: null, sid, ...more } as any);
    };
    const unlock = (token: string, id: string) => call(unlockRoute, `/admin/users/${id}/unlock`, { token, id });

    // ---- An office behind one address.
    const office = place();
    const colleagues = await Promise.all([1, 2, 3].map((n) => add(0, `colleague${n}`)));
    const mornings: number[] = [];
    for (let n = 0; n < 24; n += 1) mornings.push((await attempt(colleagues[n % 3]!.email, PASSWORD, office)).status);
    same(mornings, Array(24).fill(200), "24 right sign-ins in a row from one address, eight for each person");

    // ---- A lock holds only where the wrong passwords come from.
    const target = await add(0, "target"), attacker = place(), home = place();
    const together = await Promise.all(Array.from({ length: 15 }, () => attempt(target.email, "not it", attacker)));
    same([together.filter((answer) => answer.status === 401).length, together.filter((answer) => answer.status === 429).length], [5, 10], "15 wrong ones at the same moment: only five are compared");
    const there = await attempt(target.email, PASSWORD, attacker);
    same([there.status, there.body.message], [429, 'Too many wrong passwords. Wait 30 minutes, choose a new password with "Forgot password?", or ask an admin to unlock your account.'], "there, the right password doesn't help either");
    same((await attempt(target.email, PASSWORD, home)).status, 200, "the person signs in at home");
    same((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'ACCOUNT_LOCKED'`, [tenants[0], target.id]))[0].n, 1, "one audit line for the lock");
    const nobody = place(), nobodys = `nobody.${tag}@example.invalid`;
    same(await many(5, nobodys, "not it", nobody), Array(5).fill(401), "an email nobody has: five wrong ones");
    same(await attempt(nobodys, "not it", nobody), there, "and then the same answer");
    await new Promise((done) => setTimeout(done, 300));
    same(mails, [{ to: target.email, subject: "Too many wrong passwords for your account" }], "one email, to the person, none for the email nobody has");

    // ---- The lists, and the workspace admin's Unlock.
    const admin = await add(0, "admin", true), stranger = await add(1, "stranger", true);
    const adminToken = await signedIn(admin), strangerToken = await signedIn(stranger);
    const locks = async (token: string) => ((await call(accessStatus, "/users/access-status", { token, method: "GET" })).body.locks as any[]).map((lock) => [lock.userId, lock.kind]);
    same([await locks(adminToken), await locks(strangerToken)], [[[target.id, "PASSWORD"]], []], "the Users page shows the lock to this workspace only");
    same((await unlock(strangerToken, target.id)).status, 404, "an admin of another workspace can't unlock");
    same((await unlock(await signedIn(colleagues[0]!), target.id)).status, 403, "nor can somebody who isn't an admin");
    const superAdmin = await add(null, "super");
    await twoFactorOn(superAdmin);
    const membership = randomUUID();
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "isActive", "updatedAt") values ($1, $2, '{}', true, now())`, [membership, superAdmin.id]);
    same((await unlock(await signedIn(admin, { isImpersonating: true, impersonatedBy: superAdmin.id }), target.id)).status, 403, "nor can a support session");
    same((await attempt(target.email, PASSWORD, attacker)).status, 429, "still locked");
    const second = place();
    await many(5, target.email, "not it", second);
    same((await unlock(adminToken, target.id)).status, 200, "the admin unlocks");
    same([(await attempt(target.email, PASSWORD, attacker)).status, (await attempt(target.email, PASSWORD, second)).status, await locks(adminToken)], [200, 200, []], "at both places, and the list is empty");
    same((await q(`select "userId", diff->>'unlockedBy' as by from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'ACCOUNT_UNLOCKED'`, [tenants[0], target.id])), [{ userId: admin.id, by: admin.id }], "one audit line, by the admin");

    // ---- A completed password reset.
    await many(6, target.email, "not it", attacker);
    same((await attempt(target.email, PASSWORD, attacker)).status, 429, "locked again");
    const { token: resetToken } = await fresh(() => runWithTenantContext({ tenantId: tenants[0]!, userId: admin.id, roleId: null }, () => adminGeneratePasswordResetToken(admin, target.id, tenants[0]!)));
    await fresh(() => resetPasswordWithToken(resetToken, NEW_PASSWORD));
    same((await attempt(target.email, NEW_PASSWORD, attacker)).status, 200, "a reset ends the lock");

    // ---- The Super Admin's Unlock: for anybody.
    const superToken = await signedIn(superAdmin, { isPlatformAdmin: true, platformAdminId: membership });
    const act = (id: string, body: unknown, token = superToken) => call(peopleAction, `/platform-admin/people/${id}`, { token, id, body });
    const platformPerson = await add(null, "platform"), from = place();
    await many(5, platformPerson.email, "not it", from);
    await many(5, target.email, "not it", from);
    const found = (await call(findPeople, `/platform-admin/people?search=${tag}`, { token: superToken, method: "GET" })).body.people as any[];
    same(found.filter((person) => person.lockedUntil).map((person) => person.id).sort(), [platformPerson.id, target.id].sort(), "People shows both who are locked, one without a workspace");
    same((await act(target.id, { action: "UNLOCK" })).status, 400, "a reason is needed");
    same((await act(target.id, { action: "UNLOCK", reason: "They asked by phone" }, adminToken)).status, 403, "a workspace admin can't use it");
    for (const person of [platformPerson, target]) same((await act(person.id, { action: "UNLOCK", reason: "They asked by phone" })).status, 200, "unlocked");
    same([(await attempt(platformPerson.email, PASSWORD, from)).status, (await attempt(target.email, NEW_PASSWORD, from)).status], [200, 200], "both can sign in there");
    same((await q(`select "targetId", "targetTenantId", reason from "PlatformAuditLog" where "actorUserId" = $1 and action = 'USER_UNLOCKED_BY_PLATFORM' order by "occurredAt"`, [superAdmin.id])),
      [{ targetId: platformPerson.id, targetTenantId: null, reason: "They asked by phone" }, { targetId: target.id, targetTenantId: tenants[0], reason: "They asked by phone" }], "in the platform audit log");
    same((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and "userId" = $3 and action = 'ACCOUNT_UNLOCKED'`, [tenants[0], target.id, superAdmin.id]))[0].n, 1, "and in the workspace's own");

    // ---- Two-factor codes.
    const coder = await add(0, "coder"), seed = await twoFactorOn(coder);
    const code = async (value: string) => (await call(verifyCode, "/auth/mfa/verify", { body: { mfaToken: await signMfaPendingToken(coder.id), code: value }, from: home })).status;
    // Letters can't be right by chance, as six digits can.
    const wrong = await Promise.all(Array.from({ length: 12 }, () => code("ZZZZ-ZZZZ")));
    same([wrong.filter((status) => status === 401).length, wrong.filter((status) => status === 429).length], [5, 7], "12 wrong codes at the same moment: only five are checked");
    same([await code(codeOf(seed)), await locks(adminToken)], [429, [[coder.id, "CODE"]]], "then a right one has to wait, and the Users page shows it");
    same((await unlock(adminToken, coder.id)).status, 200, "the admin unlocks");
    same(await code(codeOf(seed)), 200, "and the right code works");

    // ---- The same notice through the outbox of platform emails.
    await sendSignInAlertThroughIntent(target.id, { kind: "LOCKED", minutes: 30 });
    same((await q(`select "templateId", purpose from "PlatformMessageIntent" where "subjectUserId" = $1`, [target.id])), [{ templateId: "system.sign_in_alert", purpose: "SYSTEM_SECURITY_NOTICE" }], "the database takes the new notice");
    console.log(JSON.stringify({ status: "passed", checks }));
  } finally {
    setSystemEmailTransportForTests(null);
    await q(`delete from "PlatformMessageIntent" where "subjectUserId" = any($1::text[])`, [users]).catch(() => undefined);
    await q(`delete from "PlatformAdmin" where "userId" = any($1::text[])`, [users]).catch(() => undefined);
    for (const table of ["UserSession", "PasswordHistory", "TrustedDevice", "MfaBackupCode", "Notification"]) await q(`delete from "${table}" where "userId" = any($1::text[])`, [users]).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 5; pass += 1) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "User" where id = any($1::text[])`, [users]).catch((error) => console.error("temporary accounts were not removed:", error.message));
    await q(`delete from "Role" where id = $1`, [platformRole]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]).catch((error) => console.error("temporary workspaces were not removed:", error.message));
    await pool.end();
  }
}
// Imported server modules can keep background handles open; exit explicitly.
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
