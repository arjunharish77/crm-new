/**
 * Local-only real-database check of the AI apps screens' addresses (26 Dec 2026, docs/crm/modules/mcp.md):
 * Settings › AI apps and agents, My account › AI apps and Super Admin › AI apps, each called as everyone who
 * may and may not. Temporary workspaces, removed afterwards; the platform's own rows are put back.
 * Run: tsx scripts/mcp-settings-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import * as mineRoute from "../src/app/api/account/ai-apps/route";
import * as mineOneRoute from "../src/app/api/account/ai-apps/connections/[id]/route";
import * as platformRoute from "../src/app/api/platform-admin/ai-apps/route";
import * as platformAppsRoute from "../src/app/api/platform-admin/ai-apps/apps/route";
import * as platformAppRoute from "../src/app/api/platform-admin/ai-apps/apps/[id]/route";
import * as platformLimitsRoute from "../src/app/api/platform-admin/ai-apps/limits/route";
import * as platformSwitchRoute from "../src/app/api/platform-admin/ai-apps/switch/route";
import * as settingsRoute from "../src/app/api/settings/ai-apps/route";
import * as activityRoute from "../src/app/api/settings/ai-apps/activity/route";
import * as exportRoute from "../src/app/api/settings/ai-apps/activity/export/route";
import * as connectionsRoute from "../src/app/api/settings/ai-apps/connections/route";
import * as connectionRoute from "../src/app/api/settings/ai-apps/connections/[id]/route";
import * as peopleRoute from "../src/app/api/settings/ai-apps/people/route";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { MCP_ACTIVITY_EXPORT_MAX } from "../src/lib/server/mcp/activity-list";
import { signAuthToken } from "../src/lib/server/auth";
import { mcpAddress } from "../src/lib/server/mcp/address";
import { createUserSession } from "../src/lib/server/sessions";
import { connect, localPool, mcpFixtures, tool, type Person } from "./lib/mcp-smoke";

type Handler = (request: Request, context: any) => Promise<Response>;
type Answer = { status: number; body: any; text: string; headers: Headers };

async function main() {
  // The one thing this check can't do is type a two-factor code; that rule has its own tests.
  process.env.ALLOW_PLATFORM_ADMIN_WITHOUT_MFA = "true";
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const platformBefore = (await q(`select to_jsonb(p) as row from "McpPlatformSettings" p`)).rows[0]?.row;
  const appsBefore = (await q(`select to_jsonb(a) as row from "McpApp" a order by id`)).rows.map((row) => row.row);
  const superAdmin = randomUUID();
  const addedApps: string[] = [];

  const tokenFor = async (userId: string, tenantId: string | null, more: Record<string, unknown> = {}) => {
    const session = await createUserSession({ userId, tenantId, userAgent: "mcp-settings-smoke", ipAddress: "127.0.0.1" } as any);
    return signAuthToken({ sub: userId, tenantId, sid: session.id, ...more } as any, { expiresIn: "1h" });
  };
  // Each call in a request context of its own, as the server gives every request.
  const call = (handler: unknown, token: string | null, options: { method?: string; path?: string; body?: unknown; params?: Record<string, string> } = {}) =>
    runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async (): Promise<Answer> => {
      const request = new Request(`http://localhost${options.path ?? "/api/settings/ai-apps"}`, {
        method: options.method ?? "GET", headers: { "content-type": "application/json", "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${token ?? "not-signed-in"}` },
        ...(options.body === undefined ? {} : { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }),
      });
      const response = await (handler as Handler)(request, { params: Promise.resolve(options.params ?? {}) });
      // As bytes: text() would drop the mark at the start of a CSV file.
      const text = Buffer.from(await response.arrayBuffer()).toString("utf8");
      let body: any = null;
      try { body = JSON.parse(text); } catch { /* a CSV file */ }
      return { status: response.status, body, text, headers: response.headers };
    });

  try {
    const tenantId = await make.workspace("AI settings smoke");
    const otherTenant = await make.workspace("AI settings other");
    const admin = await make.admin(tenantId);
    const otherAdmin = await make.admin(otherTenant);
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const second = await make.person(tenantId, "second", { recordAccess: "OWN" });
    const partner = await make.person(tenantId, "partner", { isPartnerRole: true });
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'Smoke super admin', 'x', $3, now())`, [superAdmin, `mcp.super.${superAdmin.slice(0, 6)}@smoke.invalid`, otherAdmin.roleId]);
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), superAdmin]);
    const tokens = {
      admin: await tokenFor(admin.id, tenantId), rep: await tokenFor(rep.id, tenantId), second: await tokenFor(second.id, tenantId), partner: await tokenFor(partner.id, tenantId),
      foreign: await tokenFor(otherAdmin.id, otherTenant), platform: await tokenFor(superAdmin, null),
      actingAdmin: await tokenFor(admin.id, tenantId, { isImpersonating: true, impersonatedBy: superAdmin }),
      actingRep: await tokenFor(rep.id, tenantId, { isImpersonating: true, impersonatedBy: superAdmin }),
    };
    const patch = (token: string | null, body: unknown) => call(settingsRoute.PATCH, token, { method: "PATCH", body });
    const setLevel = (token: string | null, userIds: unknown, level: unknown) => call(peopleRoute.PUT, token, { method: "PUT", body: { userIds, level } });
    const settingsOf = async (tenant: string) => (await q(`select * from "McpWorkspaceSettings" where "tenantId" = $1`, [tenant])).rows[0];

    // ---- Who may open Settings › AI apps -------------------------------------------------------------------------------
    const nobody = randomUUID();
    const adminRoutes: Array<[string, unknown, Parameters<typeof call>[2]]> = [
      ["settings", settingsRoute.GET, {}], ["save settings", settingsRoute.PATCH, { method: "PATCH", body: { acceptNotice: true, changesEnabled: true } }],
      ["people", peopleRoute.GET, {}], ["set people", peopleRoute.PUT, { method: "PUT", body: { userIds: [rep.id], level: "READ" } }],
      ["connections", connectionsRoute.GET, {}], ["disconnect", connectionRoute.DELETE, { method: "DELETE", params: { id: nobody } }],
      ["activity", activityRoute.GET, {}], ["export", exportRoute.GET, {}],
    ];
    for (const [name, handler, options] of adminRoutes) {
      check((await call(handler, null, options)).status === 401, `${name}: nobody signed in`);
      for (const who of ["rep", "partner", "platform", "actingRep"] as const) check((await call(handler, tokens[who], options)).status === 403, `${name}: refused for ${who}`);
    }
    for (const [name, handler, options] of adminRoutes.filter(([name]) => ["save settings", "set people", "disconnect", "export"].includes(name))) {
      check((await call(handler, tokens.actingAdmin, options)).status === 403, `${name}: refused while a Super Admin acts as the admin`);
    }
    check(!(await settingsOf(tenantId)) && !(await q(`select 1 from "McpUserAccess" where "tenantId" = $1`, [tenantId])).rowCount, "and none of those changed anything");
    const first = await call(settingsRoute.GET, tokens.admin);
    check(first.status === 200 && first.headers.get("cache-control") === "no-store" && first.body.settings.noticeAcceptedAt === null && first.body.settings.allowedAppIds.length === 0 && first.body.usesNetworkRule === false, "an admin sees everything off");
    check(first.body.apps.some((app: any) => app.id === "claude") && !/redirect|https:|addressRanges/i.test(first.text), "the apps by name only");

    // ---- The notice comes first ----------------------------------------------------------------------------------------
    for (const change of [{ allowedAppIds: ["claude"] }, { changesEnabled: true }, { showContacts: true }, { allowAiNetworks: true }]) {
      const refused = await patch(tokens.admin, change);
      check(refused.status === 400 && refused.body.code === "USER_MESSAGE" && /notice/.test(refused.body.message), `${Object.keys(change)[0]} before the notice`);
    }
    check((await setLevel(tokens.admin, [rep.id], "READ")).status === 400, "nobody is opened before the notice");
    const accepted = await patch(tokens.admin, { acceptNotice: true });
    check(accepted.status === 200 && accepted.body.settings.noticeAcceptedAt, "accepted");
    check((await patch(tokens.admin, { allowedAppIds: ["claude"] })).body.settings.allowedAppIds.join() === "claude", "then an app can be ticked");
    for (const bad of ["{", [], {}, { noticeAcceptedAt: "2026-01-01" }, { tenantId: otherTenant, changesEnabled: true }, { changesEnabled: "yes" }, { allowedAppIds: ["unknown"] }, { limits: { PERSON: { requestsPerMinute: 1.5 } } }, { limits: { PERSON: { other: 1 } } }]) {
      const refused = await patch(tokens.admin, bad);
      check(refused.status === 400 && refused.body.code === "USER_MESSAGE", `refused: ${JSON.stringify(bad)}`);
    }

    // ---- Limits --------------------------------------------------------------------------------------------------------
    const over = await patch(tokens.admin, { limits: { PERSON: { requestsPerMinute: first.body.ceilings.requestsPerMinute + 1 } } });
    check(over.status === 400 && /highest limit/.test(over.body.message), "above the highest limit");
    check((await patch(tokens.admin, { limits: { PERSON: { requestsPerMinute: first.body.ceilings.requestsPerMinute }, AGENT: { recordsPerDay: 10 } } })).body.settings.limits.AGENT.recordsPerDay === 10, "up to it");

    // ---- People --------------------------------------------------------------------------------------------------------
    const bulk = await setLevel(tokens.admin, [rep.id, second.id, admin.id, partner.id, otherAdmin.id, nobody], "CHANGE");
    check(bulk.status === 200 && bulk.body.changed === 3 && bulk.body.skipped === 3, "many at once; a partner, another workspace's admin and an unknown id are skipped");
    check(!(await q(`select 1 from "McpUserAccess" where "userId" = any($1)`, [[partner.id, otherAdmin.id]])).rowCount, "and really have no access");
    const people = (await call(peopleRoute.GET, tokens.admin)).body.people;
    check(people.length === 3 && people.every((row: any) => row.level === "CHANGE") && !JSON.stringify(people).includes(partner.id) && !JSON.stringify(people).includes(otherTenant), "the list: this workspace's staff only");
    check((await setLevel(tokens.admin, [admin.id], "OFF")).body.changed === 1 && (await setLevel(tokens.admin, [admin.id], "OFF")).body.changed === 0, "off, once");
    for (const [ids, level] of [[[], "READ"], [[rep.id], "ALL"], ["x", "READ"], [Array.from({ length: 501 }, () => randomUUID()), "READ"]] as const) check((await setLevel(tokens.admin, ids, level)).status === 400, `refused: ${JSON.stringify(level)} for ${ids.length}`);
    check((await setLevel(tokens.foreign, [rep.id], "OFF")).body?.changed === 0, "another workspace's admin changes nobody here");

    // ---- Connections ---------------------------------------------------------------------------------------------------
    const mine = await connect(rep);
    const other = await connect(second);
    const list = (await call(connectionsRoute.GET, tokens.admin)).body.connections;
    check(list.length === 2 && list.every((row: any) => row.appName === "Claude" && row.expiresAt), "who, which app, until when");
    check(!/hash|pass|resource/i.test(JSON.stringify(list)), "never a pass");
    check((await call(connectionsRoute.GET, tokens.foreign)).body.connections.length === 0, "not another workspace's");
    const idOf = (person: Person) => list.find((row: any) => row.userId === person.id).id as string;
    const close = (token: string | null, id: string) => call(connectionRoute.DELETE, token, { method: "DELETE", params: { id } });
    const closeMine = (token: string | null, id: string) => call(mineOneRoute.DELETE, token, { method: "DELETE", params: { id } });
    check((await close(tokens.foreign, idOf(rep))).status === 404, "another workspace's admin can't close it");

    // My account › AI apps.
    const own = await call(mineRoute.GET, tokens.rep);
    check(own.body.available && own.body.address === mcpAddress() && own.body.canChange === false && own.body.apps.map((app: any) => app.id).join() === "claude", "the address and the allowed app; no changes while the workspace has them off");
    check(own.body.connections.length === 1 && own.body.connections[0].id === idOf(rep), "only their own connection");
    check((await call(mineRoute.GET, tokens.rep, { path: "/api/account/ai-apps?only=available" })).text === '{"available":true}', "the short answer for the menu");
    for (const who of ["admin", "foreign", "platform", "actingRep"] as const) check((await call(mineRoute.GET, tokens[who])).text === '{"available":false}', `nothing more for ${who}`);
    check((await call(mineRoute.GET, tokens.partner)).status === 403 && (await call(mineRoute.GET, null)).status === 401, "partners and visitors are refused");
    check((await closeMine(tokens.rep, idOf(second))).status === 404 && (await closeMine(tokens.admin, idOf(second))).status === 404, "a person can't close someone else's, also not an admin there");
    check((await closeMine(tokens.actingRep, idOf(rep))).status === 403 && (await closeMine(tokens.partner, idOf(rep))).status === 403, "nor a Super Admin acting as them");
    check((await tool(mine.pass, "who_am_i", {})).status === 200, "so it still works");
    check((await closeMine(tokens.rep, idOf(rep))).status === 200 && (await tool(mine.pass, "who_am_i", {})).status === 401, "closed by the person: refused at once");
    check((await close(tokens.admin, idOf(second))).status === 200 && (await tool(other.pass, "who_am_i", {})).status === 401, "closed by the admin");
    check((await close(tokens.admin, idOf(second))).status === 404, "already closed");
    const again = await connect(rep);
    check((await setLevel(tokens.admin, [rep.id], "OFF")).body.changed === 1 && (await tool(again.pass, "who_am_i", {})).status === 401, "set to Off: the connection is closed");
    check((await call(mineRoute.GET, tokens.rep)).text === '{"available":false}', "and My account no longer offers it");
    await setLevel(tokens.admin, [rep.id], "READ");
    check((await tool(again.pass, "who_am_i", {})).status === 401, "turning it back on doesn't revive the connection");

    // ---- Activity ------------------------------------------------------------------------------------------------------
    await q(`delete from "McpActivity" where "tenantId" = any($1)`, [[tenantId, otherTenant]]);
    const lead = await make.lead(admin, "Secret Lead Name", "+919800012345");
    const task = await make.task(admin, "Secret task title");
    await q(`update "User" set name = '=HYPERLINK("http://evil.test","open")' where id = $1`, [second.id]);
    const log = (tenant: string, userId: string, toolName: string, level: string, outcome: string, asked: unknown, type: string | null, ids: string[], days = 0) => q(
      `insert into "McpActivity" (id, "tenantId", "userId", "appId", "tool", "level", "outcome", "asked", "recordType", "recordIds", "recordCount", "createdAt") values ($1, $2, $3, 'claude', $4, $5, $6, $7, $8, $9, $10, now() - make_interval(days => $11))`,
      [randomUUID(), tenant, userId, toolName, level, outcome, JSON.stringify(asked), type, JSON.stringify(ids), ids.length, days]);
    await log(tenantId, rep.id, "list_leads", "READ", "OK", { status: "New", createdFrom: "2026-12-01", query: "(typed text)" }, "LEAD", [lead]);
    await log(tenantId, second.id, "search", "READ", "OK", { query: "(typed text)" }, "MIXED", [lead, task, randomUUID()]);
    await log(tenantId, second.id, "tool_from_the_past", "EVERYDAY", "REFUSED", {}, null, [], 3);
    await log(tenantId, rep.id, "list_leads", "READ", "OK", {}, "LEAD", [lead], 200);
    await log(otherTenant, otherAdmin.id, "list_leads", "READ", "OK", {}, "LEAD", [randomUUID()]);
    const page = async (query = "", token = tokens.admin) => (await call(activityRoute.GET, token, { path: `/api/settings/ai-apps/activity?${query}` })).body;
    const all = await page();
    check(all.total === 3 && all.data.length === 3, "the last 30 days of this workspace");
    const entry = (name: string) => all.data.find((row: any) => row.tool === name);
    check(entry("List leads")?.records[0].href === `/dashboard/leads/${lead}` && entry("tool_from_the_past"), "a tool by its title, and an old one as it was; a record as a link");
    const found = entry("Search the CRM");
    check(found.recordCount === 3 && found.records.map((row: any) => row.type).sort().join() === "LEAD,TASK" && found.records.some((row: any) => row.href.includes(task)), "a search links the records that still have a page");
    check(!/Secret/.test(JSON.stringify(all)), "never a record's name");
    check((await page(`person=${rep.id}`)).total === 1 && (await page("result=REFUSED")).total === 1 && (await page("level=EVERYDAY")).total === 1 && (await page("app=chatgpt")).total === 0 && (await page("limit=2&page=2")).data.length === 1, "filters and pages");
    check((await page(`from=${new Date(Date.now() - 300 * 86_400_000).toISOString()}`)).total === 4, "older dates");
    check((await page(`person=${encodeURIComponent("' or 1=1 --")}`)).total === 0 && (await page("result=nonsense")).total === 3, "odd values find nothing or are left out");
    check((await page("", tokens.foreign)).total === 1, "another workspace sees its own");
    check((await call(activityRoute.GET, tokens.actingAdmin)).status === 200, "a Super Admin acting as the admin may look");

    // The file.
    const file = await call(exportRoute.GET, tokens.admin, { path: "/api/settings/ai-apps/activity/export" });
    check(file.status === 200 && /attachment; filename="ai-app-activity-[\d-]+-to-[\d-]+\.csv"/.test(file.headers.get("content-disposition")!) && file.headers.get("x-content-type-options") === "nosniff" && file.headers.get("cache-control") === "no-store" && file.text.startsWith("\uFEFF"), "a CSV file");
    check(file.text.includes(`"'=HYPERLINK(""http://evil.test"",""open"")"`) && !/(^|,)"[=+@]/m.test(file.text), "a name that is a formula is written as text");
    check(file.text.split("\r\n").length === 5 && !/Secret/.test(file.text) && !file.text.includes(lead) && file.text.includes("Status: new"), "the same three lines, without names or ids of records");
    check((await call(exportRoute.GET, tokens.admin, { path: `/api/settings/ai-apps/activity/export?person=${rep.id}` })).text.split("\r\n").length === 3, "with the filters");
    await q(`insert into "McpActivity" (id, "tenantId", "userId", "tool", "level", "outcome", "createdAt") select gen_random_uuid()::text, $1, $2, 'list_leads', 'READ', 'OK', now() - interval '1 day' from generate_series(1, $3::int)`, [tenantId, rep.id, MCP_ACTIVITY_EXPORT_MAX]);
    const big = await call(exportRoute.GET, tokens.admin, { path: "/api/settings/ai-apps/activity/export" });
    check(big.text.split("\r\n").length === MCP_ACTIVITY_EXPORT_MAX + 3 && big.text.includes("Only the newest 5,000 rows"), "limited in size, and it says so");

    // ---- The audit log -------------------------------------------------------------------------------------------------
    const audit = (await q(`select action, "entityType", "entityId", "userId", after, metadata from "AuditLog" where "tenantId" = $1`, [tenantId])).rows;
    const has = (action: string, type: string, test: (row: any) => boolean = () => true) => audit.some((row) => row.action === action && row.entityType === type && test(row));
    check(has("UPDATE", "MCP_SETTINGS", (row) => row.userId === admin.id) && has("UPDATE", "MCP_ACCESS", (row) => row.entityId === rep.id && row.after.level === "OFF"), "settings and access");
    check(has("DISCONNECT", "MCP_CONNECTION", (row) => row.userId === rep.id && row.after.reason === "BY_PERSON") && has("DISCONNECT", "MCP_CONNECTION", (row) => row.userId === admin.id && row.after.reason === "BY_ADMIN"), "who closed a connection");
    check(has("EXPORT", "MCP_ACTIVITY", (row) => row.metadata.rows === 3 && row.userId === admin.id), "each file, with its size");

    // ---- Super Admin ---------------------------------------------------------------------------------------------------
    const goodApp = { name: "Smoke app", clientId: "https://ai-smoke.example.com/client.json", clientIdRule: "EXACT", redirectUris: ["https://ai-smoke.example.com/back"], loopback: false, addressRanges: ["203.0.112.0/24"], isActive: true, reason: "Smoke check" };
    const platformRoutes: Array<[string, unknown, Parameters<typeof call>[2]]> = [
      ["overview", platformRoute.GET, {}], ["switch", platformSwitchRoute.POST, { method: "POST", body: { stopped: true, reason: "Smoke check", confirmation: "STOP" } }],
      ["limits", platformLimitsRoute.PUT, { method: "PUT", body: { limits: first.body.ceilings, reason: "Smoke check" } }],
      ["add app", platformAppsRoute.POST, { method: "POST", body: goodApp }], ["edit app", platformAppRoute.PUT, { method: "PUT", body: goodApp, params: { id: "claude" } }],
    ];
    for (const [name, handler, options] of platformRoutes) {
      check((await call(handler, null, options)).status === 401, `platform ${name}: nobody signed in`);
      for (const who of ["admin", "rep", "partner", "foreign", "actingAdmin"] as const) check((await call(handler, tokens[who], options)).status === 403, `platform ${name}: refused for ${who}`);
    }
    const platform = async () => (await call(platformRoute.GET, tokens.platform)).body;
    const seen = await platform();
    check(seen.stopped === false && seen.apps.find((app: any) => app.id === "claude").openConnections >= 0, "the Super Admin sees the switch and the apps");
    const use = seen.workspaces.find((row: any) => row.id === tenantId);
    check(use?.isOn && use.requests > 0 && Object.keys(use).sort().join() === "changes,id,isOn,name,openConnections,recordsRead,requests", "use per workspace: numbers only");
    check(!JSON.stringify(seen).includes(rep.id) && !JSON.stringify(seen).includes(lead) && !/HYPERLINK|smoke\.invalid/.test(JSON.stringify(seen)), "no person and no record");

    // The emergency switch.
    const flip = (body: unknown) => call(platformSwitchRoute.POST, tokens.platform, { method: "POST", body });
    for (const bad of [{ stopped: true, confirmation: "STOP" }, { stopped: true, reason: "abc", confirmation: "STOP" }, { stopped: true, reason: "Smoke check", confirmation: "stop" }, { stopped: true, reason: "Smoke check", confirmation: "STOP", extra: 1 }]) {
      check((await flip(bad)).status === 400, `the switch refuses ${JSON.stringify(bad)}`);
    }
    const working = await connect(rep);
    check((await tool(working.pass, "who_am_i", {})).status === 200, "a working connection");
    check((await flip({ stopped: true, reason: "Smoke check", confirmation: "STOP" })).status === 200, "stopped");
    check((await tool(working.pass, "who_am_i", {})).status !== 200, "refused on the next request");
    check((await call(settingsRoute.GET, tokens.admin)).body.stopped === true && (await call(mineRoute.GET, tokens.rep)).body.stopped === true && (await platform()).stoppedReason === "Smoke check", "each screen says so");
    check(!(await call(settingsRoute.GET, tokens.admin)).text.includes("Smoke check"), "the reason stays with the platform");
    check((await flip({ stopped: true, reason: "Smoke check", confirmation: "STOP" })).status === 409, "already stopped");
    check((await flip({ stopped: false, reason: "Smoke check", confirmation: "START" })).status === 200 && (await tool(working.pass, "who_am_i", {})).status === 200, "started: the same connection works again");

    // Highest limits.
    const ceilings = (body: unknown) => call(platformLimitsRoute.PUT, tokens.platform, { method: "PUT", body });
    const lower = { requestsPerMinute: 50, recordsPerDay: 500, changesPerDay: 50, bulkRecords: 20 };
    for (const limits of [{ ...lower, bulkRecords: 101 }, { ...lower, requestsPerMinute: 0 }, { ...lower, recordsPerDay: 1.5 }, { requestsPerMinute: 50 }, { ...lower, other: 1 }]) check((await ceilings({ limits, reason: "Smoke check" })).status === 400, `limits refused: ${JSON.stringify(limits)}`);
    check((await ceilings({ limits: lower })).status === 400 && (await ceilings({ limits: lower, reason: "Smoke check" })).status === 200, "a reason is needed");
    check((await call(settingsRoute.GET, tokens.admin)).body.ceilings.recordsPerDay === 500 && (await patch(tokens.admin, { limits: { AGENT: { recordsPerDay: 501 } } })).status === 400, "a workspace admin is held to the new limit");

    // The list of apps.
    const add = (change: Record<string, unknown>) => call(platformAppsRoute.POST, tokens.platform, { method: "POST", body: { ...goodApp, ...change } });
    // A few of each kind; every rule is in tests/mcp-app-editor.test.ts (changes are limited to 30 in ten minutes).
    const wrong: Array<Record<string, unknown>> = [
      { clientId: "https://*.example.com/client.json" }, { redirectUris: ["https://ai-smoke.example.com/*"] }, { addressRanges: ["0.0.0.0/0"] }, { name: "claude" }, { reason: "" },
    ];
    for (const change of wrong) {
      const refused = await add(change);
      check([400, 409].includes(refused.status) && refused.body.code === "USER_MESSAGE", `an app with ${JSON.stringify(change)} is refused`);
    }
    check((await add({ name: "Copy", clientId: "https://chatgpt.com/oauth/client.json", redirectUris: ["https://chatgpt.com/x"] })).status === 409, "an identity address is used once");
    check((await q(`select count(*)::int as n from "McpApp"`)).rows[0].n === appsBefore.length, "none of those was saved");
    const added = await add({});
    check(added.status === 200 && added.body.id, "a good one is added");
    addedApps.push(added.body.id);
    const edit = (id: string, body: unknown) => call(platformAppRoute.PUT, tokens.platform, { method: "PUT", body, params: { id } });
    check((await edit(added.body.id, { ...goodApp, name: "Smoke app two", isActive: false })).status === 200 && (await call(settingsRoute.GET, tokens.admin)).body.apps.find((app: any) => app.id === added.body.id)?.isActive === false, "changed and turned off");
    check((await patch(tokens.admin, { allowedAppIds: ["claude", added.body.id] })).status === 400, "a workspace can't tick an app that is off");
    check((await edit(randomUUID(), goodApp)).status === 404, "an app that isn't there");
    const form = (id: string) => { const { id: _id, rangesArePublished: _r, addressRangesReadAt: _a, openConnections: _o, ...rest } = seen.apps.find((app: any) => app.id === id); return { ...rest, reason: "Smoke check" }; };
    check((await edit("claude", { ...form("claude"), clientId: "https://claude.ai/other/" })).status === 409, "an identity address stays while people are connected");
    check((await edit("chatgpt", { ...form("chatgpt"), addressRanges: ["203.0.112.0/24"] })).status === 409, "ranges read from the maker's list can't be typed");
    check((await edit("claude", { ...form("claude"), isActive: false })).status === 200 && (await tool(working.pass, "who_am_i", {})).status !== 200, "an app turned off: its connection is refused on the next request");
    check((await edit("claude", form("claude"))).status === 200 && (await tool(working.pass, "who_am_i", {})).status === 200, "and works again when it is back on");
    const platformAudit = (await q(`select action, reason, before, after from "PlatformAuditLog" where "actorUserId" = $1 order by "occurredAt"`, [superAdmin])).rows;
    for (const action of ["MCP_STOPPED", "MCP_RESUMED", "MCP_LIMIT_CEILINGS_CHANGED", "MCP_APP_ADDED", "MCP_APP_CHANGED"]) check(platformAudit.some((row) => row.action === action && row.reason === "Smoke check"), `${action} is in the platform audit log`);
    check(platformAudit.some((row) => row.action === "MCP_APP_CHANGED" && row.before.isActive === true && row.after.isActive === false), "with before and after");

    // An account that lost its platform membership a moment ago.
    await q(`update "PlatformAdmin" set "isActive" = false where "userId" = $1`, [superAdmin]);
    check([401, 403].includes((await flip({ stopped: true, reason: "Smoke check", confirmation: "STOP" })).status), "a former Super Admin is refused");

    // ---- The module off ------------------------------------------------------------------------------------------------
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]);
    for (const [name, handler, options] of adminRoutes) check((await call(handler, tokens.admin, options)).status === 403, `${name}: refused with the module off`);
    check((await call(mineRoute.GET, tokens.rep)).text === '{"available":false}', "My account offers nothing");
    await q(`delete from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]);
    check((await call(settingsRoute.GET, tokens.admin)).status === 403, "no line for the module means off");
    console.log(`mcp-settings-smoke: ${checks} checks passed`);
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    // The platform's rows are shared with every workspace: put back exactly as they were.
    if (platformBefore) await q(`update "McpPlatformSettings" set "stopped" = $1, "stoppedReason" = $2, "limitCeilings" = $3::jsonb, "updatedBy" = $4, "updatedAt" = $5 where id = 'platform'`, [platformBefore.stopped, platformBefore.stoppedReason, JSON.stringify(platformBefore.limitCeilings), platformBefore.updatedBy, platformBefore.updatedAt]);
    for (const app of appsBefore) {
      await q(`update "McpApp" set "name" = $2, "clientId" = $3, "clientIdRule" = $4, "redirectUris" = $5::jsonb, "loopback" = $6, "addressRanges" = $7::jsonb, "isActive" = $8, "updatedAt" = $9 where id = $1`,
        [app.id, app.name, app.clientId, app.clientIdRule, JSON.stringify(app.redirectUris), app.loopback, JSON.stringify(app.addressRanges), app.isActive, app.updatedAt]);
    }
    await q(`delete from "McpApp" where id = any($1)`, [addedApps]);
    await q(`delete from "UserSession" where "tenantId" = any($1) or "userId" = $2`, [make.tenants, superAdmin]);
    await q(`delete from "PlatformAdmin" where "userId" = $1`, [superAdmin]);
    await q(`delete from "User" where id = $1`, [superAdmin]);
    await make.cleanUp();
    const appsAfter = (await q(`select to_jsonb(a) as row from "McpApp" a order by id`)).rows.map((row) => row.row);
    assert.deepEqual(appsAfter, appsBefore, "the list of apps is as it was");
    assert.deepEqual((await q(`select to_jsonb(p) as row from "McpPlatformSettings" p`)).rows[0]?.row, platformBefore, "the platform's settings too");
    await pool.end();
  }
}

main().then(() => process.exit(0), () => process.exit(1));
