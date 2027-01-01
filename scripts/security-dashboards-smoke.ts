/**
 * Local-only real-database check of Settings › Security & compliance › Sign-in activity and Export
 * activity (old checklist #38 and #121):
 *   - failed sign-ins, two-factor failures, password changes and sign-ins that worked are listed from what
 *     the CRM already records, newest first, a page at a time, with the right words-ready reason;
 *   - the figures of the range: failed, people with repeated failures, lockouts (saved ones as they are, and
 *     for the time before a workspace's first saved lockout those worked out from the failures and the
 *     workspace's own limit, sign-ins, the chart by day (in the workspace's time zone, empty days included);
 *   - "locked out now" reads the live counter (only checked when Redis is on);
 *   - the sign-in route itself: the wrong password that reaches the limit writes the lockout's own line (Redis on);
 *     a sign-in with an email nobody has is written to the platform audit only, never to a workspace, is answered
 *     like a wrong password, and is found by the Super Admin's reader. (The platform audit can't be deleted from, so
 *     each run leaves its one line there, with an address ending in @smoke.invalid.)
 *   - every export is listed (queued exports, a scheduled report's file, a privacy export, email campaign figures,
 *     and the downloads that got an audit line on 25 Dec 2026: a dashboard PDF, a payout statement, a partner invoice,
 *     an import's report, an app's delivery log) with who approved it and how often its file was downloaded; counts by
 *     person and by kind. A downloaded call recording is NOT listed (owner decision 11), though its audit line stays;
 *   - filters by person, kind, view, reason and date; nothing outside the range;
 *   - another workspace sees nothing of this one, even when it asks for this workspace's people;
 *   - each query can be answered from an index that exists.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/security-dashboards-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { activityRange, lockoutSourceNote } from "../src/lib/security-activity";
import { signAuthToken } from "../src/lib/server/auth";
import { recordDirectDownload } from "../src/lib/server/download-audit";
import * as exportActivity from "../src/lib/server/export-activity";
import { listPlatformAuditRows } from "../src/lib/server/platform-audit-read";
import { checkRateLimit } from "../src/lib/server/rate-limit";
import { createUserSession } from "../src/lib/server/sessions";
import { emailKeyPart } from "../src/lib/server/sign-in-input";
import * as signInActivity from "../src/lib/server/sign-in-activity";
import { POST as signInRoute } from "../src/app/api/auth/login/route";
import { GET as importReportRoute } from "../src/app/api/integrations/csv/jobs/[id]/report/route";

// Each call as a request makes it: inside the person's workspace (what workspace isolation checks).
const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const listSignInActivity = asRequest(signInActivity.listSignInActivity);
const getSignInSummary = asRequest(signInActivity.getSignInSummary);
const listExportActivity = asRequest(exportActivity.listExportActivity);
const getExportSummary = asRequest(exportActivity.getExportSummary);

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// Sessions are signed with the server's secret; a run without one makes its own for this process.
process.env.JWT_SECRET ||= randomBytes(32).toString("hex");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const DAY = 24 * 60;
  const range = activityRange({}, new Date(now + 60_000));
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Security dashboards smoke', now())`, [id]);
    // A time zone far from UTC and from the default, so the chart's days are provably the workspace's own.
    const ZONE = "Pacific/Auckland";
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: ZONE } }]);
    await q(`insert into "SecurityPolicy" (id, "tenantId", "maxLoginAttempts", "lockoutDurationMinutes", "updatedAt") values ($1, $2, 3, 30, now())`, [randomUUID(), tenantId]);
    const person = async (tenant: string, name: string, isAdmin = false) => {
      const roleId = randomUUID(); const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${name}`, isAdmin ? { recordAccess: "ALL", modules: { admin: "full" } } : { recordAccess: "ALL" }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, `${name.toLowerCase()}.${id.slice(0, 8)}@smoke.invalid`, name, roleId]);
      return { id, tenantId: tenant, name, isTenantAdmin: isAdmin, role: { permissions: { recordAccess: "ALL" } } } as any;
    };
    const admin = await person(tenantId, "Admin", true);
    const asha = await person(tenantId, "Asha");
    const ravi = await person(tenantId, "Ravi");
    const stranger = await person(otherTenantId, "Stranger", true);
    const outsider = await person(otherTenantId, "Outsider");

    const audit = async (tenant: string, userId: string, action: string, entityType: string, entityId: string, minutesAgo: number, parts: { after?: unknown; diff?: unknown; metadata?: unknown } = {}) => {
      const id = randomUUID();
      await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", after, diff, metadata, "createdAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, tenant, userId, action, entityType, entityId, parts.after ?? null, parts.diff ?? null, parts.metadata ?? null, ago(minutesAgo)]);
      return id;
    };
    const failed = (user: any, minutesAgo: number, stage = "password_compare", ip = "203.0.113.7") => audit(user.tenantId, user.id, "LOGIN_FAILED", "AUTH", user.id, minutesAgo, { diff: { stage, ip } });
    const session = async (user: any, minutesAgo: number, ip: string, impersonation = false) => {
      const id = randomUUID();
      await q(`insert into "UserSession" (id, "tenantId", "userId", "userAgent", "ipAddress", "isImpersonation", "createdAt", "lastActiveAt", "expiresAt") values ($1, $2, $3, $4, $5, $6, $7, $7, now() + interval '1 day')`,
        [id, user.tenantId, user.id, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", ip, impersonation, ago(minutesAgo)]);
      return id;
    };

    // ---- sign-ins: Asha is tried 4 times in a row two days ago (3 lock her out), then twice more yesterday.
    for (const minutes of [2 * DAY + 4, 2 * DAY + 3, 2 * DAY + 2, 2 * DAY + 1]) await failed(asha, minutes);
    for (const minutes of [DAY + 50, DAY + 5]) await failed(asha, minutes, "password_compare", "198.51.100.20");
    await failed(ravi, 600, "network_not_allowed", "198.51.100.99");
    await audit(tenantId, ravi.id, "MFA_VERIFICATION_FAILED", "USER", ravi.id, 590);
    await audit(tenantId, ravi.id, "NETWORK_NOT_ALLOWED", "AUTH", ravi.id, 580, { diff: { ip: "198.51.100.99", reason: "NOT_IN_ALLOWED", stage: "request" } });
    await failed(asha, 45 * DAY); // before the last 30 days
    await audit(tenantId, asha.id, "PASSWORD_RESET_REQUESTED", "USER", asha.id, 2 * DAY);
    await audit(tenantId, admin.id, "PASSWORD_RESET_TOKEN_ISSUED", "USER", ravi.id, 500, { diff: { issuedBy: admin.id } });
    // Something else about a user that is not sign-in activity.
    await audit(tenantId, admin.id, "UPDATE", "USER", ravi.id, 400, { after: { name: "Ravi" } });
    await audit(tenantId, asha.id, "SUSPICIOUS_LOGIN_NEW_IP", "USER", asha.id, 300, { diff: { ip: "192.0.2.44" } });
    const newAddressSession = await session(asha, 300, "192.0.2.44");
    const usualSession = await session(asha, 3 * DAY, "203.0.113.7");
    const raviSession = await session(ravi, 200, "203.0.113.8");
    await session(asha, 100, "203.0.113.250", true); // support signed in as Asha: not her sign-in
    await session(asha, 40 * DAY, "203.0.113.7"); // before the range
    // The other workspace has its own.
    await failed(outsider, 30); await failed(outsider, 29); await session(outsider, 20, "203.0.113.200");

    const everything = await listSignInActivity(admin, range, { view: "all" }, { pageSize: 100 });
    equal([everything.total, everything.data.length, everything.totalIsCapped], [14, 14, false], "everything in the range: 9 failures, 2 password changes and 3 sign-ins; not the old ones, support's session or other audit entries");
    equal(everything.data.map((entry) => entry.at), [...everything.data.map((entry) => entry.at)].sort((a, b) => new Date(b).getTime() - new Date(a).getTime()), "newest first");
    check(everything.data.every((entry) => entry.account && [asha.id, ravi.id].includes(entry.account.id) && entry.account.email.endsWith("@smoke.invalid")), "every entry is about one of this workspace's own accounts");

    const failures = await listSignInActivity(admin, range, { view: "failed" }, { pageSize: 100 });
    equal([failures.total, failures.data.every((entry) => entry.kind === "failed")], [9, true], "the failed view holds the nine failures");
    const tally = (list: Array<{ reason: string }>) => Object.fromEntries([...new Set(list.map((entry) => entry.reason))].sort().map((reason) => [reason, list.filter((entry) => entry.reason === reason).length]));
    equal(tally(failures.data), { network: 1, session_network: 1, wrong_code: 1, wrong_password: 6 }, "each with why it failed");
    equal(failures.data.find((entry) => entry.reason === "session_network")?.ip, "198.51.100.99", "the address of a refused session is read from where that line keeps it");
    equal((await listSignInActivity(admin, range, { view: "failed", reason: "wrong_password", userId: asha.id })).total, 6, "a reason and a person narrow it");
    equal((await listSignInActivity(admin, range, { view: "failed", reason: "wrong_password", userId: ravi.id })).total, 0, "Ravi never had a wrong password");
    equal((await listSignInActivity(admin, range, { view: "failed", reason: "reset_asked" })).total, 0, "a reason from another view finds nothing");

    const signedIn = await listSignInActivity(admin, range, { view: "signed_in" }, { pageSize: 100 });
    equal(signedIn.data.map((entry) => [entry.id, entry.newAddress, entry.ip]), [[`s:${raviSession}`, false, "203.0.113.8"], [`s:${newAddressSession}`, true, "192.0.2.44"], [`s:${usualSession}`, false, "203.0.113.7"]],
      "sign-ins that worked, the one from a new address marked, with the address and the browser");
    check(signedIn.data.every((entry) => entry.userAgent?.includes("Chrome") && entry.kind === "signed_in" && entry.reason === "signed_in"), "and what they signed in with");

    const changes = await listSignInActivity(admin, range, { view: "changes" }, { pageSize: 100 });
    equal(changes.data.map((entry) => [entry.reason, entry.account?.name, entry.by?.name ?? null]), [["reset_link_made", "Ravi", "Admin"], ["reset_asked", "Asha", null]], "password changes say whose account and, when it was someone else, who did it");

    // ---- pages of the combined list don't overlap and don't skip
    const paged: string[] = [];
    for (let page = 1; page <= 5; page++) paged.push(...(await listSignInActivity(admin, range, { view: "all" }, { page, pageSize: 3 })).data.map((entry) => entry.id));
    equal(paged, everything.data.map((entry) => entry.id), "five pages of three are the same fourteen entries, in order");

    // ---- the figures
    const summary = await getSignInSummary(admin, range);
    equal({ ...summary.totals, lockedNow: 0 }, { failed: 9, repeated: 2, signedIn: 3, lockouts: 1, lockoutsCapped: false, lockedNow: 0 }, "nine failures, two people with three or more, one lockout (three wrong passwords inside half an hour), three sign-ins");
    equal(summary.lockout, { maxAttempts: 3, minutes: 30, repeatedFrom: 3, savedSince: null, savedForWholeRange: false }, "with the workspace's own limit; no lockout has been saved yet, so the figure is worked out");
    equal(summary.top.map((entry) => [entry.name, entry.failed, entry.addresses, entry.lockouts]), [["Asha", 6, 2, 1], ["Ravi", 3, 1, 0]], "the accounts tried most, with how many addresses and lockouts");
    equal([summary.days.length >= 30 && summary.days.length <= 32, summary.days.reduce((sum, day) => sum + day.failed, 0), summary.days.reduce((sum, day) => sum + day.signedIn, 0)], [true, 9, 3], "the chart has every day of the range and adds up to the same figures");
    const zoneDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
    const perDay = (times: string[]) => Object.fromEntries([...new Set(times.map(zoneDay))].sort().map((day) => [day, times.filter((time) => zoneDay(time) === day).length]));
    equal([Object.fromEntries(summary.days.filter((day) => day.failed).map((day) => [day.day, day.failed])), Object.fromEntries(summary.days.filter((day) => day.signedIn).map((day) => [day.day, day.signedIn]))],
      [perDay(failures.data.map((entry) => entry.at)), perDay(signedIn.data.map((entry) => entry.at))], "a day is the workspace's own day, not a UTC day");

    if (process.env.REDIS_URL) {
      const limit = { key: `login-lockout:user:${ravi.id}`, limit: 3, windowSeconds: 30 * 60 };
      await failed(ravi, 1);
      for (let attempt = 0; attempt < 3; attempt++) await checkRateLimit(limit);
      const live = await getSignInSummary(admin, range);
      equal(live.lockedNow.map((entry) => [entry.name, entry.minutesLeft >= 29 && entry.minutesLeft <= 30]), [["Ravi", true]], "an account whose live counter is at the limit is locked out now, with the time left");
      equal((await getSignInSummary(stranger, range)).lockedNow, [], "which another workspace is not told");
      await q(`delete from "AuditLog" where "tenantId" = $1 and "userId" = $2 and "createdAt" > now() - interval '5 minutes'`, [tenantId, ravi.id]);
    } else equal(summary.lockedNow, [], "without the live counter nobody is reported as locked out now");

    // ---- a lockout is its own audit line (owner decision 10, 25 Dec 2026) --------------------------------------------
    const locked = (user: any, minutesAgo: number) => audit(user.tenantId, user.id, "ACCOUNT_LOCKED", "AUTH", user.id, minutesAgo, { diff: { maxAttempts: 3, minutes: 30, ip: "203.0.113.7" } });
    // Ravi: three wrong passwords and the line that followed the third. This is the workspace's first saved lockout.
    for (const minutes of [575, 574, 573]) await failed(ravi, minutes);
    const raviLock = await locked(ravi, 572.99);
    let saved = await getSignInSummary(admin, range);
    const byName = (top: typeof saved.top) => top.map((entry) => [entry.name, entry.failed, entry.lockouts]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    equal([saved.totals.failed, saved.totals.lockouts, byName(saved.top)], [12, 2, [["Asha", 6, 1], ["Ravi", 6, 1]]],
      "a saved lockout is counted once (not again from the three failures before it), beside Asha's older one, which is still worked out; it is not one more failed sign-in");
    equal([!!saved.lockout.savedSince, saved.lockout.savedForWholeRange, Math.abs(new Date(saved.lockout.savedSince!).getTime() - (now - 572.99 * 60_000)) < 1000], [true, false, true], "the page is told since when lockouts are saved, and that the range starts before that");
    check(/exact from .*Before that it is worked out/.test(lockoutSourceNote("that day", saved.lockout.savedForWholeRange)), "so it says from when the figure is exact");
    // Asha is locked out again, after lockouts are saved; and later has three more wrong passwords with no lockout
    // line (the limit was higher that day, say). Only the saved one counts from here on.
    for (const minutes of [100, 99, 98]) await failed(asha, minutes);
    const ashaLock = await locked(asha, 97.99);
    for (const minutes of [60, 59, 58]) await failed(asha, minutes);
    saved = await getSignInSummary(admin, range);
    equal([saved.totals.failed, saved.totals.lockouts, byName(saved.top)], [18, 3, [["Asha", 12, 2], ["Ravi", 6, 1]]],
      "from the first saved lockout on, only saved lockouts count: three wrong passwords without a lockout line are not one");
    const recent = await getSignInSummary(admin, activityRange({ from: ago(300), before: new Date(now + 60_000).toISOString() }));
    equal([recent.totals.lockouts, recent.lockout.savedForWholeRange, lockoutSourceNote("x", recent.lockout.savedForWholeRange)], [1, true, "Each lockout is recorded when it happens, so the figure is exact."], "a range after the first saved lockout is exact, and says so");
    const failedNow = await listSignInActivity(admin, range, { view: "failed" }, { pageSize: 100 });
    equal([failedNow.total, tally(failedNow.data)], [20, { locked: 2, network: 1, session_network: 1, wrong_code: 1, wrong_password: 15 }], "the Failed view lists the lockouts among the failures");
    equal(failedNow.data.filter((entry) => entry.reason === "locked").map((entry) => [entry.id, entry.kind, entry.account?.name, entry.ip]), [[`a:${ashaLock}`, "failed", "Asha", "203.0.113.7"], [`a:${raviLock}`, "failed", "Ravi", "203.0.113.7"]], "each with whose account and from where");
    equal((await listSignInActivity(admin, range, { view: "failed", reason: "locked", userId: ravi.id })).data.map((entry) => entry.id), [`a:${raviLock}`], "and can be asked for alone");
    equal([(await getSignInSummary(stranger, range)).totals.lockouts, (await getSignInSummary(stranger, range)).lockout.savedSince], [0, null], "another workspace's figure and its 'saved since' are its own");

    // ---- the sign-in route itself -------------------------------------------------------------------------------------
    const address = `203.0.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
    const attempt = (email: string, password: string) => runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async () => {
      const response = await signInRoute(new Request("http://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": address }, body: JSON.stringify({ email, password }) }));
      return { status: response.status, body: await response.json().catch(() => null) };
    });
    const lata = await person(tenantId, "Lata");
    const lataEmail = (await q(`select email from "User" where id = $1`, [lata.id])).rows[0].email as string;
    const linesOf = async (userId: string) => (await q(`select action, diff from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and "entityType" = 'AUTH' order by "createdAt", action desc`, [tenantId, userId])).rows;
    const wrong = [await attempt(lataEmail, "not-her-password"), await attempt(lataEmail, "not-her-password"), await attempt(lataEmail, "not-her-password")];
    equal(wrong.map((answer) => answer.status), [401, 401, 401], "three wrong passwords are each refused");
    const fourth = await attempt(lataEmail, "not-her-password");
    if (process.env.REDIS_URL) {
      const written = await linesOf(lata.id);
      equal(written.map((line: any) => line.action), ["LOGIN_FAILED", "LOGIN_FAILED", "LOGIN_FAILED", "ACCOUNT_LOCKED"], "the third (the workspace's limit) is followed by the lockout's own line, once");
      equal([written[3].diff.maxAttempts, written[3].diff.minutes, written[3].diff.ip], [3, 30, address], "with the limit that applied and the address");
      equal([fourth.status, (await linesOf(lata.id)).length], [429, 4], "while locked the account is refused before the password, and nothing more is recorded");
      const live = await getSignInSummary(admin, range);
      equal([live.totals.lockouts, live.lockedNow.map((entry) => entry.name)], [4, ["Lata"]], "the page counts it and shows the account as locked out now");
    } else {
      equal([(await linesOf(lata.id)).map((line: any) => line.action), fourth.status], [["LOGIN_FAILED", "LOGIN_FAILED", "LOGIN_FAILED", "LOGIN_FAILED"], 401], "without the shared counter nobody is ever locked: the fourth is one more failure, and no lockout line is written");
    }

    // A sign-in with an email nobody has: the platform audit only.
    const nobody = `nobody.${randomUUID().slice(0, 8)}@smoke.invalid`;
    const auditLines = async () => (await q(`select "tenantId", count(*)::int as n from "AuditLog" group by 1 order by 1`)).rows;
    const [linesBefore, listBefore] = [await auditLines(), (await listSignInActivity(admin, range, { view: "all" })).total];
    const unknown = await attempt(nobody, "whatever-it-is");
    const mira = await person(tenantId, "Mira");
    const known = await attempt((await q(`select email from "User" where id = $1`, [mira.id])).rows[0].email, "not-her-password");
    equal([unknown.status, unknown.body?.message], [known.status, known.body?.message], "it is answered like a wrong password for an email somebody has");
    const platformLine = (await q(`select "actorType", action, outcome, "targetType", "targetId", "targetTenantId", metadata, "sourceIp", channel from "PlatformAuditLog" where action = 'PLATFORM_SIGN_IN_UNKNOWN_EMAIL' and metadata->>'email' = $1`, [nobody])).rows;
    equal(platformLine, [{ actorType: "ANONYMOUS", action: "PLATFORM_SIGN_IN_UNKNOWN_EMAIL", outcome: "DENIED", targetType: "SIGN_IN", targetId: null, targetTenantId: null, metadata: { stage: "user_lookup", email: nobody }, sourceIp: address, channel: "HTTP" }],
      "one line in the platform audit: who (nobody signed in), the email typed, the address, and no workspace");
    const withoutMiras = (await auditLines()).map((row: any) => [row.tenantId, row.n - (row.tenantId === tenantId ? 1 : 0)]);
    equal(withoutMiras, linesBefore.map((row: any) => [row.tenantId, row.n]), "no workspace's audit log got a line for it (this workspace got only Mira's wrong password)");
    equal((await q(`select count(*)::int as n from "AuditLog" where diff::text like $1 or metadata::text like $1 or after::text like $1`, [`%${nobody}%`])).rows[0].n, 0, "and the address typed is in no workspace's audit log");
    const afterUnknown = await listSignInActivity(admin, range, { view: "all" }, { pageSize: 100 });
    equal([afterUnknown.total - listBefore, JSON.stringify(afterUnknown).includes(nobody), JSON.stringify(await getSignInSummary(stranger, range)).includes(nobody)], [1, false, false], "Sign-in activity shows it to no workspace");
    const superAdminPage = await listPlatformAuditRows({ action: "PLATFORM_SIGN_IN_UNKNOWN_EMAIL", limit: 100 });
    check(superAdminPage.data.some((row) => (row.metadata as any)?.email === nobody && row.sourceIp === address && row.targetTenantId === null), "the Super Admin's audit log finds it under its own name, with the address");
    // Five wrong tries, then the route's own 15 minutes over: an account and an address without one answer alike.
    if (process.env.REDIS_URL) {
      const { default: Redis } = await import("ioredis");
      const redis = new Redis(process.env.REDIS_URL);
      try {
        const omar = await person(otherTenantId, "Omar");
        const real = (await q(`select email from "User" where id = $1`, [omar.id])).rows[0].email as string;
        const none = `nobody.${randomUUID().slice(0, 8)}@smoke.invalid`;
        const sixth: Array<{ status: number; body: any }> = [];
        for (const email of [real, none]) {
          for (let i = 0; i < 5; i++) assert.equal((await attempt(email, "wrong")).status, 401);
          await redis.del(`ratelimit:login:email:${emailKeyPart(email)}`, `ratelimit:login:ip:${address}`);
          sixth.push(await attempt(email, "wrong"));
        }
        equal([sixth[0].status, sixth[0].body?.message, sixth[1].status, sixth[1].body?.message], [429, "Too many failed login attempts. Try again in 30 minute(s).", 429, "Too many failed login attempts. Try again in 30 minute(s)."],
          "after five wrong tries the sixth says the same for an account and for an email nobody has");
        await q(`delete from "AuditLog" where "tenantId" = $1 and "entityId" = $2`, [otherTenantId, omar.id]);
      } finally { redis.disconnect(); }
    }
    // Tidy this section's lines out of the way of the figures below.
    await q(`delete from "AuditLog" where "tenantId" = $1 and "entityId" = any($2::text[]) and "createdAt" > now() - interval '5 minutes'`, [tenantId, [lata.id, mira.id]]);
    // ---- exports
    const exportRow = async (user: any, moduleName: string, status: string, minutesAgo: number, values: { filters?: unknown; metadata?: unknown; recordCount?: number; exportType?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", "exportType", status, filters, metadata, "recordCount", "queuedAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
        [id, user.tenantId, user.id, moduleName, values.exportType ?? "CSV", status, JSON.stringify(values.filters ?? {}), JSON.stringify(values.metadata ?? {}), values.recordCount ?? 0, ago(minutesAgo)]);
      await audit(user.tenantId, user.id, "CREATE", "EXPORT_REQUEST", id, minutesAgo, { after: { moduleName, status } });
      return id;
    };
    const leadsFile = await exportRow(asha, "LEADS", "COMPLETED", 900, { recordCount: 120, filters: { logic: "AND", conditions: [{ field: "status", operator: "equals", value: "Converted" }, { field: "ownerId", operator: "equals", value: asha.id }], selectedIds: [randomUUID(), randomUUID()] } });
    await audit(tenantId, asha.id, "DOWNLOAD", "EXPORT_REQUEST", leadsFile, 890, { after: { filename: "leads.csv" } });
    await audit(tenantId, asha.id, "DOWNLOAD", "EXPORT_REQUEST", leadsFile, 880, { after: { filename: "leads.csv", viaSignedUrl: true } });
    const waiting = await exportRow(ravi, "LEADS", "PENDING_APPROVAL", 800, { metadata: { sensitiveColumns: ["phone"] } });
    const scheduled = await exportRow(asha, "REPORTS", "COMPLETED", 700, { recordCount: 30, exportType: "XLSX", filters: { reportKind: "INBUILT", reportKey: "data_quality", reportFilters: { from: "2026-12-01", to: "2026-12-24" } }, metadata: { sensitiveColumns: ["phone"] } });
    await audit(tenantId, admin.id, "UPDATE", "EXPORT_REQUEST", scheduled, 690, { diff: { status: { before: "PENDING_APPROVAL", after: "QUEUED" } } });
    const deliveryId = randomUUID();
    await q(`insert into "ReportEmailDelivery" (id, "tenantId", "reportKey", recipients, subject, body, format, status, "exportRequestId", "createdAt") values ($1, $2, 'data_quality', $3, 'Data quality', '{}', 'XLSX', 'SENT', $4, $5)`, [deliveryId, tenantId, ["someone@smoke.invalid"], scheduled, ago(689)]);
    await audit(tenantId, asha.id, "DOWNLOAD", "REPORT_EMAIL_DELIVERY", deliveryId, 600, { after: { filename: "data-quality.xlsx" } });
    const refused = await exportRow(ravi, "REPORTS", "REJECTED", 650, { filters: { reportKind: "TABLE", table: "CASES", params: { status: "OPEN" } }, metadata: { sensitiveColumns: ["email"] } });
    await audit(tenantId, admin.id, "UPDATE", "EXPORT_REQUEST", refused, 640, { diff: { status: { before: "PENDING_APPROVAL", after: "REJECTED" } } });
    await exportRow(asha, "LEADS", "COMPLETED", 50 * DAY, { recordCount: 999 }); // before the range
    const privacyId = randomUUID();
    await q(`insert into "PrivacyRequest" (id, "tenantId", "requestType", "entityType", "entityId", status, "requestedBy", "resultSummary", "createdAt", "completedAt") values ($1, $2, 'EXPORT', 'LEAD', $3, 'COMPLETED', $4, $5, $6, $6)`, [privacyId, tenantId, randomUUID(), admin.id, { activities: 4 }, ago(550)]);
    await q(`insert into "PrivacyRequest" (id, "tenantId", "requestType", "entityType", "entityId", status, "requestedBy", "createdAt") values ($1, $2, 'DELETE', 'LEAD', $3, 'COMPLETED', $4, $5)`, [randomUUID(), tenantId, randomUUID(), admin.id, ago(540)]);
    await audit(tenantId, admin.id, "EXPORT", "PRIVACY_REQUEST", privacyId, 550, { after: { activities: 4 }, metadata: { impersonatedBy: randomUUID() } });
    await audit(tenantId, admin.id, "DOWNLOAD", "PRIVACY_REQUEST", privacyId, 545, { after: { filename: "person.json" } });
    const analyticsId = await audit(tenantId, asha.id, "EXPORT", "COMMUNICATION_ANALYTICS", "campaign_summary", 500, { metadata: { rows: 40, from: "2026-12-01", to: "2026-12-24" } });
    const recordingId = await audit(tenantId, ravi.id, "DOWNLOAD", "TELEPHONY_RECORDING", randomUUID(), 450, { after: { action: "DOWNLOAD" } });
    await audit(tenantId, ravi.id, "PLAY", "TELEPHONY_RECORDING", randomUUID(), 440, { after: { action: "PLAY" } }); // listening is not taking out
    // The downloads that left no trace before (owner decision 10): written by the writer the routes call, then
    // given a time of their own so the order below is certain.
    const direct = async (user: any, kind: Parameters<typeof recordDirectDownload>[1], minutesAgo: number, facts: { rows?: number; viaSignedUrl?: boolean } = {}) => {
      const entityId = randomUUID();
      await runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => recordDirectDownload(user, kind, entityId, facts));
      const id = (await q(`select id from "AuditLog" where "tenantId" = $1 and "entityId" = $2`, [user.tenantId, entityId])).rows[0]?.id as string;
      assert.ok(id, `${kind}: the line was written`);
      await q(`update "AuditLog" set "createdAt" = $2 where id = $1`, [id, ago(minutesAgo)]);
      return id;
    };
    const dashboardPdf = await direct(asha, "DASHBOARD_PDF", 430);
    const statement = await direct(ravi, "PAYOUT_STATEMENT", 425, { rows: 12 });
    const invoice = await direct(ravi, "PARTNER_INVOICE", 420);
    const invoiceByLink = await direct(ravi, "PARTNER_INVOICE", 415, { viaSignedUrl: true });
    const deliveries = await direct(admin, "APP_DELIVERIES", 405);
    // One of them through its real route: the report of an import, downloaded by a signed-in admin.
    const importJob = randomUUID();
    await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, stats, errors, "updatedAt") values ($1, $2, $3, 'LEAD', 'leads.csv', '{}', 'COMPLETED', '{}', '[]', now())`, [importJob, tenantId, admin.id]);
    const adminSession = await createUserSession({ userId: admin.id, tenantId, userAgent: "security-dashboards-smoke", ipAddress: "127.0.0.1" });
    const adminToken = await signAuthToken({ sub: admin.id, tenantId, sid: adminSession.id } as any, { expiresIn: "1h" });
    const reportOf = (jobId: string, token: string) => runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, () =>
      importReportRoute(new Request(`http://localhost/api/integrations/csv/jobs/${jobId}/report`, { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "127.0.0.1" } }), { params: Promise.resolve({ id: jobId }) }));
    equal([(await reportOf(importJob, adminToken)).status, (await reportOf(randomUUID(), adminToken)).status, (await reportOf(importJob, "not-a-session")).status], [200, 404, 401], "an admin downloads an import's report; an import that isn't there is 404 and nobody signed in is 401");
    const importLines = (await q(`select id, "userId", metadata from "AuditLog" where "tenantId" = $1 and "entityType" = 'IMPORT_JOB' and action = 'DOWNLOAD'`, [tenantId])).rows;
    equal(importLines.map((line: any) => [line.userId, line.metadata?.download]), [[admin.id, "IMPORT_REPORT"]], "the download wrote its audit line, once; the two refused requests wrote none");
    const importReport = importLines[0].id as string;
    await q(`update "AuditLog" set "createdAt" = $2 where id = $1`, [importReport, ago(410)]);
    await q(`delete from "UserSession" where id = $1`, [adminSession.id]);
    // Other things that happen to the same kinds of record are not downloads.
    await audit(tenantId, admin.id, "UPDATE", "PAYOUT", randomUUID(), 400, { diff: { status: { before: "APPROVED", after: "PAID" } } });
    await audit(tenantId, admin.id, "CREATE", "PARTNER_INVOICE", randomUUID(), 399);
    await audit(tenantId, admin.id, "CREATE", "IMPORT_JOB", randomUUID(), 398);
    // The other workspace's export.
    const foreign = await exportRow(outsider, "LEADS", "COMPLETED", 300, { recordCount: 5000 });
    await audit(otherTenantId, outsider.id, "DOWNLOAD", "EXPORT_REQUEST", foreign, 290, { after: { filename: "theirs.csv" } });

    const exports = await listExportActivity(admin, range, {}, { pageSize: 100 });
    equal([exports.total, exports.data.map((entry) => entry.id)], [12, [`direct:${deliveries}`, `direct:${importReport}`, `direct:${invoiceByLink}`, `direct:${invoice}`, `direct:${statement}`, `direct:${dashboardPdf}`, `direct:${analyticsId}`, `privacy:${privacyId}`, `export:${refused}`, `export:${scheduled}`, `export:${waiting}`, `export:${leadsFile}`]], "twelve in the range, newest first: the three sources together, not the erasure, the old one, a played recording, or a downloaded one (owner decision 11)");
    equal([(await q(`select action from "AuditLog" where id = $1`, [recordingId])).rows[0]?.action, JSON.stringify(exports).toLowerCase().includes("recording")], ["DOWNLOAD", false], "the recording's download is still in the audit log; only this page leaves it out");
    const byId = (id: string) => exports.data.find((entry) => entry.id.endsWith(id))!;
    equal([byId(leadsFile).user.name, byId(leadsFile).what, byId(leadsFile).rows, byId(leadsFile).downloads, byId(leadsFile).linkDownloads, byId(leadsFile).approval.needed, byId(leadsFile).filters.map((part) => part.text)],
      ["Asha", "Leads", 120, 2, 1, false, ["2 chosen records", "Status is Converted", "Owner is a chosen value"]], "a list export: who, what, how many rows, its filters in words without any id, two downloads of which one through a link");
    equal([byId(waiting).status, byId(waiting).rows, byId(waiting).approval], ["PENDING_APPROVAL", null, { needed: true, fields: ["Phone"], bySchedule: false, decision: null, by: null, at: null }], "an export waiting for an admin, with the field that makes it wait");
    equal([byId(scheduled).scheduled, byId(scheduled).format, byId(scheduled).approval.decision, byId(scheduled).approval.by, byId(scheduled).downloads, byId(scheduled).filters.map((part) => part.text)], [true, "XLSX", "approved", "Admin", 1, ["Report: Data quality", "From", "To"]],
      "a scheduled report's file: approved by the admin, and downloaded from the report email's page");
    equal([byId(refused).what, byId(refused).module, byId(refused).approval.decision, byId(refused).approval.by, byId(refused).scheduled], ["Cases", "TABLE:CASES", "rejected", "Admin", false], "a list exported as a table, rejected by the admin");
    equal([byId(privacyId).what, byId(privacyId).user.name, byId(privacyId).rows, byId(privacyId).downloads, byId(privacyId).support, byId(privacyId).filters], ["One person's data (privacy request)", "Admin", null, 1, true, [{ text: "Everything held about one person" }]], "a privacy export, asked for by support staff signed in as the admin, with nothing about whose data it was");
    equal([byId(analyticsId).what, byId(analyticsId).status, byId(analyticsId).rows, byId(analyticsId).downloads, byId(analyticsId).user.name], ["Email campaign figures", "DOWNLOADED", 40, 1, "Asha"], "email campaign figures downloaded at once");
    equal([dashboardPdf, statement, invoice, invoiceByLink, importReport, deliveries].map((id) => [byId(id).what, byId(id).format, byId(id).status, byId(id).rows, byId(id).user.name, byId(id).downloads, byId(id).linkDownloads, byId(id).filters]), [
      ["Dashboards (PDF)", "PDF", "DOWNLOADED", null, "Asha", 1, 0, [{ text: "One dashboard tab" }]],
      ["Payout statements", "CSV", "DOWNLOADED", 12, "Ravi", 1, 0, [{ text: "One payout's statement" }]],
      ["Partner invoices", "PDF", "DOWNLOADED", null, "Ravi", 1, 0, [{ text: "One partner invoice" }]],
      ["Partner invoices", "PDF", "DOWNLOADED", null, "Ravi", 1, 1, [{ text: "One partner invoice" }]],
      ["Import reports", "CSV", "DOWNLOADED", null, "Admin", 1, 0, [{ text: "One import's report, row by row" }]],
      ["App delivery logs", "CSV", "DOWNLOADED", null, "Admin", 1, 0, [{ text: "One app's delivery log" }]],
    ], "the five downloads that had no audit line: what, the file's kind, who, the rows where they are known, an invoice fetched by link marked as such, and never whose statement or invoice");
    check(!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(JSON.stringify(exports.data.map((entry) => entry.filters))), "no filter shows a record or person id");

    equal((await listExportActivity(admin, range, { userId: ravi.id })).data.map((entry) => entry.id), [`direct:${invoiceByLink}`, `direct:${invoice}`, `direct:${statement}`, `export:${refused}`, `export:${waiting}`], "by person");
    equal((await listExportActivity(admin, range, { module: "LEADS" })).data.map((entry) => entry.id), [`export:${waiting}`, `export:${leadsFile}`], "by kind");
    equal([(await listExportActivity(admin, range, { module: "REPORTS" })).total, (await listExportActivity(admin, range, { module: "TABLE:CASES" })).total, (await listExportActivity(admin, range, { module: "PRIVACY" })).total, (await listExportActivity(admin, range, { module: "EMAIL_ANALYTICS", userId: asha.id })).total, (await listExportActivity(admin, range, { module: "PRIVACY", userId: asha.id })).total, (await listExportActivity(admin, range, { module: "CALL_RECORDINGS" })).total],
      [1, 1, 1, 1, 0, 0], "reports without the lists that travel as one, those lists by their own name, and the two other sources; asking for call recordings finds nothing");
    equal([(await listExportActivity(admin, range, { module: "PARTNER_INVOICE" })).data.map((entry) => entry.id), (await listExportActivity(admin, range, { module: "PAYOUT_STATEMENT", userId: asha.id })).total, (await listExportActivity(admin, range, { module: "IMPORT_REPORT" })).total], [[`direct:${invoiceByLink}`, `direct:${invoice}`], 0, 1], "each new kind can be asked for alone, and with a person");
    const exportPages: string[] = [];
    for (let page = 1; page <= 6; page++) exportPages.push(...(await listExportActivity(admin, range, {}, { page, pageSize: 2 })).data.map((entry) => entry.id));
    equal(exportPages, exports.data.map((entry) => entry.id), "six pages of two are the same twelve entries, in order");
    equal((await listExportActivity(admin, activityRange({ from: ago(60 * DAY), before: ago(40 * DAY) }), {})).data.map((entry) => entry.rows), [999], "other dates show the older export");

    const exportSummary = await getExportSummary(admin, range);
    equal(exportSummary.totals, { exports: 12, rows: 202, people: 3, needingApproval: 3, waiting: 1, downloads: 4, linkDownloads: 1 }, "the range: twelve exports and downloads, 202 rows in the files that were made, three that needed approval (one still waiting), four fetches of a prepared file");
    equal(exportSummary.byPerson.map((entry) => [entry.name, entry.exports, entry.rows, entry.needingApproval]), [["Ravi", 5, 12, 2], ["Asha", 4, 190, 1], ["Admin", 3, 0, 0]], "by person");
    equal(Object.fromEntries(exportSummary.byModule.map((entry) => [entry.what, [entry.exports, entry.rows]])), { Leads: [2, 120], Reports: [1, 30], Cases: [1, 0], "One person's data (privacy request)": [1, 0], "Email campaign figures": [1, 40], "Dashboards (PDF)": [1, 0], "Payout statements": [1, 12], "Partner invoices": [2, 0], "Import reports": [1, 0], "App delivery logs": [1, 0] }, "and by what was exported: no call recordings");

    // ---- another workspace
    const theirs = await listSignInActivity(stranger, range, { view: "all" }, { pageSize: 100 });
    equal([theirs.total, theirs.data.every((entry) => entry.account?.id === outsider.id)], [3, true], "the other workspace sees its own three entries only");
    equal([(await listSignInActivity(stranger, range, { view: "all", userId: asha.id })).total, (await listExportActivity(stranger, range, { userId: asha.id })).total], [0, 0], "asking for this workspace's person finds nothing");
    const theirSummary = await getSignInSummary(stranger, range);
    equal([theirSummary.totals.failed, theirSummary.totals.signedIn, theirSummary.top.map((entry) => entry.name), theirSummary.lockout.maxAttempts !== 3 || theirSummary.totals.lockouts === 0], [2, 1, ["Outsider"], true], "its figures are its own, with its own limit");
    const theirExports = await listExportActivity(stranger, range, {});
    equal([theirExports.data.map((entry) => [entry.id, entry.user.name, entry.rows, entry.downloads]), (await getExportSummary(stranger, range)).totals.exports], [[[`export:${foreign}`, "Outsider", 5000, 1]], 1], "and so are its exports");
    const answers = JSON.stringify([theirs, theirSummary, theirExports, await getExportSummary(stranger, range)]);
    check(![tenantId, admin.id, asha.id, ravi.id, leadsFile, privacyId, "Asha", "Ravi"].some((value) => answers.includes(value)), "nothing of this workspace is in any of its answers");
    const ours = JSON.stringify([everything, summary, exports, exportSummary]);
    check(![otherTenantId, outsider.id, stranger.id, foreign, "Outsider"].some((value) => ours.includes(value)), "and nothing of theirs in ours");
    await assert.rejects(() => listSignInActivity({ id: admin.id, tenantId: null }, range, { view: "all" }), /TENANT_REQUIRED/); checks++;
    await assert.rejects(() => listExportActivity({ id: admin.id, tenantId: null }, range, {}), /TENANT_REQUIRED/); checks++;

    // ---- each query has an index to use: with table scans switched off, none of them reads a whole table
    const plans: Array<[string, signInActivity.SqlQuery | null]> = [
      ["sign-in list, failed", signInActivity.signInListSql(tenantId, range, { view: "failed" }, { pageSize: 25, offset: 0 })],
      ["sign-in list, one account", signInActivity.signInListSql(tenantId, range, { view: "all", userId: asha.id }, { pageSize: 25, offset: 0 })],
      ["sign-in count", signInActivity.signInCountSql(tenantId, range, { view: "all" })],
      ["sign-ins by day", signInActivity.signInDaysSql(tenantId, range, ZONE)],
      ["most failed accounts", signInActivity.signInTopSql(tenantId, range)],
      ["lockout failures", signInActivity.lockoutFailuresSql(tenantId, range)],
      ["saved lockouts", signInActivity.savedLockoutsSql(tenantId, range)],
      ["lockouts saved since", signInActivity.lockoutsSavedSinceSql(tenantId, range)],
      ["locked now", signInActivity.lockedNowCandidatesSql(tenantId, 30)],
      ["export list", exportActivity.exportListSql(tenantId, range, {}, { pageSize: 25, offset: 0 })],
      ["export list, one person and kind", exportActivity.exportListSql(tenantId, range, { userId: asha.id, module: "LEADS" }, { pageSize: 25, offset: 0 })],
      ["export list, a download at once", exportActivity.exportListSql(tenantId, range, { module: "PAYOUT_STATEMENT" }, { pageSize: 25, offset: 0 })],
      ["export figures", exportActivity.exportSummarySql(tenantId, range)],
      ["export downloads", exportActivity.exportDownloadsSql(tenantId, range)],
    ];
    // Optional, for a look at a large workspace (not part of the check): SECURITY_DASHBOARDS_VOLUME=400000 adds that
    // many audit entries (one in fifty a failed sign-in, one in seven a played recording), sessions and exports, and
    // prints how long each query takes.
    const volume = Number(process.env.SECURITY_DASHBOARDS_VOLUME) || 0;
    if (volume) {
      await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", diff, "createdAt")
        select gen_random_uuid()::text, $1, $2, case when g % 50 = 0 then 'LOGIN_FAILED' when g % 7 = 0 then 'PLAY' else 'UPDATE' end, case when g % 50 = 0 then 'AUTH' when g % 7 = 0 then 'TELEPHONY_RECORDING' else 'LEAD' end,
               case when g % 50 = 0 then $2 else gen_random_uuid()::text end, case when g % 50 = 0 then '{"stage":"password_compare","ip":"203.0.113.7"}'::jsonb end, now() - g * interval '10 seconds'
        from generate_series(1, $3::int) g`, [tenantId, asha.id, volume]);
      await q(`insert into "UserSession" (id, "tenantId", "userId", "ipAddress", "createdAt", "lastActiveAt", "expiresAt")
        select gen_random_uuid()::text, $1, $2, '203.0.113.7', now() - g * interval '4 minutes', now(), now() from generate_series(1, $3::int) g`, [tenantId, asha.id, Math.ceil(volume / 3)]);
      await q(`insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", status, "recordCount", "queuedAt")
        select gen_random_uuid()::text, $1, $2, case when g % 3 = 0 then 'REPORTS' else 'LEADS' end, 'COMPLETED', 100, now() - g * interval '20 minutes' from generate_series(1, $3::int) g`, [tenantId, asha.id, Math.ceil(volume / 15)]);
      for (const table of ["AuditLog", "UserSession", "ExportRequest"]) await q(`analyze "${table}"`);
    }
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("set local enable_seqscan = off");
      for (const [name, sql] of plans) {
        assert.ok(sql, name);
        const plan = (await client.query(`explain ${sql.text}`, sql.values)).rows.map((line: any) => line["QUERY PLAN"] as string).join("\n");
        const scanned = [...plan.matchAll(/Seq Scan on "?(\w+)"?/g)].map((match) => match[1]).filter((table) => ["AuditLog", "ExportRequest", "PrivacyRequest", "UserSession", "ReportEmailDelivery", "User"].includes(table));
        equal(scanned, [], `${name}: no whole-table read`);
      }
      await client.query("rollback");
      if (volume) for (const [name, sql] of plans) {
        const plan = (await client.query(`explain (analyze, timing off) ${sql!.text}`, sql!.values)).rows.map((line: any) => line["QUERY PLAN"] as string).join("\n");
        console.log(`${name}: ${plan.match(/Execution Time: ([\d.]+ ms)/)?.[1]}; ${[...new Set([...plan.matchAll(/(Seq Scan on|using) "?(\w+)"?/g)].map((match) => `${match[1] === "using" ? "" : "whole table "}${match[2]}`))].join(", ")}`);
      }
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }

    console.log(`security-dashboards-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
