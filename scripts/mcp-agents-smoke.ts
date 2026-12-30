/**
 * Local-only real-database check of the automated agents (26 Dec 2026, docs/crm/modules/mcp.md, decision 7):
 * an agent has exactly what an admin gave it and nothing more, stops when it should, and its key is shown
 * once. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-agents-smoke.ts
 */
import { randomUUID } from "crypto";
import Redis from "ioredis";
import assert from "node:assert/strict";
import * as agentsRoute from "../src/app/api/settings/ai-apps/agents/route";
import * as agentRoute from "../src/app/api/settings/ai-apps/agents/[id]/route";
import * as keyRoute from "../src/app/api/settings/ai-apps/agents/[id]/key/route";
import * as requestsRoute from "../src/app/api/ai-requests/route";
import * as requestRoute from "../src/app/api/ai-requests/[id]/route";
import * as confirmRoute from "../src/app/api/ai-requests/[id]/confirm/route";
import * as rejectRoute from "../src/app/api/ai-requests/[id]/reject/route";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { signAuthToken } from "../src/lib/server/auth";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { createUserSession } from "../src/lib/server/sessions";
import { forgetWorkspaceNetworkPolicy } from "../src/lib/server/workspace-networks";
import { MCP_TOOLS } from "../src/mcp/registry";
import { as, connect, localPool, mcpFixtures, mcpRequest, rpc, tool, type Person } from "./lib/mcp-smoke";

