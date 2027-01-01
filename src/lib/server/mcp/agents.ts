import { randomUUID } from "crypto";
import { z } from "zod";
import { jsonbParam, query, queryOne, queryOneAsSystem } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { AGENT_DAYS, AGENT_KEY_OVERLAP_HOURS, agentState, type AgentRecords, type AgentState } from "@/lib/mcp/agents";
import { effectiveMcpLimits, type McpLimits } from "@/lib/mcp/limits";
import { effectiveModuleLevels, type ModuleLevel } from "@/lib/module-access";
import { MCP_MODULE_KEY } from "@/lib/module-availability";
import { getActingUserById } from "@/lib/server/acting-user";
import { createAuditLog } from "@/lib/server/crm";
import { getEffectiveModuleStates, isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { isNetworkAllowedForWorkspace } from "@/lib/server/workspace-networks";
import { accountRefusal, type McpCaller } from "@/lib/server/mcp/access";
import { McpRefusedError } from "@/lib/server/mcp/refused";
import { fingerprintOf, newMcpSecret } from "@/lib/server/mcp/secrets";
import { getMcpCeilings, getMcpWorkspaceSettings, isMcpStopped, McpSettingsError, readMcpLimits } from "@/lib/server/mcp/settings";
import { MCP_MODULES } from "@/mcp/registry";
import { requestOf, type McpTool } from "@/mcp/types";

// Automated agents (decision 7): a program that uses the CRM by itself, with a key of its own. An agent
// starts with nothing: whose records, which tools, contact details and an end date are all set by a
// workspace admin. It is never an admin, and never gets more because of who looks after it.

type Admin = { id: string; tenantId: string; roleId?: string | null };
type Person = { id: string; name: string | null } | null;

/** Enough for real use, few enough that an admin can still look after them. */
export const MAX_AGENTS = 50;

const agentTools = MCP_MODULES.flatMap((entry) => entry.tools.filter((tool) => tool.callers.includes("AGENT")).map((tool) => ({ group: entry.label, tool })));
const byName = new Map(agentTools.map(({ tool }) => [tool.name, tool]));
// Every agent may ask what it may do; one that makes requests may see what became of them. Not on the list to tick.
const WHO = "who_am_i";
const MY_REQUESTS = "my_requests";

/** The tools an admin can tick, for the parts of the CRM this workspace has. */
export async function toolsForAgents(tenantId: string) {
  const { states } = await getEffectiveModuleStates(tenantId);
  return agentTools
    .filter(({ tool }) => tool.name !== WHO && tool.name !== MY_REQUESTS && (tool.workspaceModules ?? []).every((key) => states[key] === true))
    .map(({ group, tool }) => ({ name: tool.name, title: tool.title, level: tool.level, group }));
}

// ---- Who an agent is --------------------------------------------------------------------------------------

type AgentRow = {
  id: string; tenantId: string; name: string; responsibleUserId: string; confirmerUserId: string | null; recordAccess: AgentRecords; scopeUserId: string | null;
  permissionTemplateId: string | null; tools: string[]; showContacts: boolean; limits: unknown; isActive: boolean; expiresAt: string | Date; lastUsedAt: string | Date | null;
};
const ROW = `g.id, g."tenantId", g."name", g."responsibleUserId", g."confirmerUserId", g."recordAccess", g."scopeUserId", g."permissionTemplateId", g."tools", g."showContacts", g."limits", g."isActive", g."expiresAt", g."lastUsedAt"`;

const RANK: Record<ModuleLevel, number> = { none: 0, read: 1, write: 2, full: 3 };

/**
 * The role an agent works with. The ticked tools are the gate; this is the wall behind it: parts of the CRM
 * no agent tool is about are closed, nothing is at "full" (which deletes), and an agent without a tool that
 * changes anything can't change anything. A permission template can only take away.
 */
function agentRole(tools: readonly McpTool[], recordAccess: AgentRecords, template: { permissions?: any } | null) {
  const records: ModuleLevel = tools.some((tool) => tool.level !== "read") ? "write" : "read";
  const modules: Record<string, ModuleLevel> = {
    leads: records, opportunities: records, activities: records, tasks: records, reports: "read",
    views: "none", dashboard: "none", forms: "none", automations: "none", payouts: "none", partners: "none", admin: "none", integrations: "none", voiceBots: "none", internalTickets: "none", portals: "none",
  };
  const allowed = effectiveModuleLevels({ role: { permissions: { modules: template?.permissions?.modules } } });
  for (const [key, level] of Object.entries(allowed)) {
    if (key in modules && RANK[level] < RANK[modules[key]!]) modules[key] = level;
  }
  // Applications have rights instead of a level: the ones its tools need. Never "manage", which reviews
  // documents and closes applications.
  const rights = allowed.applications === "none" ? [] : tools.flatMap((tool) => ("applications" in tool.permission ? ["read", tool.permission.applications] : []));
  return { id: null, name: "AI agent", permissions: { recordAccess, modules: { ...modules, applications: Object.fromEntries(rights.map((right) => [right, true])) } } };
}

/** Everything about an agent that has to be true now. Read again on every request and when a request is confirmed. */
async function agentCaller(row: AgentRow, stage: { at: "REQUEST"; ip: string | null } | { at: "CONFIRM" }): Promise<McpCaller> {
  const { tenantId } = row;
  if (!row.isActive || new Date(row.expiresAt).getTime() <= Date.now()) throw new McpRefusedError("AGENT_OFF");
  // It works as the person whose records it was given, so that every part of the CRM, however it looks at
  // "whose", comes to the same records. With all records that is the person who answers for it.
  const actingId = row.recordAccess === "ALL" ? row.responsibleUserId : row.scopeUserId;
  if (!actingId) throw new McpRefusedError("AGENT_OFF");
  const [person, responsible] = await Promise.all([getActingUserById(actingId), row.responsibleUserId === actingId ? null : getActingUserById(row.responsibleUserId)]);
  const gone = (user: Awaited<ReturnType<typeof getActingUserById>>) => {
    const refusal = accountRefusal(user, tenantId);
    return refusal === "SIGN_IN" || refusal === "NOT_FOR_YOU";
  };
  if (!person || gone(person) || (row.responsibleUserId !== actingId && gone(responsible))) throw new McpRefusedError("AGENT_OFF");

  return runWithTenantContext({ tenantId, userId: person.id, roleId: null }, async () => {
    if (await isMcpStopped()) throw new McpRefusedError("STOPPED");
    if (!(await isModuleEnabledForTenant(tenantId, MCP_MODULE_KEY))) throw new McpRefusedError("MODULE_OFF");
    if (stage.at === "REQUEST" && !(await isNetworkAllowedForWorkspace(tenantId, stage.ip, { isPartner: false }))) throw new McpRefusedError("NETWORK");
    const [settings, ceilings, template] = await Promise.all([
      getMcpWorkspaceSettings(tenantId), getMcpCeilings(),
      row.permissionTemplateId ? queryOne<{ id: string; permissions: any }>(`select id, permissions from "PermissionTemplate" where "tenantId" = $1 and id::text = $2 and "isActive"`, [tenantId, row.permissionTemplateId]) : null,
    ]);
    // A template that was deleted or switched off hid something: without it the agent would see more.
    if (row.permissionTemplateId && !template) throw new McpRefusedError("AGENT_OFF");
    const tools = row.tools.flatMap((name) => byName.get(name) ?? []);
    const asksPeople = tools.some((tool) => !!requestOf(tool));
    const changes = tools.some((tool) => tool.level !== "read");
    const user = {
      id: person.id, tenantId, name: person.name, email: person.email, phone: null, roleId: null, teamId: person.teamId,
      // Set for all three levels: it also keeps the reporting line out (record-scope.ts), so an agent for
      // one person's records doesn't get those of the people who report to them.
      recordScopeActorId: person.id, hasReports: false,
      role: agentRole(tools, row.recordAccess, template),
      // Its hidden fields, opportunity types and actions. Not its module levels: those could give more.
      permissionTemplates: template ? [{ id: template.id, permissions: { fieldPermissions: template.permissions?.fieldPermissions, actions: template.permissions?.actions } }] : [],
      permissionTemplateId: null, isTenantAdmin: false, isPlatformAdmin: false, platformAdminId: null, isPartner: false,
      features: person.features, moduleEntitlements: person.moduleEntitlements, moduleAvailability: person.moduleAvailability,
      tenantName: person.tenantName, tenantStatus: person.tenantStatus, tenantEnvironment: person.tenantEnvironment, maintenanceActive: person.maintenanceActive, maintenanceMessage: person.maintenanceMessage,
      mfaEnabled: false, status: "ACTIVE", deletedAt: null, mustChangePassword: false,
      changeSource: { kind: "AI_AGENT" as const, id: row.id, label: row.name },
    };
    const confirmer = row.confirmerUserId && row.confirmerUserId !== row.responsibleUserId ? await getActingUserById(row.confirmerUserId) : null;
    return {
      kind: "AGENT", tenantId, connectionId: null, agentId: row.id, appId: null, appName: row.name,
      user: user as unknown as McpCaller["user"],
      canChange: settings.changesEnabled && changes,
      showContacts: settings.showContacts && row.showContacts,
      limits: effectiveMcpLimits("AGENT", { ceilings, workspace: settings.limits, own: row.limits }),
      tools: [WHO, ...(asksPeople ? [MY_REQUESTS] : []), ...tools.map((tool) => tool.name)],
      who: `agent:${row.id}`,
      confirmerUserId: confirmer && !gone(confirmer) ? confirmer.id : row.responsibleUserId,
    };
  });
}

/** Who is calling, from an agent's key. */
export async function resolveMcpAgent(key: string, ip: string | null): Promise<McpCaller> {
  const hash = fingerprintOf("agent", key);
  // Before the workspace is known: the key is what tells us.
  const row = hash && await queryOneAsSystem<AgentRow>(
    `select ${ROW} from "McpAgent" g where g."keyHash" = $1 or (g."previousKeyHash" = $1 and g."previousKeyUntil" > now())`, [hash]);
  if (!row) throw new McpRefusedError("AGENT_KEY");
  const caller = await agentCaller(row, { at: "REQUEST", ip });
  if (!row.lastUsedAt || Date.now() - new Date(row.lastUsedAt).getTime() >= 60_000) {
    await withTransaction({ id: caller.user.id, tenantId: row.tenantId }, (tx) => tx.query(`update "McpAgent" set "lastUsedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, row.id]));
  }
  return caller;
}

/** The agent behind an AI request, when a person confirms it. That person is in the CRM: no network check. */
export async function callerOfAgent(tenantId: string, agentId: string): Promise<McpCaller> {
  const row = await queryOne<AgentRow>(`select ${ROW} from "McpAgent" g where g."tenantId" = $1 and g.id = $2`, [tenantId, agentId]);
  if (!row) throw new McpRefusedError("AGENT_OFF");
  return agentCaller(row, { at: "CONFIRM" });
}

// ---- What an admin does with them ------------------------------------------------------------------------

export type AgentView = {
  id: string; name: string; state: AgentState; responsible: Person; confirmer: Person; records: AgentRecords; recordsOf: Person; template: Person;
  tools: string[]; showContacts: boolean; limits: Partial<McpLimits>; expiresAt: string; lastUsedAt: string | null; createdAt: string; previousKeyUntil: string | null;
};

// The same people who may answer for an agent: active, of this workspace, no partner, no Super Admin.
const usable = (alias: string) => `(${alias}.id is not null and ${alias}."deletedAt" is null and coalesce(${alias}.status, 'ACTIVE') = 'ACTIVE'
  and not exists (select 1 from "Role" r where r.id = ${alias}."roleId" and coalesce(r.permissions ->> 'isPartnerRole', 'false') = 'true')
  and not exists (select 1 from "PlatformAdmin" p where p."userId" = ${alias}.id and p."isActive"))`;

const LIST_SQL = `select ${ROW}, g."createdAt", case when g."previousKeyUntil" > now() then g."previousKeyUntil" end as "previousKeyUntil",
    who.name as "responsibleName", yes.name as "confirmerName", whose.name as "scopeName", t.name as "templateName",
    ${usable("who")} as "responsibleOk", (g."recordAccess" = 'ALL' or ${usable("whose")}) as "scopeOk", (g."permissionTemplateId" is null or t.id is not null) as "templateOk"
  from "McpAgent" g
  left join "User" who on who.id = g."responsibleUserId" and who."tenantId" = g."tenantId"
  left join "User" yes on yes.id = g."confirmerUserId" and yes."tenantId" = g."tenantId"
  left join "User" whose on whose.id = g."scopeUserId" and whose."tenantId" = g."tenantId"
  left join "PermissionTemplate" t on t.id::text = g."permissionTemplateId" and t."tenantId" = g."tenantId" and t."isActive"
 where g."tenantId" = $1`;

const iso = (value: string | Date) => new Date(value).toISOString();
const person = (id: string | null, name: string | null): Person => (id ? { id, name } : null);

function toView(row: any): AgentView {
  return {
    id: row.id, name: row.name,
    state: agentState({ isActive: row.isActive, expiresAt: iso(row.expiresAt), responsibleOk: row.responsibleOk, scopeOk: row.scopeOk, templateOk: row.templateOk }),
    responsible: person(row.responsibleUserId, row.responsibleName), confirmer: person(row.confirmerUserId, row.confirmerName),
    records: row.recordAccess, recordsOf: person(row.scopeUserId, row.scopeName), template: person(row.permissionTemplateId, row.templateName),
    tools: row.tools, showContacts: row.showContacts, limits: row.limits, expiresAt: iso(row.expiresAt), lastUsedAt: row.lastUsedAt ? iso(row.lastUsedAt) : null,
    createdAt: iso(row.createdAt), previousKeyUntil: row.previousKeyUntil ? iso(row.previousKeyUntil) : null,
  };
}

export async function listAgents(tenantId: string): Promise<AgentView[]> {
  return (await query<any>(`${LIST_SQL} order by g."isActive" desc, lower(g."name"), g.id`, [tenantId])).map(toView);
}

async function getAgent(tenantId: string, id: string) {
  const row = await queryOne<any>(`${LIST_SQL} and g.id = $2`, [tenantId, id]);
  if (!row) throw new McpSettingsError("This agent isn't there any more.");
  return toView(row);
}

const id = z.string().min(1).max(64);
const agentInput = z.strictObject({
  name: z.string().trim().min(2).max(80), responsibleId: id, confirmerId: id.nullable(), records: z.enum(["OWN", "TEAM", "ALL"]), recordsOfId: id.nullable(),
  templateId: id.nullable(), tools: z.array(z.string().max(100)).min(1).max(200), showContacts: z.boolean(), limits: z.record(z.string(), z.number()),
});
type AgentInput = z.output<typeof agentInput>;

const PROBLEMS: Record<string, string> = {
  name: "Give the agent a name of 2 to 80 letters.", responsibleId: "Choose who looks after this agent.", tools: "Tick at least one thing the agent may do.",
  records: "Choose which records the agent works with.", limits: "Limits must be whole numbers.",
};

function readInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new McpSettingsError(PROBLEMS[String(parsed.error.issues[0]?.path[0] ?? "")] ?? "The agent couldn't be read. Try again.");
}

/** Everything a saved agent points at has to exist in this workspace and be allowed now. */
async function checkInput(tenantId: string, input: AgentInput, before: AgentView | null) {
  const people = [input.responsibleId, input.confirmerId, input.records === "ALL" ? null : input.recordsOfId].filter((value): value is string => !!value);
  if (input.records !== "ALL" && !input.recordsOfId) throw new McpSettingsError("Choose whose records the agent works with.");
  const found = await query<{ id: string; teamId: string | null }>(`select u.id, u."teamId" from "User" u where u."tenantId" = $1 and u.id = any($2::text[]) and ${usable("u")}`, [tenantId, [...new Set(people)]]);
  const known = new Map(found.map((row) => [row.id, row]));
  if (!people.every((value) => known.has(value))) throw new McpSettingsError("Choose people who are active in this workspace. Partners can't be chosen.");
  if (input.records === "TEAM" && !known.get(input.recordsOfId!)?.teamId) throw new McpSettingsError("That person isn't in a team. Choose someone who is, or only their own records.");
  if (input.templateId && !(await queryOne(`select 1 as ok from "PermissionTemplate" where "tenantId" = $1 and id::text = $2 and "isActive"`, [tenantId, input.templateId]))) throw new McpSettingsError("That permission template isn't there any more. Choose another.");
  const offered = new Set((await toolsForAgents(tenantId)).map((tool) => tool.name));
  // One it already had stays when its part of the CRM is switched off for a while: it isn't offered then.
  if (!input.tools.every((name) => offered.has(name) || (byName.has(name) && before?.tools.includes(name)))) throw new McpSettingsError("Something ticked isn't available any more. Load the page again.");
  if (!(await getMcpWorkspaceSettings(tenantId)).noticeAcceptedAt) throw new McpSettingsError("Read and accept the notice about AI apps first.");
  return { ...input, tools: agentTools.map(({ tool }) => tool.name).filter((name) => input.tools.includes(name)), limits: readMcpLimits(input.limits, await getMcpCeilings()) };
}

/** What the audit log keeps: everything an admin sees, and nothing of the key. */
const forAudit = ({ id: _id, state: _state, lastUsedAt: _used, createdAt: _created, ...rest }: AgentView) => rest;

const nameTaken = (error: unknown) => (error as { code?: string })?.code === "23505" && String((error as { constraint?: string }).constraint ?? "").includes("name");
async function saving<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (nameTaken(error)) throw new McpSettingsError("Another agent has this name. Choose a different one.");
    throw error;
  }
}

/** A new agent, and its key: the only time the key is readable. */
export async function createAgent(admin: Admin, body: unknown): Promise<{ agent: AgentView; key: string }> {
  const { tenantId } = admin;
  const input = await checkInput(tenantId, readInput(agentInput, body), null);
  const key = newMcpSecret("agent");
  const agentId = randomUUID();
  await saving(() => withTransaction(admin, async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`mcp-agents:${tenantId}`]);
    if ((await tx.query<{ n: number }>(`select count(*)::int as n from "McpAgent" where "tenantId" = $1`, [tenantId])).rows[0]!.n >= MAX_AGENTS) throw new McpSettingsError(`A workspace can have ${MAX_AGENTS} agents. Use one that is switched off again.`);
    await tx.query(
      `insert into "McpAgent" (id, "tenantId", "name", "keyHash", "responsibleUserId", "confirmerUserId", "recordAccess", "scopeUserId", "permissionTemplateId", "tools", "showContacts", "limits", "expiresAt", "createdBy")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::jsonb, now() + make_interval(days => $13), $14)`,
      [agentId, tenantId, input.name, key.hash, input.responsibleId, input.confirmerId, input.records, input.records === "ALL" ? null : input.recordsOfId, input.templateId, jsonbParam(input.tools), input.showContacts, jsonbParam(input.limits), AGENT_DAYS, admin.id]);
    const made = toView((await tx.query(`${LIST_SQL} and g.id = $2`, [tenantId, agentId])).rows[0]);
    await createAuditLog(admin as any, "CREATE", "MCP_AGENT", agentId, null, forAudit(made), null, tx as any);
  }));
  return { agent: await getAgent(tenantId, agentId), key: key.value };
}

type Change = { set: string; values: unknown[] };
async function change(admin: Admin, agentId: string, action: string, build: (before: AgentView) => Promise<Change>) {
  const { tenantId } = admin;
  const before = await getAgent(tenantId, agentId);
  const { set, values } = await build(before);
  await saving(() => withTransaction(admin, async (tx) => {
    const locked = (await tx.query(`select id from "McpAgent" where "tenantId" = $1 and id = $2 for update`, [tenantId, agentId])).rows[0];
    if (!locked) throw new McpSettingsError("This agent isn't there any more.");
    const was = toView((await tx.query(`${LIST_SQL} and g.id = $2`, [tenantId, agentId])).rows[0]);
    await tx.query(`update "McpAgent" set ${set}, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, agentId, ...values]);
    const now = toView((await tx.query(`${LIST_SQL} and g.id = $2`, [tenantId, agentId])).rows[0]);
    await createAuditLog(admin as any, action, "MCP_AGENT", agentId, forAudit(was), forAudit(now), null, tx as any);
  }));
  return getAgent(tenantId, agentId);
}

