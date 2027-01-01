/**
 * Local-only real-database check of leaving a support ("sign in as") session (audit Jan 2027, AUTH-03).
 * The exit route used to answer with a brand-new 7-day platform-admin session for whoever the support
 * session's token named. Through the real routes, this checks that:
 *   - a visit starts from the admin's own session, which stays as it is, and a second visit can't be
 *     started from inside the first;
 *   - leaving asks for the admin's own two-factor code (owner decision, 1 Jan 2027): without one the visit
 *     goes on, also from a remembered browser; a wrong code, the visited person's code and a code used
 *     before are refused and written to the platform audit log; five wrong codes end the visit;
 *   - with a right code (or a backup code, once) the admin is back on that same session: no new session
 *     row, a token that ends when that session does, the support session ended, the platform audit row
 *     written with the request's address;
 *   - "End visit and sign in again" needs no code and gives no admin session;
 *   - an ended support session can't be used again to get anything;
 *   - when the admin's own session was revoked, has expired, sat idle too long, or the admin is no longer a
 *     platform admin, no code is asked: leaving clears the cookie and makes nothing, and the browser goes to
 *     the sign-in page;
 *   - a support-session token that names no earlier session gets no admin session either.
 * Temporary workspace and platform admin, removed afterwards (the platform audit log is append-only:
 * its rows stay).
 * Run: tsx scripts/support-session-exit-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getUserFromToken, signAuthToken } from "../src/lib/server/auth";
import { createTrustedDevice } from "../src/lib/server/mfa";
import { clearRateLimit, peekRateLimit } from "../src/lib/server/rate-limit";
import { sealSecret } from "../src/lib/server/secret-encryption";
import { credentialRef } from "../src/lib/server/secret-locations";
import { getEffectiveSecurityPolicyForAuthUser } from "../src/lib/server/security-policy";
import { generateTotpSecret, hotpWithRawKey } from "../src/lib/server/totp";
import { POST as startVisit } from "../src/app/api/platform-admin/impersonate/route";
import { POST as leaveVisit } from "../src/app/api/platform-admin/exit-impersonation/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const ADDRESS = "203.0.113.77";
const WRONG = "That code isn't right. Check it and try again.";

// What an authenticator app shows for a seed: now, or a time step earlier or later.
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function codeOf(seed: string, stepOffset = 0) {
  let bits = "";
  for (const letter of seed) bits += BASE32.indexOf(letter).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  return hotpWithRawKey(key, Math.floor(Date.now() / 30_000) + stepOffset);
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  process.env.JWT_SECRET ||= "support-session-exit-smoke-local-signing-value";
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID(), adminId = randomUUID(), adminRole = randomUUID(), membership = randomUUID(), userId = randomUUID(), userRole = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Support session smoke', now())`, [tenantId]);
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke counsellor', '{"recordAccess":"OWN"}', now()), ($3, null, 'Smoke platform', '{}', now())`, [userRole, tenantId, adminRole]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Visited person', 'x', $4, 'ACTIVE', now())`, [userId, tenantId, `visited.${userId.slice(0, 8)}@smoke.invalid`, userRole]);
    await q(`insert into "User" (id, email, name, password, "roleId", "mfaEnabled", status, "updatedAt") values ($1, $2, 'Smoke platform admin', 'x', $3, true, 'ACTIVE', now())`, [adminId, `platform.${adminId.slice(0, 8)}@smoke.invalid`, adminRole]);
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "canImpersonate", "updatedAt") values ($1, $2, '{}', true, now())`, [membership, adminId]);
    // Two-factor for both: the admin's authenticator and one backup code, and the visited person's own authenticator.
    const adminSeed = generateTotpSecret(), visitedSeed = generateTotpSecret(), backupCode = "SMKE-2345";
    const sealed = (seed: string, id: string, workspace: string | null) => sealSecret(seed, { purpose: "user.mfa_secret", tenantId: workspace, ref: credentialRef("user.mfa_secret", id) });
    await q(`update "User" set "mfaEnabled" = true, "mfaSecret" = $2 where id = $1`, [adminId, sealed(adminSeed, adminId, null)]);
    await q(`update "User" set "mfaEnabled" = true, "mfaSecret" = $2 where id = $1`, [userId, sealed(visitedSeed, userId, tenantId)]);
    await q(`insert into "MfaBackupCode" (id, "userId", "tenantId", "codeHash", used, "createdAt") values ($1, $2, null, $3, false, now())`, [randomUUID(), adminId, await bcrypt.hash(backupCode, 10)]);
    /** A six-digit code that is none of the three the admin's authenticator would be right with. */
    const wrongCode = () => { const right = [-1, 0, 1].map((step) => codeOf(adminSeed, step)); for (let n = 100_000; ; n++) if (!right.includes(String(n))) return String(n); };

    // Each request in its own context, as on the server: the person of one must not stay the one acting in the next.
    const fresh = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
    const send = (handler: (request: Request) => Promise<Response>, path: string, token: string, body?: unknown, cookies = "") => fresh(() => handler(new Request(`http://localhost:3000/api${path}`, {
      method: "POST", headers: { cookie: `token=${token}${cookies}`, authorization: `Bearer ${token}`, origin: "http://localhost:3000", "x-forwarded-for": ADDRESS, "user-agent": "support-session-exit-smoke", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })) as Promise<Response & { cookies: { get(name: string): { value: string; maxAge?: number; expires?: number | Date } | undefined } }>);
    const whoIs = (token: string) => fresh(() => getUserFromToken(token, ADDRESS));
    /** The admin signs in: a session row of their own and its token. */
    const signIn = async () => {
      const sid = randomUUID();
      await q(`insert into "UserSession" (id, "userId", "tenantId", "expiresAt") values ($1, $2, null, now() + interval '3 hours')`, [sid, adminId]);
      return { sid, token: await signAuthToken({ sub: adminId, email: "x", name: "Smoke platform admin", tenantId: null, roleId: adminRole, isPlatformAdmin: true, platformAdminId: membership, sid }) };
    };
    const visit = async (own: { token: string }) => {
      const response = await send(startVisit, "/platform-admin/impersonate", own.token, { tenantId, userId, reason: "Support session smoke" });
      assert.equal(response.status, 200, `a visit starts (${await response.clone().text()})`);
      const token = response.cookies.get("token")!.value;
      return { token, claims: jwt.decode(token) as Record<string, any> };
    };
    const sessionsOf = async (id: string) => q(`select id, "isImpersonation", "revokedAt", "revokedReason", "ipAddress" from "UserSession" where "userId" = $1 order by "createdAt"`, [id]);
    const ended = async (sid: string) => (await q(`select "revokedAt" is not null as ended, "revokedReason" from "UserSession" where id = $1`, [sid]))[0];
    const auditRows = async (action: string, sid: string) => q(`select "sourceIp", metadata from "PlatformAuditLog" where action = $1 and "actorUserId" = $2 and after->>'sessionId' = $3`, [action, adminId, sid]);
    /** The tries at the admin's code during one visit, as the platform audit log has them. */
    const codeTries = async (action: string, sid: string) => q(`select "sourceIp", outcome from "PlatformAuditLog" where action = $1 and "actorUserId" = $2 and metadata->>'supportSessionId' = $3`, [action, adminId, sid]);
    const leave = (support: { token: string }, body?: unknown, cookies?: string) => send(leaveVisit, "/platform-admin/exit-impersonation", support.token, body, cookies);
    /** Leaving must answer "signed out": a cleared cookie, the words for the sign-in page (none when the admin chose it), and no session made for the admin. */
    const leavesToSignIn = async (support: { token: string; claims: Record<string, any> }, why: string, body?: unknown, words: RegExp | null = /Sign in again/) => {
      const before = (await sessionsOf(adminId)).length;
      const response = await leave(support, body);
      const answer = await response.json();
      check(response.status === 200 && answer.signedOut === true && answer.user === undefined && (words ? words.test(answer.message) : answer.message === undefined), `${why}: leaving answers "signed out"${words ? " with a plain reason" : ""}`);
      check(response.cookies.get("token")?.value === "", `${why}: the session cookie is cleared`);
      check((await sessionsOf(adminId)).length === before, `${why}: no session is made for the admin`);
      check((await ended(support.claims.sid)).ended, `${why}: the support session is ended all the same`);
    };
    /** Leaving must answer that a code is needed, and leave everything as it was. */
    const staysVisiting = async (support: { token: string; claims: Record<string, any> }, why: string, body?: unknown, cookies?: string) => {
      const before = (await sessionsOf(adminId)).length;
      const response = await leave(support, body, cookies);
      const answer = await response.json();
      const wrong = !!(body as { code?: string } | undefined)?.code;
      check(response.status === 200 && answer.codeNeeded === true && answer.user === undefined && answer.message === (wrong ? WRONG : undefined), `${why}: the answer is that ${wrong ? "the code isn't right" : "a code is needed"}`);
      check(!new RegExp(`${adminId}|platform\\.|Smoke platform admin|${membership}`).test(JSON.stringify(answer)), `${why}: it says nothing about the admin`);
      check(!response.cookies.get("token"), `${why}: the cookie is left alone`);
      check(!(await ended(support.claims.sid)).ended && !!(await whoIs(support.token))?.isImpersonating, `${why}: the visit goes on`);
      check((await sessionsOf(adminId)).length === before && (await auditRows("IMPERSONATION_ENDED", support.claims.sid)).length === 0, `${why}: nothing is made or written about an end`);
    };

    // ---- 1. Start, and leave with the admin's own session still good.
    const own = await signIn();
    const first = await visit(own);
    check(first.claims.isImpersonating === true && first.claims.isPlatformAdmin === false && first.claims.impersonatedBy === adminId, "the visit's token is the visited person's, never a platform admin's");
    check(first.claims.impersonatorSid === own.sid, "the visit remembers the admin's own session");
    check(!(await ended(own.sid)).ended && (await whoIs(own.token))?.isPlatformAdmin === true, "the admin's own session is not ended by starting a visit");
    const supportRow = (await sessionsOf(userId)).find((row) => row.id === first.claims.sid);
    check(supportRow?.isImpersonation === true && supportRow.ipAddress === ADDRESS, "the support session is saved with the request's address");
    check((await auditRows("IMPERSONATION_STARTED", first.claims.sid))[0]?.sourceIp === ADDRESS, "the start is in the platform audit log with the address");

    const second = await send(startVisit, "/platform-admin/impersonate", first.token, { tenantId, userId, reason: "A second visit" });
    check(second.status === 403 && !second.cookies.get("token"), "a second visit can't be started from inside a support session");

    // ---- 2. Leaving asks for the admin's own code.
    await staysVisiting(first, "no code");
    const remembered = await createTrustedDevice({ id: adminId, tenantId: null }, "support-session-exit-smoke", ADDRESS);
    await staysVisiting(first, "no code, from a browser the admin asked to be remembered", { rememberDevice: true }, `; mfa_trusted_device=${remembered.token}`);
    await staysVisiting(first, "a wrong code", { code: wrongCode() });
    const wrongTries = await codeTries("PLATFORM_MFA_VERIFICATION_FAILED", first.claims.sid);
    check(wrongTries.length === 1 && wrongTries[0].sourceIp === ADDRESS && wrongTries[0].outcome === "DENIED", "the wrong try is in the platform audit log with the request's address");
    await staysVisiting(first, "the visited person's own code", { code: codeOf(visitedSeed) });

    const adminSessions = (await sessionsOf(adminId)).length;
    const rightCode = codeOf(adminSeed);
    const back = await leave(first, { code: rightCode });
    const backBody = await back.json();
    check(back.status === 200 && backBody.user?.id === adminId && backBody.user?.isPlatformAdmin === true && !backBody.signedOut, "with the admin's code, leaving answers with the admin");
    const cookie = back.cookies.get("token")!;
    const returned = jwt.verify(cookie.value, process.env.JWT_SECRET!) as Record<string, any>;
    check(returned.sub === adminId && returned.sid === own.sid && !returned.isImpersonating, "the cookie is for the very session the visit was started from");
    check(returned.exp - returned.iat <= 3 * 3600 && cookie.maxAge === returned.exp - returned.iat, "and lasts no longer than that session (3 hours here), not a new 7 days");
    check((await sessionsOf(adminId)).length === adminSessions, "no new session row is made for the admin");
    const me = await whoIs(cookie.value);
    check(me?.id === adminId && me.isPlatformAdmin === true && me.sessionId === own.sid && !me.isImpersonating, "the admin is signed in again on it");
    const supportEnd = await ended(first.claims.sid);
    check(supportEnd.ended && supportEnd.revokedReason === "IMPERSONATION_EXIT", "the support session is ended");
    const endRows = await auditRows("IMPERSONATION_ENDED", first.claims.sid);
    check(endRows.length === 1 && endRows[0].sourceIp === ADDRESS && endRows[0].metadata?.backToOwnSession === true, "the end is in the platform audit log, with the request's address");
    check((await codeTries("PLATFORM_MFA_VERIFIED", first.claims.sid))[0]?.sourceIp === ADDRESS, "and so is the code that was right");

    // The ended support session opens nothing.
    const again = await leave(first, { code: codeOf(adminSeed, 1) });
    check(again.status === 401 && !again.cookies.get("token")?.value, "the ended support session can't be used to leave again");
    check((await sessionsOf(adminId)).length === adminSessions && (await auditRows("IMPERSONATION_ENDED", first.claims.sid)).length === 1, "and nothing more is made or written");

    // A code is taken once: the one that was just right is refused in the next visit.
    const replay = await visit(own);
    await staysVisiting(replay, "a code used before", { code: rightCode });
    check((await codeTries("PLATFORM_MFA_CODE_REPLAYED", replay.claims.sid)).length === 1, "the second use is in the platform audit log as a code used again");
    // A backup code, also once. (With row security enforced a no-workspace account's backup codes can't be
    // read, at sign-in either: a limit from before this check, so that part is left out then.)
    if (process.env.ENFORCE_TENANT_RLS !== "true") {
      const withBackup = await leave(replay, { code: backupCode.toLowerCase() });
      check((await withBackup.json()).user?.id === adminId && (jwt.decode(withBackup.cookies.get("token")!.value) as Record<string, any>).sid === own.sid, "a backup code of the admin brings them back too");
      check((await q(`select used from "MfaBackupCode" where "userId" = $1`, [adminId]))[0].used === true, "and is marked used");
      await staysVisiting(await visit(own), "a backup code used before", { code: backupCode });
    }

    // The way out that needs no code: the visit ends, nobody is signed in, the admin's own session is untouched.
    const wayOut = await visit(own);
    await leavesToSignIn(wayOut, "End visit and sign in again", { endVisit: true, code: codeOf(adminSeed, 1) }, null);
    check((await auditRows("IMPERSONATION_ENDED", wayOut.claims.sid))[0]?.metadata?.ended === "WITHOUT_CODE", "that end is in the platform audit log");
    check(!(await ended(own.sid)).ended && (await whoIs(own.token))?.isPlatformAdmin === true, "the admin's own session is neither ended nor handed out");

    // Right codes are no tries at guessing: the count over all visits holds only the wrong ones (a wrong one, the visited
    // person's, one used before, and the backup code used before), which are all in the last 15 minutes here.
    const tries = { key: `session-check:code:${adminId}`, limit: 5, windowSeconds: 900 };
    if (process.env.REDIS_URL && process.env.ENFORCE_TENANT_RLS !== "true") check((await peekRateLimit(tries)).remaining === 1, "only wrong codes count over all visits");
    await clearRateLimit(tries.key);

    // ---- 3. The admin's own session ended during the visit.
    const revoked = await signIn();
    const visitRevoked = await visit(revoked);
    await q(`update "UserSession" set "revokedAt" = now(), "revokedBy" = $2, "revokedReason" = 'USER_LOGOUT' where id = $1`, [revoked.sid, adminId]);
    await leavesToSignIn(visitRevoked, "own session revoked", { code: codeOf(adminSeed, 1) });
    const revokedRows = await auditRows("IMPERSONATION_ENDED", visitRevoked.claims.sid);
    check(revokedRows.length === 1 && revokedRows[0].sourceIp === ADDRESS && revokedRows[0].metadata?.backToOwnSession === false, "the end of that visit is in the platform audit log too");
    check(!(await whoIs(revoked.token)), "the revoked session stays revoked");

    const expired = await signIn();
    const visitExpired = await visit(expired);
    await q(`update "UserSession" set "expiresAt" = now() - interval '1 minute' where id = $1`, [expired.sid]);
    await leavesToSignIn(visitExpired, "own session past its last day");

    const idle = await signIn();
    const visitIdle = await visit(idle);
    await q(`update "UserSession" set "lastActiveAt" = now() - interval '3 days' where id = $1`, [idle.sid]);
    // Only where the platform's own policy ends idle sessions (the default does, after 60 minutes).
    if ((await getEffectiveSecurityPolicyForAuthUser({ id: adminId, tenantId: null })).enforceSessionTimeout) await leavesToSignIn(visitIdle, "own session idle for too long");
    else await leave(visitIdle, { endVisit: true });

    // ---- 4. A support-session token that names no earlier session (one from before this rule): not even with a right code.
    const old = await signIn();
    const visitOld = await visit(old);
    const { impersonatorSid: _sid, iat: _iat, exp: _exp, ...claims } = visitOld.claims;
    await leavesToSignIn({ token: await signAuthToken(claims as never, { expiresIn: "1h" }), claims }, "no earlier session named", { code: codeOf(adminSeed, 1) });

    // ---- 5. Five wrong codes end the visit. (Counted in Redis, as every sign-in limit is.)
    if (process.env.REDIS_URL) {
      const guessed = await visit(old);
      for (let wrong = 1; wrong <= 4; wrong++) await staysVisiting(guessed, `wrong code ${wrong} of 5`, { code: wrongCode() });
      await leavesToSignIn(guessed, "the fifth wrong code", { code: wrongCode() }, /Too many wrong codes/);
      check((await auditRows("IMPERSONATION_ENDED", guessed.claims.sid))[0]?.metadata?.ended === "TOO_MANY_WRONG_CODES", "that end is in the platform audit log");
      check((await codeTries("PLATFORM_MFA_VERIFICATION_FAILED", guessed.claims.sid)).length === 5, "with its five wrong tries");
      check(!(await ended(old.sid)).ended, "the admin's own session is not handed out and not ended");
    } else console.log("support-session-exit-smoke: REDIS_URL is not set, so the five wrong codes were not tried");

    // ---- 6. No longer a platform admin.
    const demoted = await signIn();
    const visitDemoted = await visit(demoted);
    await q(`update "PlatformAdmin" set "isActive" = false, "updatedAt" = now() where id = $1`, [membership]);
    await leavesToSignIn(visitDemoted, "no longer a platform admin", { code: codeOf(adminSeed, 1) });

    console.log(`support-session-exit-smoke: ${checks} checks passed`);
  } finally {
    await q(`delete from "UserSession" where "userId" = any($1::text[])`, [[adminId, userId]]).catch(() => undefined);
    for (const table of ["MfaBackupCode", "TrustedDevice"]) await q(`delete from "${table}" where "userId" = $1`, [adminId]).catch(() => undefined);
    await q(`delete from "PlatformAdmin" where id = $1`, [membership]).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 4; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    for (const table of ["PasswordHistory", "Notification", "AuditLog"]) await q(`delete from "${table}" where "userId" = $1`, [adminId]).catch(() => undefined);
    await q(`delete from "User" where id = any($1::text[])`, [[adminId, userId]]).catch(() => undefined);
    await q(`delete from "Role" where id = any($1::text[])`, [[adminRole, userRole]]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]).catch((error) => console.error("the temporary workspace was not removed:", error.message));
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
