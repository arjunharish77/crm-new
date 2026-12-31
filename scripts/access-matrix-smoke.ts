/**
 * Local-only access check of every API route on a running production build (LeadSquared checklist
 * #213 and #214). It calls each route in src/app/api, with every method it has:
 *   1. signed out: nothing but the public list below may answer;
 *   2. as a counsellor, a partner login and a workspace admin: a route that asks for a higher role refuses them;
 *   3. as the admin of another workspace, with this workspace's record ids: no answer may hold any of
 *      its ids, and after every write its rows are exactly as before.
 * A new route is covered the day it is added.
 *
 * Needs a server on a scratch database with demo data, and the same environment as that server:
 *   ACCESS_MATRIX_URL=http://localhost:3190 tsx scripts/access-matrix-smoke.ts [--verbose]
 * It makes a second workspace with one admin and removes both afterwards. Stop the worker first: rows it
 * changes by itself would look like changes made from the other workspace. In CI it has its own step.
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { getPool } from "../src/lib/db/pool";
import { signAuthToken } from "../src/lib/server/auth";
import { createUserSession } from "../src/lib/server/sessions";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const BASE = process.env.ACCESS_MATRIX_URL ?? "http://localhost:3190";
const VERBOSE = process.argv.includes("--verbose");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];
type Route = { path: string; params: string[]; methods: Method[]; source: string };

// Routes that answer someone who isn't signed in, and why. Everything else must refuse them.
const PUBLIC: Array<[RegExp, string]> = [
  [/^health$/, "health check"],
  [/^client-config$/, "public settings of the page itself"],
  [/^monitoring$/, "browser error reports"],
  [/^branding$/, "sign-in page branding"],
  [/^auth\//, "signing in and out, invitations, password reset"],
  [/^public\//, "public forms, signed links, unsubscribe"],
  [/^v1\/openapi\.json$/, "the API reference: the same for every workspace, with nothing of any of them"],
  [/^tracking\//, "website visit tracker"],
  [/^agency\/\[sourceId\]\/session$/, "an agency's page: signing in with an emailed link, and out"],
  [/^scim\/v2\/(ServiceProviderConfig|ResourceTypes|Schemas)$/, "SCIM discovery"],
];

function routes(root: string): Route[] {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : entry.name === "route.ts" ? [join(dir, entry.name)] : []);
  return files(root).map((file) => {
    const source = readFileSync(file, "utf8");
    const path = relative(root, file).replace(/\/?route\.ts$/, "");
    const methods = METHODS.filter((method) => new RegExp(`export (?:async )?(?:function|const) ${method}\\b|export \\{[^}]*\\b${method}\\b`).test(source));
    return { path, params: [...path.matchAll(/\[(?:\.\.\.)?(\w+)\]/g)].map((match) => match[1]), methods, source };
  });
}

const handler = (source: string, method: string) => source.match(new RegExp(`export async function ${method}\\b([\\s\\S]*?)(?=\\nexport |$)`))?.[1] ?? "";

async function inParallel<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => { for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item); }));
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl(), BASE]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local server and database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const all = routes(join(process.cwd(), "src/app/api"));
  const problems: string[] = [];
  let calls = 0;

  const call = async (method: Method, path: string, token: string | null, body?: unknown): Promise<{ status: number; text: string }> => {
    calls++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(`${BASE}/api/${path}`, {
        method, redirect: "manual", signal: controller.signal,
        headers: { ...(token ? { Authorization: `Bearer ${token}`, Cookie: `token=${token}` } : {}), ...(method === "GET" ? {} : { "Content-Type": "application/json" }) },
        ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
      });
      // The notification stream never ends; its status is the answer.
      if (response.headers.get("content-type")?.includes("event-stream")) { controller.abort(); return { status: response.status, text: "" }; }
      return { status: response.status, text: await response.text() };
    } catch (error) {
      return { status: 0, text: error instanceof Error ? error.message : "failed" };
    } finally { clearTimeout(timer); }
  };

  // ---- Who asks -------------------------------------------------------------------------------------------------------
  const [home] = await q(`select t.id, t.name from "Tenant" t order by (select count(*) from "Lead" l where l."tenantId" = t.id) desc limit 1`);
  const people = await q(`select u.id, u.email, r.permissions, r.name as role from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'`, [home.id]);
  const adminOf = (person: any) => person.permissions?.modules?.admin === "full" || person.permissions?.admin === true || person.permissions?.isAdmin === true || person.role === "Tenant Admin";
  const partners = new Set((await q(`select "userId" from "PartnerProfile" where "tenantId" = $1`, [home.id])).map((row) => row.userId));
  const isPartner = (person: any) => partners.has(person.id) || /partner/i.test(person.role);
  const chosen = {
    admin: people.find((person) => person.role === "Tenant Admin") ?? people.find((person) => adminOf(person) && !isPartner(person)),
    counsellor: people.find((person) => /counsell?or/i.test(person.role) && !adminOf(person)) ?? people.find((person) => !adminOf(person) && !isPartner(person)),
    partner: people.find((person) => isPartner(person) && !adminOf(person)),
  };
  assert.ok(chosen.admin && chosen.counsellor && chosen.partner, "The demo workspace needs an admin, a counsellor and a partner login");

  const other = { tenant: randomUUID(), role: randomUUID(), user: randomUUID() };
  const sessions: string[] = [];
  const token = async (userId: string, tenantId: string) => {
    const session = await createUserSession({ userId, tenantId, userAgent: "access-matrix-smoke", ipAddress: "127.0.0.1" });
    sessions.push(session.id);
    return signAuthToken({ sub: userId, tenantId, sid: session.id } as any, { expiresIn: "1h" });
  };
  const tenantTables = (await q(`select c.table_name as name, bool_or(c.column_name = 'id') as "hasId" from information_schema.columns c join pg_tables t on t.schemaname = 'public' and t.tablename = c.table_name
     where c.table_schema = 'public' group by c.table_name having bool_or(c.column_name = 'tenantId') order by 1`)) as Array<{ name: string; hasId: boolean }>;

  try {
    await q(`insert into "Tenant" select (jsonb_populate_record(t, jsonb_build_object('id', $2::text, 'name', 'Access matrix'))).* from "Tenant" t where t.id = $1`, [home.id, other.tenant]);
    await q(`insert into "Role" (id, "tenantId", name, permissions, "createdAt", "updatedAt") select $2, $3, 'Tenant Admin', r.permissions, now(), now() from "Role" r join "User" u on u."roleId" = r.id where u.id = $1`, [chosen.admin.id, other.role, other.tenant]);
    await q(`insert into "User" select (jsonb_populate_record(u, jsonb_build_object('id', $2::text, 'tenantId', $3::text, 'roleId', $4::text, 'email', $5::text, 'name', 'Other admin'))).* from "User" u where u.id = $1`,
      [chosen.admin.id, other.user, other.tenant, other.role, `access-matrix-${other.user.slice(0, 8)}@example.invalid`]);
    // The same modules, so a switched-off module doesn't answer in place of the access check.
    await q(`insert into "TenantModuleEntitlement" select (jsonb_populate_record(e, jsonb_build_object('id', gen_random_uuid()::text, 'tenantId', $2::text))).* from "TenantModuleEntitlement" e where e."tenantId" = $1`, [home.id, other.tenant]);

    const tokens = { admin: await token(chosen.admin.id, home.id), counsellor: await token(chosen.counsellor.id, home.id), partner: await token(chosen.partner.id, home.id), foreign: await token(other.user, other.tenant) };
    for (const [who, value] of Object.entries(tokens)) assert.equal((await call("GET", "auth/me", value)).status, 200, `${who} is signed in`);

    // ---- Ids of this workspace, per table --------------------------------------------------------------------------------
    const samples = new Map<string, string>();
    const known = new Set<string>();
    for (const { name, hasId } of tenantTables) {
      if (!hasId) continue;
      const rows = await q(`select id::text as id from ${quote(name)} where "tenantId"::text = $1 limit 3000`, [home.id]).catch(() => []);
      if (rows[0]) samples.set(name, rows[0].id);
      for (const row of rows) if (row.id.length >= 12) known.add(row.id);
    }
    known.add(home.id);
    const words = (value: string) => value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).filter(Boolean).map((word) => word.replace(/ies$/, "y").replace(/(ss|us)$/, "$1_").replace(/s$/, "").replace(/_$/, ""));
    // Tables for a route's id, likeliest first: by the words before the [param] and the param's own name.
    const candidates = (route: Route, index: number) => {
      const before = route.path.split(`[${route.params[index]}]`)[0];
      const parts = before.split("/").filter((part) => part && !part.startsWith("["));
      const last = new Set([...words(parts.at(-1) ?? ""), ...words(route.params[index].replace(/Id$/, "")).filter((word) => word !== "id")]);
      const earlier = new Set(words(parts.slice(0, -1).join(" ")));
      return [...samples.keys()].map((table) => {
        const own = words(table);
        const hits = own.filter((word) => last.has(word)).length;
        return { table, score: hits * 4 + own.filter((word) => earlier.has(word)).length - own.length * 0.5 };
      }).filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score).map((entry) => entry.table);
    };
    const fill = (route: Route, tables: string[]) => route.params.reduce((path, param, index) => path.replace(new RegExp(`\\[(?:\\.\\.\\.)?${param}\\]`), encodeURIComponent(samples.get(tables[index] ?? "") ?? samples.values().next().value!)), route.path);
    const best = (route: Route) => route.params.map((_, index) => candidates(route, index)[0] ?? "Lead");

    // ---- 1. Signed out ---------------------------------------------------------------------------------------------------
    const open = (route: Route) => PUBLIC.some(([pattern]) => pattern.test(route.path));
    let refused = 0;
    await inParallel(all.filter((route) => !open(route)).flatMap((route) => route.methods.map((method) => ({ route, method }))), 8, async ({ route, method }) => {
      const answer = await call(method, fill(route, best(route)), null);
      if (answer.status >= 200 && answer.status < 400) problems.push(`signed out: ${method} /api/${route.path} answered ${answer.status} ${answer.text.slice(0, 120)}`);
      else if (answer.status === 0 || answer.status >= 500) problems.push(`signed out: ${method} /api/${route.path} failed with ${answer.status} ${answer.text.slice(0, 120)}`);
      else refused++;
    });
    console.log(`signed out: ${refused} of ${refused + problems.length} refused`);

    // ---- 2. Below the role a route asks for --------------------------------------------------------------------------------
    const guarded = all.flatMap((route) => route.methods.map((method) => ({ route, method, body: handler(route.source, method) })))
      .map((entry) => ({ ...entry, needs: /require(Platform|Console)Admin\(/.test(entry.body) ? "platform" : /requireTenantAdmin\(/.test(entry.body) && !/requireCurrentUser\(/.test(entry.body) ? "admin" : /requireInternalUser\(/.test(entry.body) ? "internal" : null }))
      .filter((entry) => entry.needs);
    const askers: Record<string, Array<keyof typeof tokens>> = { platform: ["admin", "counsellor", "partner"], admin: ["counsellor", "partner"], internal: ["partner"] };
    let blocked = 0;
    const beforeRoles = problems.length;
    await inParallel(guarded.flatMap((entry) => askers[entry.needs!].map((who) => ({ ...entry, who }))), 8, async ({ route, method, needs, who }) => {
      const answer = await call(method, fill(route, best(route)), tokens[who]);
      if (answer.status === 403 || answer.status === 401 || answer.status === 404) blocked++;
      else problems.push(`${who}: ${method} /api/${route.path} is for ${needs} but answered ${answer.status} ${answer.text.slice(0, 120)}`);
    });
    console.log(`roles: ${blocked} of ${blocked + problems.length - beforeRoles} refused (${guarded.length} handlers that ask for a role)`);

    // ---- 3. Another workspace's admin ----------------------------------------------------------------------------------------
    // First find, for each record route, an id that this workspace's own admin can open: only then does a refusal mean something.
    const found = new Map<string, string[]>();
    const record = all.filter((route) => route.params.length && !open(route));
    await inParallel(record.filter((route) => route.methods.includes("GET") && !route.path.startsWith("platform-admin")), 8, async (route) => {
      const options = route.params.map((_, index) => candidates(route, index).slice(0, 8));
      for (const last of options.at(-1)?.length ? options.at(-1)! : ["Lead"]) {
        const tables = [...options.slice(0, -1).map((list) => list[0] ?? "Lead"), last];
        const answer = await call("GET", fill(route, tables), tokens.admin);
        if (answer.status === 200) { found.set(route.path, tables); return; }
      }
    });
    const leaked = (text: string, asked: string) => (text.match(/[A-Za-z0-9_-]{12,}/g) ?? []).find((value) => known.has(value) && !asked.includes(value));
    const beforeForeign = problems.length;
    const lead = samples.get("Lead"), opportunity = samples.get("Opportunity");
    await inParallel(all.filter((route) => route.methods.includes("GET") && !open(route)), 8, async (route) => {
      const path = route.params.length ? fill(route, found.get(route.path) ?? best(route)) : route.path;
      for (const asked of route.params.length ? [path] : [path, `${path}?leadId=${lead}&opportunityId=${opportunity}&entityType=LEAD&entityId=${lead}&recordType=LEAD&recordId=${lead}&userId=${chosen.admin.id}&ownerId=${chosen.admin.id}`]) {
        const answer = await call("GET", asked, tokens.foreign);
        const value = answer.status === 200 ? leaked(answer.text, asked) : undefined;
        if (value) problems.push(`other workspace: GET /api/${asked.split("?")[0]} returned this workspace's ${value}`);
        else if (answer.status === 200 && found.has(route.path) && answer.text === (await call("GET", asked, tokens.admin)).text && !/^(\[\]|\{\}|null)?$/.test(answer.text)) {
          if (VERBOSE) console.log(`same answer for both workspaces: GET /api/${route.path}: ${answer.text.slice(0, 160)}`);
        } else if (answer.status >= 500 || answer.status === 0) problems.push(`other workspace: GET /api/${route.path} failed with ${answer.status} ${answer.text.slice(0, 120)}`);
      }
    });
    console.log(`reads from another workspace: ${problems.length - beforeForeign} problems; ${found.size} record routes checked with an id that opens for its own admin`);

    // Writes: whatever they answer, this workspace's rows must be the same afterwards. Tables the
    // calls above and the server's own upkeep write to are left out.
    const NOISE = new Set(["UserSession", "AuditLog", "SecurityEvent", "NetworkBlockEvent", "ApiRequestLog", "UserPresence", "PermissionDecisionLog"]);
    const fingerprint = async () => {
      const prints = new Map<string, string>();
      for (const { name } of tenantTables) if (!NOISE.has(name)) prints.set(name, (await q(`select count(*)::text || ':' || coalesce(md5(string_agg(md5(x::text), '' order by md5(x::text))), '') as print from ${quote(name)} x where x."tenantId"::text = $1`, [home.id]).catch(() => [{ print: "unreadable" }]))[0].print);
      return prints;
    };
    const before = await fingerprint();
    const ids = [...samples.entries()].filter(([table]) => ["Lead", "Opportunity", "Task", "Case", "Activity"].includes(table)).map(([, id]) => id);
    const body = { name: "Taken over", title: "Taken over", subject: "Taken over", notes: "Taken over", description: "Taken over", content: "Taken over", reason: "Taken over", status: "CANCELLED", isActive: false, enabled: false, ids, leadIds: [lead], opportunityIds: [opportunity], leadId: lead, opportunityId: opportunity, userId: other.user, ownerId: other.user, newOwnerId: other.user, userIds: [other.user], recordId: lead, entityId: lead, entityType: "LEAD", recordType: "LEAD" };
    const writes = all.filter((route) => !open(route) && !/^(platform-admin|internal)\//.test(route.path) && (route.params.length || /bulk|merge|assign|link|share|members|process/.test(route.path)))
      .flatMap((route) => route.methods.filter((method) => method !== "GET").map((method) => ({ route, method })));
    const failing: string[] = [];
    // Deletes last, so an update isn't hidden by the record being gone.
    for (const group of [writes.filter((entry) => entry.method !== "DELETE"), writes.filter((entry) => entry.method === "DELETE")]) {
      await inParallel(group, 6, async ({ route, method }) => {
        const answer = await call(method, fill(route, found.get(route.path) ?? best(route)), tokens.foreign, body);
        if (answer.status >= 500 || answer.status === 0) failing.push(`${method} /api/${route.path}: ${answer.status} ${answer.text.slice(0, 140)}`);
        const value = answer.status < 300 ? leaked(answer.text, JSON.stringify(body) + fill(route, found.get(route.path) ?? best(route))) : undefined;
        if (value) problems.push(`other workspace: ${method} /api/${route.path} returned this workspace's ${value}`);
      });
    }
    const after = await fingerprint();
    for (const [table, print] of before) if (after.get(table) !== print) problems.push(`other workspace's writes changed this workspace's ${table} (${print.split(":")[0]} rows before, ${after.get(table)?.split(":")[0]} after)`);
    console.log(`writes from another workspace: ${writes.length} sent, ${before.size} tables compared`);
    // Not an access problem, but a caller should get an answer in words, not "something went wrong".
    if (failing.length) console.log(`answered with a server error (${failing.length}):\n  ${failing.sort().join("\n  ")}`);

    if (VERBOSE) console.log(`no id found that opens:\n  ${record.filter((route) => route.methods.includes("GET") && !found.has(route.path) && !route.path.startsWith("platform-admin")).map((route) => route.path).join("\n  ")}`);
    console.log(`access-matrix-smoke: ${all.length} routes, ${calls} calls, ${problems.length} problems`);
    if (problems.length) { console.error(problems.sort().join("\n")); process.exitCode = 1; }
  } finally {
    await q(`delete from "UserSession" where id = any($1::text[])`, [sessions]).catch(() => undefined);
    for (let pass = 0; pass < 4; pass++) for (const { name } of tenantTables) await q(`delete from ${quote(name)} where "tenantId"::text = $1`, [other.tenant]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [other.tenant]).catch((error) => console.error("the second workspace was not removed:", error.message));
    await pool.end().catch(() => undefined);
  }
}

main().then(() => process.exit()).catch((error) => { console.error(error); process.exit(1); });