/** Saves the form: always the whole of it, so that nothing is left at a value the admin didn't see. */
export async function updateAgent(admin: Admin, agentId: string, body: unknown) {
  const read = readInput(agentInput, body);
  return change(admin, agentId, "UPDATE", async (before) => {
    const input = await checkInput(admin.tenantId, read, before);
    return {
      set: `"name" = $3, "responsibleUserId" = $4, "confirmerUserId" = $5, "recordAccess" = $6, "scopeUserId" = $7, "permissionTemplateId" = $8, "tools" = $9::jsonb, "showContacts" = $10, "limits" = $11::jsonb`,
      values: [input.name, input.responsibleId, input.confirmerId, input.records, input.records === "ALL" ? null : input.recordsOfId, input.templateId, jsonbParam(input.tools), input.showContacts, jsonbParam(input.limits)],
    };
  });
}

/** The off button. Works at once: every request reads it. */
export const switchAgent = (admin: Admin, agentId: string, isActive: boolean) =>
  change(admin, agentId, "UPDATE", async () => ({ set: `"isActive" = $3`, values: [isActive] }));

/** Another 90 days from today. */
export const renewAgent = (admin: Admin, agentId: string) =>
  change(admin, agentId, "UPDATE", async () => ({ set: `"expiresAt" = now() + make_interval(days => $3)`, values: [AGENT_DAYS] }));

/** A new key. The old one stops at once, or keeps working for a day so that the program can be changed first. */
export async function replaceAgentKey(admin: Admin, agentId: string, keepOld: boolean): Promise<{ agent: AgentView; key: string }> {
  const key = newMcpSecret("agent");
  const agent = await change(admin, agentId, "ROTATE_KEY", async () => ({
    set: `"previousKeyHash" = case when $4 then "keyHash" end, "previousKeyUntil" = case when $4 then now() + make_interval(hours => $5) end, "keyHash" = $3`,
    values: [key.hash, keepOld, AGENT_KEY_OVERLAP_HOURS],
  }));
  return { agent, key: key.value };
}

/** What the form offers: templates and tools of this workspace. (People come from the CRM's own list.) */
export async function agentChoices(tenantId: string) {
  const [templates, tools] = await Promise.all([
    query<{ id: string; name: string }>(`select id, name from "PermissionTemplate" where "tenantId" = $1 and "isActive" order by name, id`, [tenantId]),
    toolsForAgents(tenantId),
  ]);
  return { templates, tools };
}
