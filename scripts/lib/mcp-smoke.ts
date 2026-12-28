import { createHash, randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { createRequire } from "module";
import { getPool } from "../../src/lib/db/pool";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { MCP_DEFAULT_CEILINGS } from "../../src/lib/mcp/limits";
import { answerAllowScreen } from "../../src/lib/server/mcp/allow-screen";
import { mcpAddress, mcpIssuer } from "../../src/lib/server/mcp/address";
import { setMcpUserAccess, updateMcpWorkspaceSettings } from "../../src/lib/server/mcp/settings";
import { answerMcp } from "../../src/lib/server/mcp/http";
import { answerToken } from "../../src/lib/server/mcp/oauth-http";
import { serveMcp } from "../../src/lib/server/mcp/server";

// Shared by the MCP smokes: temporary workspaces, and an AI app that talks to the CRM only through the same
// requests Claude sends. Local databases only.

const require = createRequire(import.meta.url);
export const CLAUDE = "https://claude.ai/oauth/some-client";
export const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const CLAUDE_IP = "160.79.104.10";
export type Person = { id: string; tenantId: string; roleId: string };

export function localPool() {
  const d = require("../db-utils.js");
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  return getPool();
}

export const as = <T>(person: Person, run: () => Promise<T>) => runWithTenantContext({ tenantId: person.tenantId, userId: person.id, roleId: person.roleId }, run);

export function mcpFixtures(q: (sql: string, args?: unknown[]) => Promise<{ rows: any[] }>) {
  const tenants: string[] = [];
  const kinds = new Map<string, { objects: Record<string, string>; opportunityType: string; stages: string[]; activityType: string }>();
  const workspace = async (name = "MCP smoke") => {
    const id = randomUUID();
    tenants.push(id);
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'MCP', 'ENABLED')`, [randomUUID(), id]);
    const objects: Record<string, string> = {};
    for (const name of ["lead", "opportunity", "activity"]) {
      objects[name] = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[name], id, name]);
    }
    const [opportunityType, activityType, first, second] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [opportunityType, id, objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $3, $4, 'Applied', 1, false, now()), ($2, $3, $4, 'Enrolled', 2, true, now())`, [first, second, id, opportunityType]);
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Follow up', now())`, [activityType, id, objects.activity]);
    kinds.set(id, { objects, opportunityType, stages: [first, second], activityType });
    return id;
  };
  const person = async (tenantId: string, label: string, permissions: Record<string, unknown>): Promise<Person> => {
    const id = randomUUID();
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `MCP ${label} ${roleId.slice(0, 6)}`, JSON.stringify(permissions)]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `mcp.${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, roleId]);
    return { id, tenantId, roleId };
  };
  const admin = (tenantId: string) => person(tenantId, "admin", { recordAccess: "ALL", modules: { admin: "full" } });
  const open = async (by: Person, users: Person[], level = "READ", settings: Record<string, unknown> = {}) => {
    await as(by, () => updateMcpWorkspaceSettings(by, { acceptNotice: true, allowedAppIds: ["claude"], limits: { PERSON: { requestsPerMinute: MCP_DEFAULT_CEILINGS.requestsPerMinute } }, ...settings }));
    if (users.length) await as(by, () => setMcpUserAccess(by, { userIds: users.map((user) => user.id), level }));
  };
  const of = (tenantId: string) => kinds.get(tenantId)!;
  const lead = async (owner: Person, name: string, phone: string | null = null, email: string | null = null, more: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { id: randomUUID(), tenantId: owner.tenantId, objectId: of(owner.tenantId).objects.lead, name, phone, email, ownerId: owner.id, updatedAt: new Date(), ...more };
    const columns = Object.keys(row);
    await q(`insert into "Lead" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(row));
    return row.id as string;
  };
  const opportunity = async (owner: Person, leadId: string, title: string, more: { stage?: number; amount?: number } = {}) => {
    const id = randomUUID();
    const kind = of(owner.tenantId);
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`, [id, owner.tenantId, kind.objects.opportunity, leadId, kind.opportunityType, kind.stages[more.stage ?? 0], title, more.amount ?? null, owner.id]);
    return id;
  };
  const activity = async (by: Person, leadId: string | null, notes: string, opportunityId: string | null = null) => {
    const id = randomUUID();
    const kind = of(by.tenantId);
    await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", notes, "leadId", "opportunityId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now())`, [id, by.tenantId, kind.objects.activity, kind.activityType, notes, leadId, opportunityId, by.id]);
    return id;
  };
  const task = async (owner: Person, title: string, leadId: string | null = null, dueAt: Date | null = null) => {
    const id = randomUUID();
    await q(`insert into "Task" (id, "tenantId", title, "ownerId", "leadId", "dueAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [id, owner.tenantId, title, owner.id, leadId, dueAt]);
    return id;
  };
  const cleanUp = async () => {
    // Children first; the workspace's own row takes the MCP tables with it.
    for (const table of ["ImportJob", "ReportSchedule", "DashboardWidget", "UserSession", "Notification", "Task", "Activity", "Opportunity", "Lead", "ActivityType", "StageDefinition", "OpportunityType", "ObjectDefinition", "AuditLog", "TenantModuleEntitlement"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [tenants]);
    await q(`update "User" set "permissionTemplateId" = null where "tenantId" = any($1)`, [tenants]);
    await q(`delete from "PermissionTemplate" where "tenantId" = any($1)`, [tenants]);
    await q(`delete from "User" where "tenantId" = any($1)`, [tenants]);
    await q(`delete from "Role" where "tenantId" = any($1)`, [tenants]);
    await q(`delete from "Tenant" where id = any($1)`, [tenants]);
  };
  return { tenants, workspace, person, admin, open, of, lead, opportunity, activity, task, cleanUp };
}

/** The address an AI app opens in the browser, as its query. */
export function signInQuery(verifier: string, change: Record<string, string> = {}) {
  return new URLSearchParams({ client_id: CLAUDE, redirect_uri: CALLBACK, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: mcpAddress(), state: "s1", ...change });
}

const from = (headers: Record<string, string> = {}) => ({ host: new URL(mcpAddress()).host, "x-forwarded-for": CLAUDE_IP, ...headers });

export function tokenRequest(form: Record<string, string> | string, headers: Record<string, string> = {}) {
  return answerToken(new Request(`${mcpIssuer()}/oauth/token`, { method: "POST", headers: from({ "content-type": "application/x-www-form-urlencoded", ...headers }), body: typeof form === "string" ? form : new URLSearchParams(form).toString() }));
}

/** Allow, then a pass: the whole sign-in of one person, from a browser that is signed in to the CRM. */
export async function connect(who: Person) {
  const verifier = randomBytes(32).toString("base64url");
  const sessionId = randomUUID();
  await getPool().query(`insert into "UserSession" (id, "tenantId", "userId", "expiresAt") values ($1, $2, $3, now() + interval '1 day')`, [sessionId, who.tenantId, who.id]);
  const screen = await as(who, () => answerAllowScreen({ ...who, sessionId }, signInQuery(verifier), true));
  assert.ok(screen.state === "GO_BACK", JSON.stringify(screen));
  const back = new URL(screen.backTo);
  const code = back.searchParams.get("code");
  assert.ok(code, "a code came back");
  const answer = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: CLAUDE, resource: mcpAddress() });
  assert.equal(answer.status, 200);
  const passes = await answer.json();
  return { back, pass: passes.access_token as string, renew: passes.refresh_token as string, passes, code };
}

export function mcpRequest(pass: string | null, body: unknown, headers: Record<string, string> = {}, method = "POST") {
  return answerMcp(new Request(mcpAddress(), {
    method,
    headers: from({ "content-type": "application/json", accept: "application/json, text/event-stream", ...(pass ? { authorization: `Bearer ${pass}` } : {}), ...headers }),
    ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  }), serveMcp);
}

/** The answer to one call: plain JSON, or the short event stream apps on an older version get. */
export async function answerOf(response: Response) {
  const text = await response.text();
  const line = text.split("\n").find((entry) => entry.startsWith("data: {"));
  return JSON.parse(line ? line.slice(6) : text);
}

const VERSION = "2026-07-28";
/** One call the way an app on the current version of the standard sends it. */
export async function rpc(pass: string, method: string, params: Record<string, unknown> = {}) {
  const response = await mcpRequest(pass, {
    jsonrpc: "2.0", id: 1, method,
    params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientInfo": { name: "smoke", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } },
  }, { "mcp-protocol-version": VERSION, "mcp-method": method, ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, json: text ? JSON.parse(text) : null };
}

/** Uses one tool. `data` is the parsed answer, or null when the tool refused. */
export async function tool(pass: string, name: string, args: Record<string, unknown> = {}) {
  const answer = await rpc(pass, "tools/call", { name, arguments: args });
  const text: string = answer.json?.result?.content?.[0]?.text ?? "";
  const ok = !!answer.json?.result && !answer.json.result.isError;
  return { ok, text, data: ok ? JSON.parse(text) : null, status: answer.status, raw: answer.text };
}
