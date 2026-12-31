/**
 * Local-only real-database check of the AI requests (26 Dec 2026, docs/crm/modules/mcp.md): an AI app can
 * only ask, a person confirms, what runs is exactly what was shown, once, and every right is read again.
 * Meta, the phone system and email are stand-ins or a queue: nothing leaves the computer. Temporary
 * workspaces, removed afterwards.
 * Run: tsx scripts/mcp-requests-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getActingUserById } from "../src/lib/server/acting-user";
import { closeMcpConnection } from "../src/lib/server/mcp/connections";
import { confirmRequest, countWaitingRequests, listRequests, McpRequestError, openRequest, rejectRequest } from "../src/lib/server/mcp/requests";
import { setMcpUserAccess, updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { saveTelephonySettingsForTenant } from "../src/lib/server/telephony-settings";
import { setTelephonyTransportForTests } from "../src/lib/server/telephony-transport";
import { createMetaConnection } from "../src/lib/server/whatsapp/connections";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { listTemplatesForAdmin, syncTemplates, updateTemplate } from "../src/lib/server/whatsapp/templates";
import { MCP_TOOLS } from "../src/mcp/registry";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

// The CRM looks up a phone system's address before it saves it; the stand-in one gets an answer here.
const dns = createRequire(import.meta.url)("node:dns/promises");

const PHONE = "+919811122233";
const EMAIL = "devi@smoke.invalid";
// Built here, never written out as one value.
const STAND_IN = "stand in value for the requests smoke".replace(/ /g, "-");

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  const sent: any[] = [];
  const dialled: string[] = [];
  let counter = 0;
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const path = new URL(url).pathname.replace(/^\/v[\d.]+\//, "");
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: `59${n}`, display_phone_number: "+91 80311 49050", verified_name: "Request School", quality_rating: "GREEN" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates")) return reply(200, { data: [{ id: "1", name: "visit_note", language: "en", status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "Hi {{1}}, visit us on {{2}}. We have {{3}}." }] }] });
    if (path.endsWith("/messages")) {
      sent.push(JSON.parse(init.body as string));
      return reply(200, { messages: [{ id: `wamid.rq.${n}.${++counter}` }], contacts: [{ input: sent.at(-1).to }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  });
  const realLookup = dns.lookup;
  dns.lookup = (host: string, options?: unknown) => (String(host).endsWith(".smoke.example") ? Promise.resolve([{ address: "93.184.215.14", family: 4 }]) : realLookup(host, options));
  setTelephonyTransportForTests(async (_url, init: any) => {
    dialled.push(String(init.body));
    return { ok: true, status: 200, text: '{"status":"success","callid":"c1"}' } as any;
  });
  try {
    const tenantId = await make.workspace();
    const other = await make.workspace();
    const admin = await make.admin(tenantId);
    const otherAdmin = await make.admin(other);
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN", modules: { leads: "write", opportunities: "write", exports: "full" }, exports: true });
    const colleague = await make.person(tenantId, "colleague", { recordAccess: "OWN" });
    const viewer = await make.person(tenantId, "viewer", { recordAccess: "ALL", modules: { leads: "read", opportunities: "read" } });
    for (const key of ["COMMUNICATIONS_WHATSAPP", "TELEPHONY"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED')`, [randomUUID(), tenantId, key]);
    await q(`insert into "LeadStatusDefinition" (id, "tenantId", key, label, category, "order") values ($1, $3, 'NEW', 'New', 'OPEN', 1), ($2, $3, 'CONTACTED', 'Contacted', 'OPEN', 2)`, [randomUUID(), randomUUID(), tenantId]);
    await q(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, "isDefault", "updatedAt") values ($1, $2, 'EMAIL', 'Admissions', 'office@smoke.invalid', true, now())`, [randomUUID(), tenantId]);
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, 'second_number', 'Alternate mobile', 'TEXT', true, true, now())`, [randomUUID(), tenantId, make.of(tenantId).objects.lead]);
    const devi = await make.lead(rep, "Devi Rao", PHONE, EMAIL);
    const gita = await make.lead(rep, "Gita Shah", "+919811144455");
    const hers = await make.lead(colleague, "Esha Nair", "+919811199999", "esha@smoke.invalid");
    const outside = await make.lead(otherAdmin, "Farah Khan");
    const ownerOf = async (id: string) => (await q('select "ownerId" from "Lead" where id = $1', [id])).rows[0].ownerId;
    const statusOf = async (id: string) => (await q('select status from "Lead" where id = $1', [id])).rows[0].status;
    const request = async (id: string) => (await q('select * from "McpActionRequest" where id = $1', [id])).rows[0];
    const problem = async (run: () => Promise<unknown>) => run().then(() => "NONE", (error) => (error instanceof McpRequestError ? error.problem : `? ${error?.message}`));
    const opened = (person: Person, id: string) => as(person, () => openRequest(person, id));
    const confirm = (person: Person, id: string, shown: unknown) => as(person, () => confirmRequest(person, id, shown));
    const look = async (id: string) => { const seen = await opened(rep, id); assert.ok(seen.view && seen.shown, `can be opened: ${seen.blocked}`); return { view: seen.view, shown: seen.shown }; };
    const agree = async (id: string) => confirm(rep, id, (await look(id)).shown);

    // --- The switches ---
    const sensitive = MCP_TOOLS.filter((entry) => entry.level === "sensitive").map((entry) => entry.name);
    await make.open(admin, [rep, colleague, viewer], "CHANGE");
    const pass = (await connect(rep)).pass;
    const ask = (name: string, args: Record<string, unknown>) => tool(pass, name, args);
    const names = async (by: string) => ((await rpc(by, "tools/list")).json.result.tools as Array<{ name: string }>).map((entry) => entry.name);
    // The ones tried here. Those of other modules have their own smoke.
    const tried = ["change_owner", "update_records", "export_records", "send_email", "send_whatsapp_message", "start_call"];
    check(tried.every((name) => sensitive.includes(name)) && !(await names(pass)).some((name) => sensitive.includes(name)), "changes off: no such tool is listed");
    await as(admin, () => updateMcpWorkspaceSettings(admin, { changesEnabled: true }));
    const listed = await names(pass);
    check(tried.every((name) => listed.includes(name)), "changes on: listed");
    const asked = async (name: string, args: Record<string, unknown>) => {
      const answer = await ask(name, args);
      check(answer.ok && answer.data.status === "WAITING_FOR_CONFIRMATION" && answer.data.confirmIn.endsWith(answer.data.requestId), `${name} waits: ${answer.text}`);
      check(!/9811122233|devi@smoke|Devi Rao/.test(answer.raw), `${name}: the AI is told no name or contact`);
      return answer.data.requestId as string;
    };
    const refused = async (name: string, args: Record<string, unknown>, words: RegExp, label: string) => {
      const answer = await ask(name, args);
      check(!answer.ok && words.test(answer.text) && !/9811122233|devi@smoke/.test(answer.text), `${label}: ${answer.text}`);
    };

    // --- Change of owner ---
    await refused("change_owner", { recordType: "lead", recordIds: [devi, hers], newOwner: colleague.id, reason: "Moving" }, /1 lead not found/, "a colleague's lead");
    await refused("change_owner", { recordType: "lead", recordIds: [outside], newOwner: colleague.id, reason: "Moving" }, /not found/, "another workspace's lead");
    await refused("change_owner", { recordType: "lead", recordIds: [devi], newOwner: otherAdmin.id, reason: "Moving" }, /isn't an active user/, "another workspace's person");
    await refused("change_owner", { recordType: "lead", recordIds: Array.from({ length: 101 }, () => randomUUID()), newOwner: colleague.id, reason: "Moving" }, /recordIds/, "more than 100");
    const move = await asked("change_owner", { recordType: "lead", recordIds: [devi, `lead:${gita}`], newOwner: colleague.id, reason: "Moving to Pune" });
    check((await ownerOf(devi)) === rep.id, "nothing has changed");
    check((await ask("change_owner", { recordType: "lead", recordIds: [devi, gita], newOwner: colleague.id, reason: "Moving to Pune" })).data.requestId === move && (await as(rep, () => countWaitingRequests(rep))) === 1, "asking the same twice makes one request");
    const told = (await q(`select title, message, data from "Notification" where "tenantId" = $1 and "userId" = $2 and data ->> 'event' = 'MCP_REQUEST'`, [tenantId, rep.id])).rows;
    check(told.length === 1 && told[0].data.requestId === move && !/Devi|Gita|9811|Pune/.test(JSON.stringify(told)), "told once, without names or content");
    for (const [person, label] of [[colleague, "a colleague"], [admin, "a workspace admin"], [otherAdmin, "another workspace"]] as const) {
      check((await problem(() => opened(person, move))) === "NOT_FOUND" && (await problem(() => confirm(person, move, "x"))) === "NOT_FOUND" && (await problem(() => as(person, () => rejectRequest(person, move)))) === "NOT_FOUND", `${label} can't open, confirm or reject it`);
    }
    const first = await look(move);
    check(first.view.records.length === 2 && first.view.records.every((record) => record.after === "Smoke colleague" && record.before === "Smoke rep" && !record.changed) && first.view.facts.some((fact) => fact.value === "Moving to Pune"), "shows each record, old and new owner, and the reason");
    check((await problem(() => confirm(rep, move, undefined))) === "CHANGED" && (await problem(() => confirm(rep, move, "0".repeat(64)))) === "CHANGED" && (await ownerOf(devi)) === rep.id, "Confirm without what was shown doesn't count");
    await q('update "Lead" set name = $2 where id = $1', [devi, "Devi Rao Patil"]);
    check((await problem(() => confirm(rep, move, first.shown))) === "CHANGED", "a record that changed since it was shown: look again");
    const [one, two] = await Promise.allSettled([agree(move), agree(move)]);
    check([one, two].filter((entry) => entry.status === "fulfilled").length === 1, "Confirm pressed twice at once: runs once");
    check((await ownerOf(devi)) === colleague.id && (await ownerOf(gita)) === colleague.id && (await request(move)).state === "DONE", "done, for both");
    const line = (await q(`select "userId", metadata from "AuditLog" where "tenantId" = $1 and "entityId" = $2 order by "createdAt" desc limit 1`, [tenantId, devi])).rows[0];
    check(line.userId === rep.id && line.metadata?.source?.kind === "AI_APP", `history: the person, with the AI app: ${JSON.stringify(line)}`);
    check((await problem(() => confirm(rep, move, first.shown))) === "DECIDED" && (await problem(() => as(rep, () => rejectRequest(rep, move)))) === "DECIDED", "decided once");
    const state = (await ask("my_requests", {})).data.requests[0];
    check(state.requestId === move && state.state === "DONE" && /2 leads/.test(state.result), "the AI can read what came of it");
    await q('update "Lead" set "ownerId" = $1 where id = any($2)', [rep.id, [devi, gita]]);

    // --- The old owner changed in between: said, not hidden ---
    const second = await asked("change_owner", { recordType: "lead", recordIds: [devi], newOwner: colleague.id, reason: "Again" });
    await q('update "Lead" set "ownerId" = null where id = $1', [devi]);
    check(!(await opened(rep, second)).view && /open/.test((await opened(rep, second)).blocked ?? "") || !!(await opened(rep, second)).blocked, "a lead that is no longer theirs blocks it");
    check((await problem(() => confirm(rep, second, "x"))) === "BLOCKED" && (await ownerOf(devi)) === null, "and can't be confirmed");
    await as(rep, () => rejectRequest(rep, second));
    check((await request(second)).state === "REJECTED" && (await problem(() => confirm(rep, second, "x"))) === "DECIDED", "but can be rejected");
    await q('update "Lead" set "ownerId" = $1 where id = $2', [rep.id, devi]);

    // --- One field on many ---
    await refused("update_records", { recordType: "lead", recordIds: [devi], field: "phone", value: "+919999999999" }, /contact details|can't/i, "a phone field");
    await refused("update_records", { recordType: "lead", recordIds: [devi], field: "customFields.second_number", value: PHONE }, /contact details/, "a custom field that holds a number, whatever its key");
    await refused("update_records", { recordType: "lead", recordIds: [devi], field: "ownerId", value: colleague.id }, /./, "the owner isn't such a field");
    const many = await asked("update_records", { recordType: "lead", recordIds: [devi, gita], field: "status", value: "CONTACTED" });
    check(!JSON.stringify((await request(many)).payload).includes('"NEW"'), "the request keeps only a fingerprint of the old value");
    const plan = await look(many);
    check(plan.view.records.every((record) => record.after === "Contacted" && !!record.before), `old and new value: ${JSON.stringify(plan.view.records[0])}`);
    await q(`update "Lead" set status = 'OTHER' where id = $1`, [gita]);
    const after = await look(many);
    check(after.shown !== plan.shown && after.view.records.find((record) => record.id === gita)?.changed && after.view.warnings.length === 1, "a value that changed meanwhile is marked");
    check((await agree(many)).state === "DONE" && (await statusOf(devi)) === "CONTACTED" && (await statusOf(gita)) === "CONTACTED", "done");
    await refused("update_records", { recordType: "lead", recordIds: [devi], field: "status", value: "CONTACTED" }, /value already/, "nothing to do");

    // --- The saved content can't be exchanged ---
    const swap = await asked("update_records", { recordType: "lead", recordIds: [devi], field: "status", value: "NEW" });
    const was = await look(swap);
    await q(`update "McpActionRequest" set "payload" = jsonb_set("payload", '{ids}', to_jsonb(array[$2::text])) where id = $1`, [swap, hers]);
    check((await problem(() => confirm(rep, swap, was.shown))) === "BLOCKED" && /altered/.test((await opened(rep, swap)).blocked ?? ""), "content changed in the database: refused");
    await as(rep, () => rejectRequest(rep, swap));

    // --- Email ---
    await refused("send_email", { recordType: "lead", recordId: gita, subject: "Hi", text: "Hello" }, /no email address/, "no address");
    await refused("send_email", { recordType: "lead", recordId: hers, subject: "Hi", text: "Hello" }, /Not found/, "a colleague's lead");
    await refused("send_email", { recordType: "lead", recordId: devi, subject: "Hi {{lead.phone}}", text: "Hello" }, /placeholders/, "a placeholder");
    await refused("send_email", { recordType: "lead", recordId: devi, subject: "Hi", text: "Your number is [number hidden]" }, /hidden/, "hidden text sent back");
    const mail = await asked("send_email", { recordType: "lead", recordId: devi, subject: "Your visit", text: "Hello Devi,\nsee you on Monday.\n\nAdmissions" });
    const outbox = async () => (await q(`select recipient, subject, body from "CommunicationOutbox" where "tenantId" = $1`, [tenantId])).rows;
    check((await outbox()).length === 0, "not sent yet");
    const letter = await look(mail);
    check(letter.view.message?.to === EMAIL && letter.view.message.subject === "Your visit" && /Hello Devi,[\s\S]*see you on Monday/.test(letter.view.message.body), `the person sees the address and the whole text: ${JSON.stringify(letter.view.message)}`);
    check((await agree(mail)).state === "DONE" && (await outbox()).length === 1 && (await outbox())[0].recipient === EMAIL && (await outbox())[0].body === letter.view.message!.body, "what was shown is what is queued");
    const stop = await asked("send_email", { recordType: "lead", recordId: devi, subject: "Second", text: "Hello again" });
    await q('update "Lead" set "doNotEmail" = true where id = $1', [devi]);
    check(/Do not Email/.test((await opened(rep, stop)).blocked ?? "") && (await problem(() => confirm(rep, stop, "x"))) === "BLOCKED" && (await outbox()).length === 1, "Do not Email set meanwhile: blocked");
    await q('update "Lead" set "doNotEmail" = false where id = $1', [devi]);
    await q('update "Lead" set email = $2 where id = $1', [devi, "new@smoke.invalid"]);
    check((await look(stop)).view.warnings.some((entry) => /address changed/.test(entry)), "another address meanwhile: said");
    const roleOf = async (modules: Record<string, string>) => q(`update "Role" set permissions = jsonb_set(permissions, '{modules}', $2::jsonb) where id = $1`, [rep.roleId, JSON.stringify(modules)]);
    const { shown: stopShown } = await look(stop);
    await roleOf({ leads: "none", opportunities: "write", exports: "full" });
    check((await problem(() => confirm(rep, stop, stopShown))) === "BLOCKED" && !(await opened(rep, stop)).view && (await outbox()).length === 1, "the role's access to leads taken away meanwhile: nothing is shown or sent");
    await roleOf({ leads: "write", opportunities: "write", exports: "full" });
    await as(rep, () => rejectRequest(rep, stop));

    // --- WhatsApp ---
    const adminUser = (await getActingUserById(admin.id)) as any;
    const account = await as(admin, () => createMetaConnection(adminUser, { name: "Main", accountId: `49${n}`, accessToken: STAND_IN, appSecret: STAND_IN }));
    await as(admin, () => syncTemplates(adminUser, account.id));
    const [template] = await as(admin, () => listTemplatesForAdmin(adminUser)) as any[];
    await as(admin, () => updateTemplate(adminUser, template.id, { variables: { "body.1": { source: "lead.name", editable: false }, "body.2": { source: "none", editable: true }, "body.3": { source: "lead.phone", editable: false } } } as any));
    const offered = await ask("list_whatsapp_templates", { leadId: devi });
    check(offered.ok && offered.data.templates.length === 1 && offered.data.templates[0].blanks.map((blank: any) => blank.key).join() === "body.2" && !/9811122233|98111 22233/.test(offered.raw), `templates, without the number in the text: ${offered.text}`);
    check(!(await tool(pass, "list_whatsapp_templates", { leadId: hers })).ok, "not for a colleague's lead");
    await refused("send_whatsapp_message", { leadId: devi, text: "Hello" }, /24|template/i, "plain text outside the 24 hours");
    await refused("send_whatsapp_message", { leadId: devi, templateId: template.id }, /body\.2|empty: 2/, "an empty blank");
    await refused("send_whatsapp_message", { leadId: devi, templateId: template.id, values: { "body.2": "Monday", "body.1": "Someone" } }, /can't be filled in/, "a locked blank");
    await refused("send_whatsapp_message", { leadId: hers, templateId: template.id, values: { "body.2": "Monday" } }, /Not found/, "a colleague's lead");
    const chat = await asked("send_whatsapp_message", { leadId: devi, templateId: template.id, values: { "body.2": "Monday" } });
    const shownChat = await look(chat);
    check(shownChat.view.message?.body.includes("visit us on Monday") && shownChat.view.message.body.includes("Devi Rao Patil") && /98111/.test(shownChat.view.message.to), `the whole message, to whom: ${JSON.stringify(shownChat.view.message)}`);
    check(sent.length === 0, "not sent yet");
    const [a, b] = await Promise.allSettled([agree(chat), agree(chat)]);
    check([a, b].filter((entry) => entry.status === "fulfilled").length === 1 && sent.length === 1 && sent[0].to === PHONE, "sent once, to the lead's own number");

    // --- Export ---
    await refused("export_records", { recordType: "lead", filters: [{ field: "phone", operator: "contains", value: "98111" }] }, /no records match|can't be filtered/i, "a search for a hidden number says nothing");
    await refused("export_records", { recordType: "lead", filters: [{ field: "nonsense", value: "x" }] }, /nonsense/, "an unknown condition never widens the file");
    const file = await asked("export_records", { recordType: "lead", filters: [{ field: "status", value: "CONTACTED" }] });
    check((await look(file)).view.facts.some((fact) => fact.label === "Conditions" && fact.value === "status equals CONTACTED"), "the conditions are shown");
    const made = await agree(file);
    check(made.state === "DONE", made.message);
    const job = (await q('select "userId", filters::text as filters, "moduleName" from "ExportRequest" where "tenantId" = $1', [tenantId])).rows;
    check(job.length === 1 && job[0].userId === rep.id && job[0].filters.includes("CONTACTED") && job[0].moduleName === "LEADS", "one file, for the person, with the same conditions");

    // --- Calls ---
    await refused("start_call", { recordType: "lead", recordId: hers }, /Not found/, "a colleague's lead");
    await as(admin, () => saveTelephonySettingsForTenant(adminUser, {
      provider: "custom", customProviderName: "Smoke dialler", isActive: true, clickToCallUrl: "https://dialer.smoke.example/api/outboundcall", clickToCallMethod: "POST", clickToCallRequestType: "FORM",
      clickToCallTemplate: "custnumber={{lead.phone.national}}&refid={{call.id}}", clickToCallResponseKeyword: "success", clickToCallResponseCallIdPath: "callid", callingQuietHours: { enabled: false },
    } as any));
    const call = await asked("start_call", { recordType: "lead", recordId: devi });
    check(dialled.length === 0, "asking and looking don't dial");
    const { shown: callShown } = await look(call);
    await roleOf({ leads: "none", opportunities: "write", exports: "full" });
    check((await problem(() => confirm(rep, call, callShown))) === "BLOCKED" && !(await opened(rep, call)).view, "the role's access to leads taken away meanwhile: no call");
    await roleOf({ leads: "write", opportunities: "write", exports: "full" });
    check(dialled.length === 0, "still not");
    check((await agree(call)).state === "DONE" && dialled.length === 1 && dialled[0].includes("9811122233"), "dialled once, to the stored number");
    await q('update "Lead" set "doNotCall" = true where id = $1', [devi]);
    await refused("start_call", { recordType: "lead", recordId: devi }, /Do not Call/, "Do not Call");

    // --- Access taken away before Confirm ---
    const later = async (label: string, take: () => Promise<unknown>, giveBack: () => Promise<unknown>) => {
      const id = await asked("update_records", { recordType: "lead", recordIds: [devi], field: "source", value: `Fair ${++counter}` });
      const { shown } = await look(id);
      await take();
      check((await problem(() => confirm(rep, id, shown))) === "BLOCKED" && !(await opened(rep, id)).view && (await request(id)).state === "WAITING", `${label}: can't be confirmed, and its content isn't shown`);
      await giveBack();
      await as(rep, () => rejectRequest(rep, id));
    };
    await later("the person's access set to Read only", () => as(admin, () => setMcpUserAccess(admin, { userIds: [rep.id], level: "READ" })), () => as(admin, () => setMcpUserAccess(admin, { userIds: [rep.id], level: "CHANGE" })));
    await later("changes switched off for the workspace", () => as(admin, () => updateMcpWorkspaceSettings(admin, { changesEnabled: false })), () => as(admin, () => updateMcpWorkspaceSettings(admin, { changesEnabled: true })));
    await later("the module switched off", () => q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]), () => q(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]));
    const roleWas = (await q('select permissions from "Role" where id = $1', [rep.roleId])).rows[0].permissions;
    const readOnly = await asked("update_records", { recordType: "lead", recordIds: [devi], field: "source", value: "Role" });
    const roleShown = (await look(readOnly)).shown;
    await q('update "Role" set permissions = $2 where id = $1', [rep.roleId, JSON.stringify({ ...roleWas, modules: { ...roleWas.modules, leads: "read" } })]);
    const roleAnswer = await confirm(rep, readOnly, roleShown).then((done) => done.state as string, (error) => error.problem as string);
    check(["FAILED", "BLOCKED"].includes(roleAnswer) && (await q('select source from "Lead" where id = $1', [devi])).rows[0].source !== "Role", `the role made view-only: not done (${roleAnswer})`);
    await q('update "Role" set permissions = $2 where id = $1', [rep.roleId, JSON.stringify(roleWas)]);

    // --- Time, limit, disconnect ---
    const old = await asked("update_records", { recordType: "lead", recordIds: [devi], field: "source", value: "Late" });
    const oldShown = (await look(old)).shown;
    await q(`update "McpActionRequest" set "expiresAt" = now() - interval '1 second' where id = $1`, [old]);
    check((await problem(() => confirm(rep, old, oldShown))) === "DECIDED" && (await opened(rep, old)).state === "EXPIRED" && (await opened(rep, old)).view === null, "expired after its 24 hours");
    const waiting = await as(rep, () => countWaitingRequests(rep));
    for (let index = waiting; index < 20; index++) assert.ok((await ask("update_records", { recordType: "lead", recordIds: [devi], field: "source", value: `Fill ${index}` })).ok);
    await refused("update_records", { recordType: "lead", recordIds: [devi], field: "source", value: "One more" }, /already waiting/, "at most 20 waiting");
    const lists = await as(rep, () => listRequests(rep, "WAITING"));
    const past = await as(rep, () => listRequests(rep, "DECIDED"));
    check(lists.requests.length === 20 && lists.requests.every((entry) => entry.from === "Claude") && past.requests.length > 8 && !/Devi|98111\d{5}/.test(JSON.stringify([lists, past])), "the two lists");
    check((await as(colleague, () => listRequests(colleague, "WAITING"))).requests.length === 0, "a colleague's list has none of them");
    const last = lists.requests[0].id;
    const lastShown = (await look(last)).shown;
    await closeMcpConnection(tenantId, (await request(last)).connectionId, "BY_PERSON");
    check((await problem(() => confirm(rep, last, lastShown))) === "BLOCKED", "disconnected: its waiting requests can't be confirmed");

    // --- A view-only role, and the log ---
    const looking = (await connect(viewer)).pass;
    for (const [name, args] of [["change_owner", { recordType: "lead", recordIds: [devi], newOwner: colleague.id, reason: "Moving" }], ["update_records", { recordType: "lead", recordIds: [devi], field: "status", value: "NEW" }]] as const) {
      check(!(await tool(looking, name, args)).ok, `a view-only role can't ask for ${name}`);
    }
    const log = (await q(`select "tool", "outcome", asked::text as asked from "McpActivity" where "tenantId" = $1 and "level" = 'SENSITIVE'`, [tenantId])).rows;
    check(log.some((entry: any) => entry.tool === "send_email" && entry.outcome === "OK" && entry.asked.includes("confirmed")) && log.some((entry: any) => entry.asked.includes("rejected")) && !/Monday|Pune|devi@|98111\d{5}/.test(JSON.stringify(log)), "asking, confirming and rejecting are in the log, without content");
    console.log(`mcp-requests-smoke: ${checks} checks passed`);
  } finally {
    setMetaHttpForTests(null);
    setTelephonyTransportForTests(null);
    dns.lookup = realLookup;
    // Children before parents, without a hand-kept list: again over every workspace table until nothing is left.
    const tables = (await q(`select c.table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'public' and c.column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).rows.map((row) => row.name as string);
    let gone = false;
    for (let round = 0; round < 6 && !gone; round++) {
      for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [make.tenants]).catch(() => undefined);
      gone = await q(`delete from "Tenant" where id = any($1::text[])`, [make.tenants]).then(() => true, () => false);
    }
    if (!gone) console.error("clean-up: the temporary workspaces were not fully removed");
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
