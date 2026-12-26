/**
 * Local-only real-database check of three parts of the MCP server (27 Dec 2026, docs/crm/modules/mcp.md): the
 * list of what AI changed with its Undo, the prompts a workspace writes itself, and the "why" questions of an
 * admin. Each address is called as everyone who may and may not. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-undo-prompts-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import * as changesRoute from "../src/app/api/ai-requests/changes/route";
import * as changeRoute from "../src/app/api/ai-requests/changes/[id]/route";
import * as undoRoute from "../src/app/api/ai-requests/changes/undo/route";
import * as countRoute from "../src/app/api/ai-requests/count/route";
import * as promptsRoute from "../src/app/api/settings/ai-apps/prompts/route";
import * as promptRoute from "../src/app/api/settings/ai-apps/prompts/[id]/route";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { MAX_PROMPTS } from "../src/lib/mcp/prompts";
import { signAuthToken } from "../src/lib/server/auth";
import { updateLeadForTenant } from "../src/lib/server/crm";
import { reassignRecordOwner } from "../src/lib/server/distribution-engine";
import { createAgent } from "../src/lib/server/mcp/agents";
import { createUserSession } from "../src/lib/server/sessions";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const tokenFor = async (who: Person, more: Record<string, unknown> = {}) => {
    const session = await createUserSession({ userId: who.id, tenantId: who.tenantId, userAgent: "mcp-undo-smoke", ipAddress: "127.0.0.1" } as any);
    return signAuthToken({ sub: who.id, tenantId: who.tenantId, sid: session.id, ...more } as any, { expiresIn: "1h" });
  };
  const call = (handler: unknown, token: string | null, options: { method?: string; path?: string; body?: unknown; id?: string } = {}) =>
    runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async () => {
      const response = await (handler as (request: Request, context: any) => Promise<Response>)(new Request(`http://localhost${options.path ?? "/api/ai-requests/changes"}`, {
        method: options.method ?? "GET", headers: { "content-type": "application/json", "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${token ?? "not-signed-in"}` },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      }), { params: Promise.resolve({ id: options.id ?? "" }) });
      const text = await response.text();
      return { status: response.status, text, body: text ? JSON.parse(text) : null };
    });

  try {
    const [tenantId, other] = [await make.workspace("MCP smoke undo"), await make.workspace("MCP smoke undo other")];
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const asha = await make.person(tenantId, "asha", { recordAccess: "OWN" });
    const ravi = await make.person(tenantId, "ravi", { recordAccess: "OWN" });
    const reader = await make.person(tenantId, "reader", { recordAccess: "ALL", modules: { leads: "read", opportunities: "read", tasks: "read" } });
    const kind = make.of(tenantId);
    const budget = randomUUID();
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, 'budget', 'Budget', 'NUMBER', true, true, now())`, [budget, tenantId, kind.objects.lead]);
    await make.open(admin, [admin, asha, ravi], "CHANGE", { changesEnabled: true });
    await make.open(stranger, [stranger], "CHANGE", { changesEnabled: true });
    const tokens = { admin: await tokenFor(admin), asha: await tokenFor(asha), ravi: await tokenFor(ravi), reader: await tokenFor(reader), stranger: await tokenFor(stranger), acting: await tokenFor(admin, { isImpersonating: true, impersonatedBy: randomUUID() }) };
    const [ashaPass, raviPass, adminPass, strangerPass] = [(await connect(asha)).pass, (await connect(ravi)).pass, (await connect(admin)).pass, (await connect(stranger)).pass];
    const run = async (pass: string, name: string, args: Record<string, unknown>) => { const done = await tool(pass, name, args); assert.ok(done.ok, `${name}: ${done.text}`); return done.data; };
    const rows = async (token: string) => { const answer = await call(changesRoute.GET, token); assert.equal(answer.status, 200, answer.text); return answer.body.changes as any[]; };
    const changeOf = async (token: string, id: string, field: string) => (await rows(token)).find((change) => (change.record.href ?? "").includes(id) && change.changes.some((entry: any) => entry.field === field));
    const open = (token: string, id: string) => call(changeRoute.GET, token, { id });
    const undo = (token: string, ids: unknown) => call(undoRoute.POST, token, { method: "POST", body: { ids } });
    const undone = async (token: string, id: string) => { const answer = await undo(token, [id]); assert.equal(answer.status, 200, answer.text); return answer.body.results[0]; };
    const row = async (table: string, id: string) => (await q(`select * from "${table}" where id = $1`, [id])).rows[0];

    // ---- What each person sees -----------------------------------------------------------------------------
    const lead = await make.lead(asha, "Meera", "+919822200001", "meera@smoke.invalid", { company: "Old Company", source: "Website" });
    check((await call(countRoute.GET, tokens.ravi)).body.show === true, "someone who may let AI change things has the page");
    check((await call(countRoute.GET, tokens.reader)).body.show === false, "someone without any of it doesn't");
    await run(ashaPass, "update_lead", { leadId: lead, company: "New Company", source: "Referral", customFields: { budget: 500 } });
    const first = await changeOf(tokens.asha, lead, "company");
    check(first?.undo.state === "OFFERED" && first.record.name === "Meera" && /with Claude/.test(first.by) && first.changes.find((entry: any) => entry.field === "company").before === "Old Company", "the person sees their AI's change with old and new value");
    check(!(await rows(tokens.ravi)).length, "a colleague doesn't");
    check(!!(await changeOf(tokens.admin, lead, "company")), "a workspace admin does");
    check(!(await rows(tokens.stranger)).length, "another workspace's admin doesn't");
    for (const [who, token] of [["a colleague", tokens.ravi], ["another workspace's admin", tokens.stranger]] as const) {
      const [seen, tried] = [await open(token, first.id), await undone(token, first.id)];
      check(seen.status === 404 && tried.outcome === "REFUSED" && tried.record === "" && tried.message === "This change wasn't found.", `${who} can't open or undo it, and learns nothing`);
    }
    check((await undone(tokens.asha, randomUUID())).message === "This change wasn't found.", "an id that doesn't exist reads the same");
    for (const handler of [changesRoute.GET, changeRoute.GET]) check((await call(handler, null, { id: first.id })).status === 401, "signed out: refused");
    check((await call(undoRoute.POST, null, { method: "POST", body: { ids: [first.id] } })).status === 401, "signed out: no undo");
    check((await undo(tokens.acting, [first.id])).status === 403, "nobody undoes while acting as someone");
    check(await row("Lead", lead).then((now) => now.company === "New Company"), "none of those changed the lead");
    for (const bad of [[], "x", [1], Array.from({ length: 101 }, () => randomUUID()), null]) check((await undo(tokens.asha, bad)).status === 400, "a wrong list is refused");

    // ---- Changed since -------------------------------------------------------------------------------------
    await as(asha, () => updateLeadForTenant({ ...asha } as any, lead, { source: "Walk-in" }));
    const opened = (await open(tokens.asha, first.id)).body;
    const field = (name: string) => opened.fields.find((entry: any) => entry.field === name);
    check(field("company").state === "READY" && field("customFields.budget").state === "READY" && field("customFields.budget").now === 500, "what still holds the AI's value can go back");
    check(field("source").state === "CHANGED_SINCE" && field("source").now === "Walk-in", "what was changed since says so and shows the value now");

    // ---- Undo, once ----------------------------------------------------------------------------------------
    const twice = await Promise.all([undone(tokens.asha, first.id), undone(tokens.asha, first.id)]);
    check(twice.filter((result) => result.outcome === "PARTLY").length === 1 && twice.filter((result) => ["REFUSED", "NOTHING"].includes(result.outcome)).length === 1, `two presses at once: one undo (${twice.map((result) => result.outcome)})`);
    const partly = twice.find((result) => result.outcome === "PARTLY")!;
    check(partly.left.length === 1 && partly.left[0].label === "Source" && partly.left[0].now === "Walk-in", "the result names what stayed, with its value now");
    let now = await row("Lead", lead);
    check(now.company === "Old Company" && now.source === "Walk-in" && !(await q(`select 1 from "CustomFieldValue" where "recordId" = $1`, [lead])).rows.length, "the old values are back, an empty one empty again, the newer one kept");
    const history = (await q(`select "userId", metadata from "AuditLog" where "entityId" = $1 and action = 'UPDATE' order by "createdAt" desc limit 1`, [lead])).rows[0];
    check(history.userId === asha.id && !history.metadata?.source, "the undo is in the lead's history as the person's own change");
    const marks = (await q(`select "userId", after from "AuditLog" where "entityType" = 'AI_CHANGE' and "entityId" = $1`, [first.id])).rows;
    check(marks.length === 1 && marks[0].userId === asha.id && !JSON.stringify(marks[0].after).includes("Company"), "it is recorded once, without values");
    await as(asha, () => updateLeadForTenant({ ...asha } as any, lead, { company: "New Company" }));
    check((await undone(tokens.asha, first.id)).outcome !== "UNDONE" && (await row("Lead", lead)).company === "New Company", "a later press doesn't undo a person's own change to the same value");

    await run(ashaPass, "update_lead", { leadId: lead, company: "Chosen by AI" });
    const chosen = (await rows(tokens.asha)).find((change) => change.changes.some((entry: any) => entry.after === "Chosen by AI"));
    for (const company of ["Something else", "Chosen by AI"]) await as(asha, () => updateLeadForTenant({ ...asha } as any, lead, { company }));
    const kept = await undone(tokens.asha, chosen.id);
    check(kept.outcome === "REFUSED" && /changed again since/i.test(kept.message) && (await row("Lead", lead)).company === "Chosen by AI", "a value a person chose again themselves is theirs, though it is the AI's too");

    // ---- Stage, task, owner --------------------------------------------------------------------------------
    const deal = await make.opportunity(asha, lead, "Course", { amount: 100 });
    await run(ashaPass, "move_opportunity_stage", { opportunityId: deal, stageId: kind.stages[1], reason: "Paid" });
    await run(ashaPass, "update_opportunity", { opportunityId: deal, amount: 250 });
    check((await undone(tokens.asha, (await changeOf(tokens.asha, deal, "stageId")).id)).outcome === "UNDONE" && (await row("Opportunity", deal)).stageId === kind.stages[0], "a stage goes back");
    check((await q(`select notes from "OpportunityStageHistory" where "opportunityId" = $1 order by "createdAt" desc nulls last limit 5`, [deal]).catch(() => q(`select notes from "OpportunityStageHistory" where "opportunityId" = $1`, [deal]))).rows.some((entry: any) => entry.notes === "AI change undone"), "the stage history says why");
    check((await undone(tokens.asha, (await changeOf(tokens.asha, deal, "amount")).id)).outcome === "UNDONE" && Number((await row("Opportunity", deal)).amount) === 100, "an amount goes back");
    await run(ashaPass, "move_opportunity_stage", { opportunityId: deal, stageId: kind.stages[1], reason: "Paid" });
    await q(`update "StageDefinition" set "archivedAt" = now() where id = $1`, [kind.stages[0]]);
    const toArchived = (await rows(tokens.asha)).find((change) => change.undo.state === "OFFERED" && change.changes.some((entry: any) => entry.field === "stageId"));
    const stopped = await undone(tokens.asha, toArchived.id);
    check(stopped.outcome === "REFUSED" && /no longer in use/.test(stopped.message) && (await row("Opportunity", deal)).stageId === kind.stages[1], "a stage that is no longer in use doesn't come back");
    await q(`update "StageDefinition" set "archivedAt" = null where id = $1`, [kind.stages[0]]);

    const task = await make.task(asha, "Call Meera", lead, new Date(Date.now() + 86_400_000));
    await run(ashaPass, "complete_task", { taskId: task, note: "Reached her" });
    check((await undone(tokens.asha, (await changeOf(tokens.asha, task, "status")).id)).outcome === "UNDONE", "a completed task can be undone");
    now = await row("Task", task);
    check(now.status === "OPEN" && !now.completedAt && !now.completedBy && !now.completionNote, "it is open again");

    const owned = await make.lead(asha, "Kiran");
    await as(admin, () => reassignRecordOwner({ ...admin, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } }, changeSource: { kind: "AI_APP", id: "claude", label: "Claude" } } as any, "LEAD", owned, { newOwnerId: ravi.id, reason: "Smoke" }));
    const given = await changeOf(tokens.admin, owned, "ownerId");
    check(given?.changes[0].before === "Smoke asha" && !(await rows(tokens.ravi)).some((change) => change.id === given.id), "an owner change is listed for whose AI did it");
    check((await undone(tokens.admin, given.id)).outcome === "UNDONE" && (await row("Lead", owned)).ownerId === asha.id, "the earlier owner has it back");
    check((await undone(tokens.admin, given.id)).outcome === "NOTHING", "a second press does nothing");
    await as(admin, () => reassignRecordOwner({ ...admin, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } }, changeSource: { kind: "AI_APP", id: "claude", label: "Claude" } } as any, "LEAD", owned, { newOwnerId: ravi.id, reason: "Smoke" }));
    const again = (await rows(tokens.admin)).find((change) => change.undo.state === "OFFERED" && change.changes.some((entry: any) => entry.field === "ownerId"));
    await q(`update "User" set "deletedAt" = now() where id = $1`, [asha.id]);
    check((await undone(tokens.admin, again.id)).outcome === "REFUSED" && (await row("Lead", owned)).ownerId === ravi.id, "a person who has left gets nothing back");
    await q(`update "User" set "deletedAt" = null where id = $1`, [asha.id]);

    // ---- What has no Undo ----------------------------------------------------------------------------------
    const created = (await run(raviPass, "create_lead", { name: "Added by AI" })).lead.id;
    await run(raviPass, "add_note", { recordType: "LEAD", recordId: created, text: "PLANTED note text" });
    const raviRows = await rows(tokens.ravi);
    const [newLead, note] = [raviRows.find((change) => change.what === "Created lead"), raviRows.find((change) => change.what === "Created note")];
    check(newLead.undo.state === "NONE" && /Delete it/.test(newLead.undo.note) && (await undone(tokens.ravi, newLead.id)).outcome === "REFUSED" && !!(await row("Lead", created)), "a created record has no Undo, and says what to do instead");
    check(note.undo.state === "NONE" && note.record.name === "Added by AI" && !JSON.stringify(raviRows).includes("PLANTED"), "a note is listed with its record, without its text");

    // ---- Closed records, hidden fields, rights -------------------------------------------------------------
    await run(raviPass, "update_lead", { leadId: created, company: "Closed Company", source: "Fair" });
    const mine = await changeOf(tokens.ravi, created, "company");
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Undo', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { company: "hidden", source: "readonly" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [ravi.id, template]);
    const veiled = await open(tokens.ravi, mine.id);
    check(veiled.status === 200 && !veiled.text.includes("Closed Company") && !/company/i.test(veiled.text) && veiled.body.fields.length === 1, "a hidden field is neither shown nor mentioned");
    const locked = await undone(tokens.ravi, mine.id);
    check(locked.outcome === "REFUSED" && /can't change this field/.test(locked.message) && !/company/i.test(JSON.stringify(locked)) && (await row("Lead", created)).company === "Closed Company", "a field that is only readable stays, and a hidden one with it");
    await q(`update "User" set "permissionTemplateId" = null where id = $1`, [ravi.id]);
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [created, asha.id]);
    const closed = (await rows(tokens.ravi)).filter((change) => ["Created lead", "Changed lead", "Created note"].includes(change.what));
    check(closed.length === 3 && closed.every((change) => change.record.name === "A lead you can't open" && !change.record.href && !change.changes.length && change.undo.state === "NONE"), "a record that is closed to them now isn't named and shows no values");
    check(!JSON.stringify(closed).includes("Added by AI") && (await undone(tokens.ravi, mine.id)).outcome === "REFUSED" && (await row("Lead", created)).company === "Closed Company", "and can't be undone by them");
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [created, ravi.id]);

    // ---- Agents ----------------------------------------------------------------------------------------------
    const agent = await as(admin, () => createAgent(admin, { name: "Night desk", responsibleId: ravi.id, confirmerId: null, records: "ALL", recordsOfId: null, templateId: null, tools: ["get_lead", "update_lead"], showContacts: false, limits: {} }));
    await run(agent.key, "update_lead", { leadId: created, source: "Agent" });
    await run(agent.key, "update_lead", { leadId: lead, source: "Agent" });
    const agents = (await rows(tokens.ravi)).filter((change) => change.by === "AI agent: Night desk");
    check(agents.length === 2 && agents.filter((change) => change.record.name === "A lead you can't open").length === 1, "whoever answers for an agent sees its changes, records closed to them unnamed");
    check(!(await rows(tokens.asha)).some((change) => /Night desk/.test(change.by)), "others don't, not even the record's owner");
    check((await undone(tokens.ravi, agents.find((change) => change.record.href).id)).outcome === "UNDONE" && (await row("Lead", created)).source === "Fair", "they can undo it");

    // ---- Several at once ---------------------------------------------------------------------------------------
    for (const company of ["Second", "Third"]) await run(raviPass, "update_lead", { leadId: created, company });
    const both = (await rows(tokens.ravi)).filter((change) => change.changes.some((entry: any) => entry.field === "company" && ["Second", "Third"].includes(entry.after)));
    const several = (await undo(tokens.ravi, both.map((change) => change.id).reverse())).body.results;
    check(several.length === 2 && several.every((result: any) => result.outcome === "UNDONE") && (await row("Lead", created)).company === "Closed Company", "two changes of one field, whatever order was asked: back to the first value");
    await q(`update "AuditLog" set "createdAt" = now() - interval '31 days' where id = $1`, [mine.id]);
    check((await rows(tokens.ravi)).find((change) => change.id === mine.id).undo.state === "NONE" && (await undone(tokens.ravi, mine.id)).outcome === "REFUSED", "after 30 days there is no Undo");
    await q(`update "Role" set permissions = $2 where id = $1`, [ravi.roleId, JSON.stringify({ recordAccess: "OWN", modules: { leads: "read" } })]);
    await run(adminPass, "update_lead", { leadId: created, source: "Admin" });
    const adminChange = (await rows(tokens.admin)).find((change) => change.changes.some((entry: any) => entry.after === "Admin"));
    check(adminChange && !(await rows(tokens.ravi)).some((change) => change.undo.state === "OFFERED"), "a role that may only read is offered no Undo");

    // ---- Prompts of the workspace ------------------------------------------------------------------------------
    const PROMPTS = "/api/settings/ai-apps/prompts";
    const form = (more: Record<string, unknown> = {}) => ({ name: "monday_calls", title: "Monday calls", description: "Whom to call first", text: "Plan calls for {{city}} with list_leads.", inputs: [{ name: "city", description: "Which city", required: true }], isActive: true, ...more });
    const save = (token: string | null, body: unknown) => call(promptsRoute.POST, token, { method: "POST", path: PROMPTS, body });
    const change = (method: "PUT" | "PATCH" | "DELETE", token: string | null, id: string, body?: unknown) => call(promptRoute[method], token, { method, path: PROMPTS, id, ...(body === undefined ? {} : { body }) });
    const offered = async (pass: string) => ((await rpc(pass, "prompts/list")).json.result.prompts as any[]).map((prompt) => prompt.name);
    check((await call(promptsRoute.GET, null, { path: PROMPTS })).status === 401 && (await save(null, form())).status === 401, "signed out: no prompts");
    for (const token of [tokens.asha, tokens.reader]) check((await call(promptsRoute.GET, token, { path: PROMPTS })).status === 403 && (await save(token, form())).status === 403, "only an admin writes prompts");
    check((await save(tokens.acting, form())).status === 403, "nobody writes one while acting as someone");
    const before = await offered(ashaPass);
    check(before.includes("plan_my_day") && before.includes("handover_note"), "the built-in ones are there");
    for (const [what, more] of [
      ["a built-in name", { name: "plan_my_day" }], ["a wrong name", { name: "Monday Calls" }], ["no text", { text: " ", inputs: [] }], ["a text that is too long", { text: "x".repeat(8001), inputs: [] }], ["a blank without a description", { inputs: [] }],
      ["a description without a blank", { text: "Plan." }], ["a broken blank", { text: "For {{City name}}", inputs: [] }], ["six blanks", { text: "{{a}}{{b}}{{c}}{{d}}{{e}}{{f}}", inputs: ["a", "b", "c", "d", "e", "f"].map((name) => ({ name, description: name, required: false })) }], ["an unknown field", { tools: ["export_records"] }],
    ] as const) check((await save(tokens.admin, form(more))).status === 400, `not saved: ${what}`);
    const saved = await save(tokens.admin, form());
    check([200, 201].includes(saved.status), `an admin saves one: ${saved.text}`);
    const promptId = (saved.body.prompt ?? saved.body).id as string;
    check((await save(tokens.admin, form())).status === 400, "the same name twice isn't saved");
    check((await offered(ashaPass)).includes("monday_calls") && !(await offered(strangerPass)).includes("monday_calls"), "people of the workspace see it, others don't");
    check((await offered(ashaPass)).length === before.length + 1, "beside the built-in ones");
    check(!(await offered(agent.key).catch(() => [] as string[])).includes("monday_calls"), "an agent doesn't");
    const filled = (await rpc(ashaPass, "prompts/get", { name: "monday_calls", arguments: { city: "{{city}} $& Pune" } })).json.result;
    check(filled.messages[0].content.text === "Plan calls for {{city}} $& Pune with list_leads.", "a blank is put in as plain text, once");
    check(!(await rpc(strangerPass, "prompts/get", { name: "monday_calls", arguments: { city: "x" } })).json?.result, "another workspace can't use it");
    for (const [method, body] of [["PUT", form({ title: "Taken" })], ["PATCH", { isActive: false }], ["DELETE", undefined]] as const) {
      const answer = await change(method, tokens.stranger, promptId, body);
      check(answer.status >= 400 && !answer.text.includes("Monday"), `another workspace's admin: ${method} does nothing`);
      check((await change(method, tokens.asha, promptId, body)).status === 403, `not an admin: ${method} is refused`);
    }
    check((await change("PATCH", tokens.admin, promptId, { isActive: false })).status === 200 && !(await offered(ashaPass)).includes("monday_calls"), "switched off, it is gone from the AI app");
    check(!(await rpc(ashaPass, "prompts/get", { name: "monday_calls", arguments: { city: "x" } })).json?.result, "and can't be used by name");
    check((await change("PUT", tokens.admin, promptId, form({ title: "Tuesday calls" }))).status === 200 && (await call(promptsRoute.GET, tokens.admin, { path: PROMPTS })).body.prompts[0].title === "Tuesday calls", "an admin changes it");
    await q(`insert into "McpPrompt" (id, "tenantId", name, title, description, text, inputs) select gen_random_uuid()::text, $1, 'filler_' || n, 'Filler', 'Filler', 'Filler', '[]'::jsonb from generate_series(1, $2) n`, [tenantId, MAX_PROMPTS - 1]);
    check((await save(tokens.admin, form({ name: "one_more" }))).status === 400, `at most ${MAX_PROMPTS} prompts`);
    check((await change("DELETE", tokens.admin, promptId)).status === 200, "an admin deletes it");
    const audit = (await q(`select action from "AuditLog" where "entityType" = 'MCP_PROMPT' and "entityId" = $1 order by "createdAt"`, [promptId])).rows.map((entry: any) => entry.action);
    check(audit.join() === "CREATE,UPDATE,UPDATE,DELETE", `every change is in the audit log: ${audit}`);

    // ---- Why questions ------------------------------------------------------------------------------------------
    const tools = async (pass: string) => ((await rpc(pass, "tools/list")).json.result.tools as any[]).map((entry) => entry.name);
    check((await tools(adminPass)).includes("why_access") && !(await tools(ashaPass)).some((name) => name.startsWith("why_")), "the why questions are offered to admins only");
    for (const [name, args] of [["why_access", { userId: ravi.id, recordType: "lead", recordId: lead }], ["why_owner", { recordType: "lead", recordId: lead }]] as const) {
      check(!(await tool(ashaPass, name, args)).ok, `${name}: refused for someone who isn't an admin`);
      const elsewhere = await tool(strangerPass, name, args);
      check(!elsewhere.ok && !elsewhere.text.includes("Meera"), `${name}: another workspace's record isn't found`);
    }
    const [cannot, can] = [await run(adminPass, "why_access", { userId: ravi.id, recordType: "lead", recordId: lead }), await run(adminPass, "why_access", { userId: asha.id, recordType: "lead", recordId: lead })];
    check(cannot.answer === "no" && cannot.reasons.length && can.answer === "yes" && !JSON.stringify([cannot, can]).includes("Meera"), "it says who can and can't open a record and why, without its name");
    check(!(await tool(adminPass, "why_access", { userId: stranger.id, recordType: "lead", recordId: lead })).ok, "a person of another workspace isn't found");
    const story = await run(adminPass, "why_owner", { recordType: "lead", recordId: owned });
    check(story.owner.id === ravi.id && story.changes.length === 3 && story.changes[0].reason === "Smoke", "how a lead came to its owner, newest first");

    // A rule's conditions say what the record holds: not on a field AI apps never get.
    const ruleId = randomUUID();
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) select $1, $2, key, 'ENABLED' from "PlatformModule" where key = 'DISTRIBUTION' on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId]);
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, 'fatherMobile', 'Father mobile', 'PHONE', true, true, now())`, [randomUUID(), tenantId, kind.objects.lead]);
    await q(`insert into "AssignmentRule" (id, "tenantId", name, "entityType", priority, "isActive", strategy, "isDefault", "updatedAt") values ($1, $2, 'By city', 'LEAD', 1, true, 'ROUND_ROBIN', false, now())`, [ruleId, tenantId]);
    for (const [field, value] of [["source", "Website"], ["customFields.fatherMobile", "9811177766"]]) await q(`insert into "DistributionCondition" (id, "tenantId", "ruleId", field, operator, value) values ($1, $2, $3, $4, 'equals', $5::jsonb)`, [randomUUID(), tenantId, ruleId, field, JSON.stringify(value)]);
    await q(`insert into "AssignmentLog" (id, "tenantId", "entityType", "entityId", "assignedToId", "ruleId", "assignedAt") values ($1, $2, 'LEAD', $3, $4, $5, now())`, [randomUUID(), tenantId, owned, ravi.id, ruleId]);
    const ruled = await run(adminPass, "why_owner", { recordType: "lead", recordId: owned });
    check(ruled.lastRuleDecision?.ruleToday?.appliesWhen?.length === 1 && /1 more/.test(ruled.lastRuleDecision.ruleToday.conditionsLeftOut) && !/98111|fatherMobile/.test(JSON.stringify(ruled)), `a rule's condition on a phone field stays out, and that is said: ${JSON.stringify(ruled.lastRuleDecision)}`);

    console.log(`mcp-undo-prompts-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["AssignmentLog", "OpportunityStageHistory", "Note", "CustomFieldValue", "FieldDefinition"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(table, error.message));
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