const PHONE = "+919822233344";
const EMAIL = "meera@smoke.invalid";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const tokenFor = async (who: Person, more: Record<string, unknown> = {}) => {
    const session = await createUserSession({ userId: who.id, tenantId: who.tenantId, userAgent: "mcp-agents-smoke", ipAddress: "127.0.0.1" } as any);
    return signAuthToken({ sub: who.id, tenantId: who.tenantId, sid: session.id, ...more } as any, { expiresIn: "1h" });
  };
  const call = (handler: unknown, token: string, options: { method?: string; path?: string; body?: unknown; id?: string } = {}) =>
    runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async () => {
      const response = await (handler as (request: Request, context: any) => Promise<Response>)(new Request(`http://localhost${options.path ?? "/api/settings/ai-apps/agents"}`, {
        method: options.method ?? "GET", headers: { "content-type": "application/json", "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${token}` },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      }), { params: Promise.resolve({ id: options.id ?? "" }) });
      const text = await response.text();
      return { status: response.status, text, body: text ? JSON.parse(text) : null, headers: response.headers };
    });

  try {
    const tenantId = await make.workspace("MCP smoke agents");
    const other = await make.workspace("MCP smoke agents other");
    const admin = await make.admin(tenantId);
    const otherAdmin = await make.admin(other);
    const manager = await make.person(tenantId, "manager", { recordAccess: "ALL", modules: { leads: "write", opportunities: "write" } });
    const asha = await make.person(tenantId, "asha", { recordAccess: "OWN" });
    const below = await make.person(tenantId, "below", { recordAccess: "OWN" });
    const mate = await make.person(tenantId, "mate", { recordAccess: "OWN" });
    const partner = await make.person(tenantId, "partner", { isPartnerRole: true });
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'DISABLED')`, [randomUUID(), tenantId]);
    const team = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name, "updatedAt") values ($1, $2, 'Smoke team', now())`, [team, tenantId]);
    await q(`update "User" set "teamId" = $2 where id = any($1)`, [[asha.id, mate.id], team]);
    await q(`update "User" set "managerId" = $2 where id = $1`, [below.id, asha.id]);
    const leads = {
      asha: await make.lead(asha, "Meera of Asha", PHONE, EMAIL, { company: "Hidden Company" }), below: await make.lead(below, "Lead of below"), mate: await make.lead(mate, "Lead of mate"),
      manager: await make.lead(manager, "Lead of manager"), foreign: await make.lead(otherAdmin, "Foreign lead"),
    };
    await make.open(admin, [], "READ", { limits: { AGENT: { requestsPerMinute: 120 } } });
    await make.open(otherAdmin, [], "READ");
    const tokens = { admin: await tokenFor(admin), manager: await tokenFor(manager), asha: await tokenFor(asha), partner: await tokenFor(partner), foreign: await tokenFor(otherAdmin), acting: await tokenFor(admin, { isImpersonating: true, impersonatedBy: randomUUID() }) };

    const READS = ["list_leads", "get_lead", "search", "list_tasks", "list_users"];
    const form = (more: Record<string, unknown> = {}) => ({ name: `Agent ${randomUUID().slice(0, 8)}`, responsibleId: manager.id, confirmerId: null, records: "ALL", recordsOfId: null, templateId: null, tools: READS, showContacts: false, limits: {}, ...more });
    const create = (body: unknown, token = tokens.admin) => call(agentsRoute.POST, token, { method: "POST", body });
    const made = async (more: Record<string, unknown> = {}) => {
      const answer = await create(form(more));
      assert.equal(answer.status, 200, answer.text);
      return { id: answer.body.agent.id as string, key: answer.body.key as string, body: answer.body, input: form({ ...more, name: answer.body.agent.name }) };
    };
    const put = (id: string, body: unknown, token = tokens.admin) => call(agentRoute.PUT, token, { method: "PUT", id, body });
    const patch = (id: string, body: unknown, token = tokens.admin) => call(agentRoute.PATCH, token, { method: "PATCH", id, body });
    const namesOf = async (key: string) => ((await tool(key, "list_leads")).data?.leads ?? []).map((lead: any) => lead.id).sort();
    const works = async (key: string) => (await tool(key, "who_am_i")).ok;
    const status = async (key: string) => (await rpc(key, "tools/list")).status;

    // ---- Who may set them up -----------------------------------------------------------------------------
    for (const [who, token] of [["a manager", tokens.manager], ["a user", tokens.asha], ["a partner", tokens.partner]] as const) {
      check((await call(agentsRoute.GET, token)).status === 403, `${who} can't list agents`);
      check((await create(form(), token)).status === 403, `${who} can't create an agent`);
    }
    check([401, 403].includes((await create(form(), tokens.acting)).status), "nobody creates an agent while acting as someone");
    const agent = await made();
    const list = await call(agentsRoute.GET, tokens.admin);
    check(list.status === 200 && list.body.agents.length === 1 && list.body.agents[0].state === "WORKING", "the admin sees the agent");
    check(!list.text.includes(agent.key) && !/keyHash|KeyHash/.test(list.text) && list.headers.get("cache-control") === "no-store", "the list never holds a key or its fingerprint");
    const offered = list.body.choices.tools.map((entry: any) => entry.name);
    check(offered.includes("list_leads") && !["my_day", "my_todo", "open_view_tab", "list_views", "start_call", "export_records", "who_am_i"].some((name) => offered.includes(name)), "tools that mean 'me' aren't offered");
    check(!offered.includes("list_calls"), "a tool of a part of the CRM that is off isn't offered");
    const stored = (await q(`select to_jsonb(g)::text as row from "McpAgent" g where id = $1`, [agent.id])).rows[0].row;
    check(!stored.includes(agent.key) && agent.key.startsWith("ucg_"), "only the key's fingerprint is stored");
    const days = (new Date(agent.body.agent.expiresAt).getTime() - Date.now()) / 86_400_000;
    check(days > 89 && days <= 90.1, "it ends after 90 days");

    // ---- What can't be saved -----------------------------------------------------------------------------
    for (const [what, more] of [
      ["no tools", { tools: [] }], ["an unknown tool", { tools: ["list_leads", "drop_all"] }], ["a tool agents can't have", { tools: ["my_day"] }], ["an export", { tools: ["export_records"] }], ["a tool of a part that is off", { tools: ["list_calls"] }],
      ["one person's records without a person", { records: "OWN" }], ["a team of someone without one", { records: "TEAM", recordsOfId: manager.id }], ["a partner in charge", { responsibleId: partner.id }],
      ["someone from another workspace", { responsibleId: otherAdmin.id }], ["another workspace's person's records", { records: "OWN", recordsOfId: otherAdmin.id }], ["a foreign confirmer", { confirmerId: otherAdmin.id }],
      ["a template that isn't there", { templateId: randomUUID() }], ["limits above the ceiling", { limits: { recordsPerDay: 10_000_000 } }], ["an unknown limit", { limits: { anything: 5 } }], ["an unknown field", { isAdmin: true }], ["the same name twice", { name: agent.body.agent.name.toUpperCase() }],
    ] as const) check((await create(form(more))).status === 400, `not saved: ${what}`);
    check((await call(agentsRoute.GET, tokens.admin)).body.agents.length === 1, "none of those left anything behind");
    for (const [what, answer] of [["change", await put(agent.id, agent.input, tokens.foreign)], ["switch off", await patch(agent.id, { isActive: false }, tokens.foreign)], ["get a key for", await call(keyRoute.POST, tokens.foreign, { method: "POST", id: agent.id, body: { keepOld: false } })]] as const)
      check(answer.status === 400 && !answer.text.includes("ucg_"), `another workspace's admin can't ${what} it`);

    // ---- What it can do ------------------------------------------------------------------------------------
    const tools = (await rpc(agent.key, "tools/list")).json.result.tools.map((entry: any) => entry.name).sort();
    check(JSON.stringify(tools) === JSON.stringify([...READS, "who_am_i"].sort()), "it is offered exactly the ticked tools and who_am_i");
    for (const entry of MCP_TOOLS.filter((candidate) => !tools.includes(candidate.name))) check(!(await tool(agent.key, entry.name)).ok, `a tool that isn't ticked is refused: ${entry.name}`);
    // One call for every tool there is comes near the 120 requests a minute; what follows starts afresh.
    if (process.env.REDIS_URL) { const redis = new Redis(process.env.REDIS_URL), keys = await redis.keys(`ratelimit:mcp:${tenantId}:*`); if (keys.length) await redis.del(...keys); redis.disconnect(); }
    const me = (await tool(agent.key, "who_am_i")).data;
    check(me.kind === "automated agent" && me.name === agent.body.agent.name && me.sees === "all records of the workspace" && !me.changesAllowed && !me.isWorkspaceAdmin && me.contactDetails === "hidden", "it knows what it is");
    check((await namesOf(agent.key)).length === 4 && !(await namesOf(agent.key)).includes(leads.foreign), "all records: of this workspace only");
    check(!(await tool(agent.key, "get_lead", { leadId: leads.foreign })).ok, "another workspace's lead isn't found");
    const seen = await tool(agent.key, "get_lead", { leadId: leads.asha });
    check(seen.ok && !seen.text.includes("22233344") && !seen.text.includes(EMAIL), "phone and email are hidden");
    for (const args of [{ owner: "me" }, { filters: [{ field: "ownerId", operator: "equals", value: "@me" }] }, { filters: [{ field: "ownerId", operator: "in", value: ["@myteam"] }] }]) {
      const answer = await tool(agent.key, "list_leads", args);
      check(!answer.ok && answer.text.includes("no records of its own"), `"me" means nobody for an agent: ${JSON.stringify(args)}`);
    }

    const one = await made({ records: "OWN", recordsOfId: asha.id });
    check(JSON.stringify(await namesOf(one.key)) === JSON.stringify([leads.asha]), "one person's records: only hers, not those of the person who reports to her");
    for (const id of [leads.below, leads.mate, leads.manager]) check(!(await tool(one.key, "get_lead", { leadId: id })).ok, "the others aren't found");
    check(!(await tool(one.key, "search", { query: "Lead of below" })).text.includes(leads.below), "nor by search");
    const teamAgent = await made({ records: "TEAM", recordsOfId: asha.id });
    check(JSON.stringify(await namesOf(teamAgent.key)) === JSON.stringify([leads.asha, leads.mate].sort()), "a team's records: the team, without the people below");
    // The person in charge is an admin: the agent gets nothing from that.
    const byAdmin = await made({ responsibleId: admin.id, records: "OWN", recordsOfId: asha.id });
    check(JSON.stringify(await namesOf(byAdmin.key)) === JSON.stringify([leads.asha]), "an admin in charge doesn't widen it");
    const adminAll = await made({ responsibleId: admin.id });
    const adminMe = (await tool(adminAll.key, "who_am_i")).data;
    check(!adminMe.isWorkspaceAdmin && adminMe.roleLevels.admin === "none" && adminMe.roleLevels.payouts === "none" && adminMe.roleLevels.leads === "read", "it is never an admin");

    // ---- A permission template only takes away -------------------------------------------------------------
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke template', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { company: "hidden" } }, modules: { admin: "full", leads: "full", tasks: "none" } })]);
    const templated = await made({ templateId: template, tools: [...READS, "create_lead"] });
    const masked = await tool(templated.key, "get_lead", { leadId: leads.asha });
    check(masked.ok && !masked.text.includes("Hidden Company") && seen.text.includes("Hidden Company"), "the template's hidden field is hidden");
    const levels = (await tool(templated.key, "who_am_i")).data.roleLevels;
    check(levels.admin === "none" && levels.leads === "write" && levels.tasks === "none" && !(await tool(templated.key, "list_tasks")).ok, "its levels only count where they are lower");
    await q(`delete from "PermissionTemplate" where id = $1`, [template]);
    check((await status(templated.key)) === 403, "without its template the agent stops instead of seeing more");
    check((await call(agentsRoute.GET, tokens.admin)).body.agents.find((entry: any) => entry.id === templated.id).state === "TEMPLATE_GONE", "and the list says why");

    // ---- Changes: the workspace's switch, then the ticks -----------------------------------------------------
    const writer = await made({ records: "OWN", recordsOfId: asha.id, confirmerId: manager.id, tools: [...READS, "create_lead", "create_task", "change_owner"] });
    check(!(await tool(writer.key, "create_lead", { name: "Too early" })).ok, "no changes while the workspace has them off");
    await as(admin, () => updateMcpWorkspaceSettings(admin, { changesEnabled: true }));
    check((await tool(agent.key, "who_am_i")).data.changesAllowed === false, "an agent without a changing tool can't change anything");
    const created = await tool(writer.key, "create_lead", { name: "Made by the agent", company: "Smoke" });
    check(created.ok, created.text);
    const newLead = created.data.lead.id;
    check((await q(`select "ownerId" from "Lead" where id = $1`, [newLead])).rows[0].ownerId === asha.id, "what it makes belongs to the person whose records it works with");
    const history = (await q(`select metadata -> 'source' as source from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'CREATE'`, [tenantId, newLead])).rows[0]?.source;
    check(history?.kind === "AI_AGENT" && history.id === writer.id && history.label === writer.body.agent.name, "the history names the agent");
    check((await tool(writer.key, "create_task", { title: "Call back", leadId: newLead })).ok, "it creates a task");
    check(!(await tool(writer.key, "create_task", { title: "On a lead it can't see", leadId: leads.mate })).ok, "not on a lead it can't open");
    check(!(await tool(writer.key, "create_task", { title: "For me", owner: "me" })).ok, "'me' isn't an owner for an agent");

    // ---- Contact details need both switches ------------------------------------------------------------------
    const shows = await made({ showContacts: true });
    check(!(await tool(shows.key, "get_lead", { leadId: leads.asha })).text.includes(EMAIL), "the agent's tick alone shows nothing");
    await as(admin, () => updateMcpWorkspaceSettings(admin, { showContacts: true }));
    check((await tool(shows.key, "get_lead", { leadId: leads.asha })).text.includes(EMAIL), "with both, it sees them");
    check(!(await tool(agent.key, "get_lead", { leadId: leads.asha })).text.includes(EMAIL), "the workspace's switch alone shows this agent nothing");
    await as(admin, () => updateMcpWorkspaceSettings(admin, { showContacts: false }));

    // ---- Sensitive: the person the admin picked, and nobody else, through the CRM's own addresses ---------------
    const ask = async () => {
      const answer = await tool(writer.key, "change_owner", { recordType: "lead", recordIds: [newLead], newOwner: mate.id, reason: "Smoke test" });
      assert.ok(answer.ok, answer.text);
      return answer.data.requestId as string;
    };
    const first = await ask();
    check((await q(`select "ownerId" from "Lead" where id = $1`, [newLead])).rows[0].ownerId === asha.id, "asking changes nothing");
    check((await tool(writer.key, "my_requests")).data.requests.some((entry: any) => entry.requestId === first), "it sees its own request");
    const at = (handler: unknown, token: string, method: string, id: string, body?: unknown) => call(handler, token, { method, id, path: `/api/ai-requests/${id}`, ...(body ? { body } : {}) });
    const opened = await at(requestRoute.GET, tokens.manager, "GET", first);
    check(opened.status === 200 && opened.body.from === writer.body.agent.name && opened.body.isAgent && opened.body.shown, "the confirmer opens it");
    for (const [who, token] of [["the person whose records it uses", tokens.asha], ["the admin", tokens.admin], ["a partner", tokens.partner], ["another workspace", tokens.foreign]] as const) {
      check([403, 404].includes((await at(requestRoute.GET, token, "GET", first)).status), `not opened by ${who}`);
      check([403, 404].includes((await at(confirmRoute.POST, token, "POST", first, { shown: opened.body.shown })).status), `not confirmed by ${who}`);
      check([403, 404].includes((await at(rejectRoute.POST, token, "POST", first, {})).status), `not rejected by ${who}`);
    }
    for (const [what, pass] of [["the agent's key", writer.key]] as const) {
      for (const [handler, method] of [[requestsRoute.GET, "GET"], [requestRoute.GET, "GET"], [confirmRoute.POST, "POST"], [rejectRoute.POST, "POST"], [agentsRoute.GET, "GET"], [agentsRoute.POST, "POST"]] as const)
        check((await at(handler, pass, method, first, method === "POST" ? { shown: opened.body.shown } : undefined)).status === 401, `${what} opens none of the CRM's own addresses`);
    }
    const actingManager = await tokenFor(manager, { isImpersonating: true, impersonatedBy: randomUUID() });
    check([401, 403].includes((await at(confirmRoute.POST, actingManager, "POST", first, { shown: opened.body.shown })).status), "nor while acting as the confirmer");
    const confirmed = await at(confirmRoute.POST, tokens.manager, "POST", first, { shown: opened.body.shown });
    check(confirmed.status === 200 && confirmed.body.state === "DONE", confirmed.text);
    check((await q(`select "ownerId" from "Lead" where id = $1`, [newLead])).rows[0].ownerId === mate.id, "Confirm did it");
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [newLead, asha.id]);

    const second = await ask();
    const shown = (await at(requestRoute.GET, tokens.manager, "GET", second)).body.shown;
    check((await put(writer.id, { ...writer.input, tools: READS })).status === 200, "the admin unticks the tool");
    check((await at(confirmRoute.POST, tokens.manager, "POST", second, { shown })).status === 409, "a waiting request can't be confirmed any more");
    check((await put(writer.id, { ...writer.input, confirmerId: admin.id })).status === 200, "ticked again, with another confirmer");
    check((await at(confirmRoute.POST, tokens.manager, "POST", second, { shown })).status === 409, "the earlier confirmer can't confirm");
    check((await at(rejectRoute.POST, tokens.manager, "POST", second, {})).status === 200, "but can always reject");
    check((await put(writer.id, writer.input)).status === 200, "put back");

    // ---- When it stops -----------------------------------------------------------------------------------------
    check(await works(agent.key), "it works");
    check((await patch(agent.id, { isActive: false })).body.agent.state === "OFF" && (await status(agent.key)) === 403, "off: refused at once");
    check((await patch(agent.id, { isActive: true })).status === 200 && await works(agent.key), "on again");
    await q(`update "McpAgent" set "expiresAt" = now() - interval '1 minute' where id = $1`, [agent.id]);
    check((await status(agent.key)) === 403, "past its end date: refused");
    check((await patch(agent.id, { renew: true })).body.agent.state === "WORKING" && await works(agent.key), "renewed: it works");
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [manager.id]);
    check((await status(agent.key)) === 403 && (await status(writer.key)) === 403, "the person in charge is switched off: it stops, also when it works with someone else's records");
    check((await call(agentsRoute.GET, tokens.admin)).body.agents.find((entry: any) => entry.id === agent.id).state === "PERSON_GONE", "and the list says why");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [manager.id]);
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [asha.id]);
    check((await status(one.key)) === 403 && await works(agent.key), "the person whose records it uses is switched off: only that agent stops");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [asha.id]);
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]);
    check((await status(agent.key)) === 403, "the module is switched off: refused");
    await q(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]);
    await q(`update "Tenant" set status = 'SUSPENDED' where id = $1`, [tenantId]);
    check((await status(agent.key)) === 403, "the workspace is suspended: refused");
    await q(`update "Tenant" set status = 'ACTIVE' where id = $1`, [tenantId]);
    await q(`insert into "SecurityPolicy" (id, "tenantId", "enforceIpRestrictions", "allowedIpRanges", "updatedAt") values ($1, $2, true, '["203.0.113.0/24"]', now())`, [randomUUID(), tenantId]);
    forgetWorkspaceNetworkPolicy(tenantId);
    check((await status(agent.key)) === 403, "approved networks only: refused from elsewhere");
    check((await mcpRequest(agent.key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { "x-forwarded-for": "203.0.113.9" })).status === 200, "let in from an approved one");
    await q(`delete from "SecurityPolicy" where "tenantId" = $1`, [tenantId]);
    forgetWorkspaceNetworkPolicy(tenantId);

    // ---- Its key -------------------------------------------------------------------------------------------------
    for (const wrong of [`${agent.key.slice(0, -1)}${agent.key.endsWith("A") ? "B" : "A"}`, "ucg_short", `ucg_${"A".repeat(43)}`]) check((await status(wrong)) === 401, "a wrong key is refused");
    const replace = (keepOld: boolean) => call(keyRoute.POST, tokens.admin, { method: "POST", id: agent.id, body: { keepOld } });
    const next = await replace(true);
    check(next.status === 200 && await works(next.body.key) && await works(agent.key) && next.body.agent.previousKeyUntil, "both keys work for a day");
    await q(`update "McpAgent" set "previousKeyUntil" = now() - interval '1 second' where id = $1`, [agent.id]);
    check((await status(agent.key)) === 401 && await works(next.body.key), "then only the new one");
    const last = await replace(false);
    check((await status(next.body.key)) === 401 && await works(last.body.key), "or the old one stops at once");

    // ---- Limits and log --------------------------------------------------------------------------------------------
    const small = await made({ limits: { recordsPerDay: 5 } });
    check((await tool(small.key, "list_leads")).ok && !(await tool(small.key, "list_leads")).ok, "its own daily limit holds");
    check(await works(last.body.key), "and counts for that agent alone");
    const line = (await q(`select "agentId", "connectionId", "tool", "outcome" from "McpActivity" where "tenantId" = $1 and "agentId" = $2 and "tool" = 'create_lead' and "outcome" = 'OK'`, [tenantId, writer.id])).rows;
    check(line.length === 1 && line[0].connectionId === null, "the activity log has it under the agent");
    const audit = (await q(`select action, to_jsonb(a)::text as row from "AuditLog" a where "tenantId" = $1 and "entityType" = 'MCP_AGENT'`, [tenantId])).rows;
    check(["CREATE", "UPDATE", "ROTATE_KEY"].every((action) => audit.some((row) => row.action === action)), "the audit log has every change to agents");
    const keys = [agent.key, next.body.key, last.body.key, writer.key];
    check(!audit.some((row) => keys.some((key) => row.row.includes(key)) || /keyHash/i.test(row.row)), "and never a key or a fingerprint");

    // A person's own connection is untouched by any of this.
    await make.open(admin, [asha], "READ");
    const own = await connect(asha);
    check((await tool(own.pass, "list_leads", { owner: "me" })).ok, "'me' still works for a person");
    console.log(`MCP agents smoke passed: ${checks} checks`);
  } finally {
    await q(`delete from "AssignmentLog" where "tenantId" = any($1)`, [make.tenants]);
    await q(`delete from "UserSession" where "userId" in (select id from "User" where "tenantId" = any($1))`, [make.tenants]);
    await q(`update "User" set "teamId" = null, "managerId" = null where "tenantId" = any($1)`, [make.tenants]);
    await q(`delete from "Team" where "tenantId" = any($1)`, [make.tenants]);
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
