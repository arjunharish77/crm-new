/**
 * Local-only real-database check of release D, BE-109 (audit January 2027): the open live streams of a web process.
 *   - all of them are checked together every 30 seconds, in two statements, and the same ones are ended as by the
 *     check each stream had of its own (`mayGoOnBefore` below is a copy of that rule, kept only here);
 *   - a database that doesn't answer ends none of them;
 *   - a person keeps ten: the eleventh pauses the oldest, and nobody else's;
 *   - with the last stream the checks stop.
 * The real route, sign-in and database; only the 30 seconds are not waited for.
 * Temporary workspaces, removed afterwards.
 * Run: tsx scripts/live-streams-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { GET } from "../src/app/api/notifications/sse/route";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { isTenantSuspended } from "../src/lib/repositories/auth-admin-postgres";
import { signAuthToken } from "../src/lib/server/auth";
import { NetworkNotAllowedError } from "../src/lib/server/network-not-allowed-error";
import { createUserSession, validateSession } from "../src/lib/server/sessions";
import { assertWorkspaceNetworkAllowed, forgetWorkspaceNetworkPolicy } from "../src/lib/server/workspace-networks";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// The timers of 30 seconds, started by hand.
const checks30 = new Map<object, () => void>();
const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
(globalThis as any).setInterval = (work: () => void, ms: number) => {
  if (ms !== 30_000) return realSet(work, ms);
  const timer = { unref: () => undefined };
  checks30.set(timer, work);
  return timer;
};
(globalThis as any).clearInterval = (timer: any) => { if (!checks30.delete(timer)) realClear(timer); };

const statements: string[] = [];
let broken: RegExp | null = null;
const poolQuery = Pool.prototype.query;
(Pool.prototype as any).query = function (this: Pool, ...args: any[]) {
  const text = String(typeof args[0] === "string" ? args[0] : args[0]?.text);
  statements.push(text);
  if (broken?.test(text)) return Promise.reject(new Error("the database doesn't answer"));
  return (poolQuery as any).apply(this, args);
};

type Person = { id: string; tenantId: string | null; isPlatformAdmin?: boolean; isImpersonating?: boolean; isPartner?: boolean; sid: string; ip: string };

// ---- The rule before release D, copied from the route. Only for the comparison. ----
async function mayGoOnBefore(user: Person): Promise<boolean> {
  try {
    if (!(await validateSession(user.sid)).valid) return false;
    if (user.tenantId && !user.isPlatformAdmin && !user.isImpersonating) {
      try {
        await assertWorkspaceNetworkAllowed({ id: user.id, tenantId: user.tenantId, isPartner: !!user.isPartner }, user.ip);
      } catch (error) {
        if (error instanceof NetworkNotAllowedError) return false;
        throw error;
      }
    }
    return !(user.tenantId && !user.isPlatformAdmin && (await isTenantSuspended(user.tenantId)));
  } catch {
    return true;
  }
}
// ---- End of the copy. ----

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const q = (sql: string, args: unknown[] = []) => getPool().query(sql, args);
  let checks = 0;
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: unknown, expected: unknown, label: string) => { assert.deepStrictEqual(actual, expected, label); checks++; };
  const open = randomUUID(), closing = randomUUID(), fenced = randomUUID(), strict = randomUUID();
  const tenants = [open, closing, fenced, strict];
  const users: string[] = [], roles: string[] = [];

  const role = async (tenantId: string, permissions: unknown) => {
    const id = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Role ${id.slice(0, 8)}`, JSON.stringify(permissions)]);
    roles.push(id);
    return id;
  };
  const person = async (tenantId: string | null, roleId: string) => {
    const id = randomUUID();
    await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, status, "mfaEnabled", "updatedAt") values ($1, $2, $3, $4, 'Person', 'x', 'ACTIVE', true, now())`, [id, tenantId, roleId, `live.${id.slice(0, 8)}@smoke.invalid`]);
    users.push(id);
    return id;
  };

  type Stream = { who: Person; text: string; ended: boolean; cancel: () => Promise<void> };
  const all: Stream[] = [];
  const connect = async (who: Omit<Person, "sid">, sid?: string): Promise<Stream> => {
    const session = sid ?? (await createUserSession({ userId: who.id, tenantId: who.tenantId, isImpersonation: who.isImpersonating, impersonatedBy: who.isImpersonating ? users[0] : null })).id;
    const token = await signAuthToken({ sub: who.id, email: "x", name: "x", tenantId: who.tenantId, sid: session, ...(who.isImpersonating ? { isImpersonating: true, impersonatedBy: users[0] } : {}) });
    const response = await runWithTenantContext({ tenantId: null, userId: null, roleId: null }, () =>
      GET(new Request("http://localhost/api/notifications/sse", { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": who.ip } })));
    assert.equal(response.status, 200, "the stream opens");
    const reader = response.body!.getReader();
    const stream: Stream = { who: { ...who, sid: session }, text: "", ended: false, cancel: () => reader.cancel() };
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { stream.ended = true; return; }
        stream.text += new TextDecoder().decode(value);
      }
    })();
    for (let i = 0; i < 200 && !stream.text.includes("heartbeat"); i++) await wait(20);
    assert.ok(stream.text.includes("heartbeat"), `the stream starts: ${stream.text}`);
    all.push(stream);
    return stream;
  };
  const check = async () => {
    const before = statements.length;
    for (const work of [...checks30.values()]) work();
    await wait(400);
    return statements.slice(before);
  };

  try {
    for (const [id, name] of [[open, "Live open"], [closing, "Live closing"], [fenced, "Live fenced"], [strict, "Live strict"]]) {
      await q(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, $2, 'ACTIVE', now())`, [id, name]);
    }
    await q(`insert into "SecurityPolicy" (id, "tenantId", "sessionTimeoutMinutes", "updatedAt") values ($1, $2, 5, now())`, [randomUUID(), strict]);
    const plain = Object.fromEntries(await Promise.all(tenants.map(async (id) => [id, await role(id, {})]))) as Record<string, string>;
    const platform = await person(null, plain[open]);
    assert.equal(users[0], platform);
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), platform]);
    const partner = await role(fenced, { isPartnerRole: true });

    const near = "203.0.113.7", far = "198.51.100.9";
    const as = async (tenantId: string, ip = near, extra: Partial<Person> = {}, roleId = plain[tenantId]) => ({ id: await person(tenantId, roleId), tenantId, ip, ...extra });
    const streams: Record<string, Stream> = {
      "in use": await connect(await as(open)),
      "ended by an administrator": await connect(await as(open)),
      "run out": await connect(await as(open)),
      "whose session is gone": await connect(await as(open)),
      "idle for 7 minutes where 30 are allowed": await connect(await as(open)),
      "idle for 7 minutes where 5 are allowed": await connect(await as(strict)),
      "in use where 5 minutes are allowed": await connect(await as(strict)),
      "a visit, idle": await connect(await as(strict, near, { isImpersonating: true })),
      "of a suspended workspace": await connect(await as(closing)),
      "a visit to a suspended workspace": await connect(await as(closing, near, { isImpersonating: true })),
      "from an allowed network": await connect(await as(fenced)),
      "from another network": await connect(await as(fenced, far)),
      "a visit from another network": await connect(await as(fenced, far, { isImpersonating: true })),
      "a partner from another network": await connect(await as(fenced, far, { isPartner: true }, partner)),
      "of a platform admin": await connect({ id: platform, tenantId: null, isPlatformAdmin: true, ip: far }),
      "whose person was moved away": await connect(await as(open)),
    };
    const count = Object.keys(streams).length;
    for (const [kind, { text }] of Object.entries(streams)) {
      const first = Number(/^retry: (\d+)\n\n/.exec(text)?.[1]);
      ok(first >= 2_000 && first <= 15_000, `${kind}: starts with the time to come back after`);
    }
    same(checks30.size, 1, "one check for all streams");

    const quiet = await check();
    same(Object.values(streams).filter((stream) => stream.ended).length, 0, "nothing changed: nobody is ended");
    same(quiet.length, 2, `${count} streams: two statements\n${quiet.join("\n")}`);

    const sid = (kind: string) => streams[kind].who.sid;
    await q(`update "UserSession" set "revokedAt" = now() where id = $1`, [sid("ended by an administrator")]);
    await q(`update "UserSession" set "expiresAt" = now() - interval '1 minute' where id = $1`, [sid("run out")]);
    await q(`delete from "UserSession" where id = $1`, [sid("whose session is gone")]);
    await q(`update "UserSession" set "lastActiveAt" = now() - interval '7 minutes' where id = any($1::text[])`, [[sid("idle for 7 minutes where 30 are allowed"), sid("idle for 7 minutes where 5 are allowed"), sid("a visit, idle")]]);
    await q(`update "UserSession" set "tenantId" = $2 where id = $1`, [sid("whose person was moved away"), strict]);
    await q(`update "Tenant" set status = 'SUSPENDED' where id = $1`, [closing]);
    await q(`insert into "SecurityPolicy" (id, "tenantId", "enforceIpRestrictions", "allowedIpRanges", "ipRestrictionsApplyToPartners", "updatedAt") values ($1, $2, true, '["203.0.113.0/24"]', false, now())`, [randomUUID(), fenced]);
    forgetWorkspaceNetworkPolicy(fenced);

    const endedNow = () => Object.entries(streams).filter(([, stream]) => stream.ended).map(([kind]) => kind);
    const without = async (pattern: RegExp) => { broken = pattern; await check(); broken = null; return endedNow(); };
    same(await without(/"UserSession"/), [], "the sessions can't be read: nobody is ended");
    same(await without(/"enforceIpRestrictions"|from "Tenant"/), ["ended by an administrator", "run out", "whose session is gone", "idle for 7 minutes where 5 are allowed"], "the networks and workspaces can't be read: nobody is ended for one");
    await check();
    for (const [kind, stream] of Object.entries(streams)) {
      same(!stream.ended, await mayGoOnBefore(stream.who), `${kind}: the same answer as before`);
      same(stream.text.includes("Session no longer valid"), stream.ended, `${kind}: says why`);
    }
    same(endedNow(), ["ended by an administrator", "run out", "whose session is gone", "idle for 7 minutes where 5 are allowed", "of a suspended workspace", "a visit to a suspended workspace", "from another network"], "who is ended");

    // Ten for one person, over all their browsers.
    const busy = await as(open), colleague = await connect(await as(open));
    const visit = await connect({ ...busy, isImpersonating: true });
    const tabs: Stream[] = [];
    for (let i = 0; i < 12; i++) tabs.push(await connect(busy, i < 2 ? undefined : tabs[i % 2].who.sid));
    same(tabs.map((tab) => tab.ended), [true, true, ...Array(10).fill(false)], "ten are kept: the two oldest are paused");
    ok(!colleague.ended && !visit.ended && !streams["in use"].ended, "nobody else's");
    const paused = /\n\nretry: (\d+)\nevent: paused\ndata: \{\}\n\n$/.exec(tabs[0].text);
    ok(paused && Number(paused[1]) >= 600_000, "the paused one isn't told to come back soon");
    const many = await check();
    same(many.length, 2, "with a dozen more: still two statements");
    ok(tabs.slice(2).every((tab) => !tab.ended), "and they stay");

    for (const stream of all) await stream.cancel().catch(() => undefined);
    same(checks30.size, 0, "no stream, no check");
    console.log(`PASS: ${checks} checks; ${count} kinds of live streams, two statements for all of them.`);
  } finally {
    broken = null;
    for (const stream of all) await stream.cancel().catch(() => undefined);
    await q(`delete from "UserSession" where "userId" = any($1::text[])`, [users]);
    await q(`delete from "PlatformAdmin" where "userId" = any($1::text[])`, [users]);
    for (const table of ["AuditLog", "SecurityPolicy"]) await q(`delete from "${table}" where "tenantId" = any($1::text[])`, [tenants]);
    await q(`delete from "User" where id = any($1::text[])`, [users]);
    await q(`delete from "Role" where id = any($1::text[])`, [roles]);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await closePool();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
