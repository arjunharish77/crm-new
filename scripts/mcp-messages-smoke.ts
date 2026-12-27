/**
 * Local-only real-database check of the AI-app tools for the workspace's lists, messages, WhatsApp chats, the
 * timeline and calls (26 Dec 2026, docs/crm/modules/mcp.md): own records only, one role with each module
 * closed, the workspace's switches, hidden fields, and no number, address, recording or provider data in any
 * answer. Temporary workspaces, removed afterwards. Run: tsx scripts/mcp-messages-smoke.ts
 */
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import assert from "node:assert/strict";
import { writeSentSnapshot } from "../src/lib/server/comm-sent-snapshots";
import { resolveMcpPerson, type McpCaller } from "../src/lib/server/mcp/access";
import { runTool, toolsFor } from "../src/lib/server/mcp/run-tool";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { deletePrivateFile } from "../src/lib/storage/file-storage";
import { callsModule } from "../src/mcp/modules/calls";
import { messagesModule } from "../src/mcp/modules/messages";
import { referenceModule } from "../src/mcp/modules/reference";
import { findTool } from "../src/mcp/registry";
import { as, CLAUDE_IP, connect, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const NUMBER = "+919811122233";
const ADDRESS = "devi.mcp@smoke.invalid";
const TOOLS = [referenceModule, messagesModule, callsModule].flatMap((entry) => entry.tools);
// Also before the three modules are listed in the registry.
const find = (name: string) => TOOLS.find((entry) => entry.name === name) ?? findTool(name);
const MISSING = "Not found, or this account can't open it.";
const UNAVAILABLE = "This tool isn't available to this account.";
const NOT_ALLOWED = "This account isn't allowed to do that.";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const storageKeys: string[] = [];
  let failure: unknown = null;
  try {
    // --- Workspaces, people and the workspace's own lists ---
    const [tenantId, other, bare] = [await make.workspace(), await make.workspace("MCP smoke other"), await make.workspace("MCP smoke bare")];
    for (const [tenant, status] of [[tenantId, "ENABLED"], [other, "ENABLED"], [bare, "DISABLED"]]) for (const key of ["TELEPHONY", "COMMUNICATIONS_WHATSAPP", "PRODUCT_CATALOG"]) {
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, $4) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenant, key, status]);
    }
    const [admin, otherAdmin, bareAdmin] = [await make.admin(tenantId), await make.admin(other), await make.admin(bare)];
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const without = async (module: string) => make.person(tenantId, `no-${module}`, { recordAccess: "ALL", modules: { [module]: "none" } });
    const [noLeads, noDeals, noActivities, noReports] = [await without("leads"), await without("opportunities"), await without("activities"), await without("reports")];
    const noRecords = await make.person(tenantId, "no-records", { recordAccess: "ALL", modules: { leads: "none", opportunities: "none" } });
    // Sees every lead, but not its budget; and no opportunity type.
    const limited = await make.person(tenantId, "limited", { recordAccess: "ALL" });
    const phoneless = await make.person(tenantId, "phoneless", { recordAccess: "ALL" });
    const noNames = await make.person(tenantId, "nonames", { recordAccess: "ALL" });
    const partner = await make.person(tenantId, "partner", { recordAccess: "OWN", isPartnerRole: true });
    const left = await make.person(tenantId, "left", { recordAccess: "OWN" });
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [left.id]);
    const nameless = await make.person(tenantId, "nameless", { recordAccess: "OWN" });
    await q(`update "User" set name = 'someone@smoke.invalid', phone = $2 where id = $1`, [nameless.id, NUMBER]);
    const numbered = await make.person(tenantId, "numbered", { recordAccess: "OWN" });
    await q(`update "User" set name = 'Nia 98111 22233' where id = $1`, [numbered.id]);
    const kind = make.of(tenantId);
    const field = async (object: "lead" | "opportunity" | "activity", key: string, label: string, type: string, more: { options?: unknown; required?: boolean; typeId?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "isRequired", "entityTypeId", "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, true, now())`,
        [id, tenantId, kind.objects[object], key, label, type, more.options ? JSON.stringify(more.options) : null, !!more.required, more.typeId ?? null]);
      return id;
    };
    await field("lead", "budget", "Budget secret", "TEXT");
    await field("lead", "city", "City", "DROPDOWN", { options: ["Pune", { value: "GOA", label: "Goa" }], required: true });
    await field("lead", "marks", "Marks", "NUMBER");
    await field("lead", "visit", "Visit day", "DATE");
    await field("lead", "hostel", "Hostel", "BOOLEAN");
    await field("lead", "hobbies", "Hobbies", "MULTI_SELECT", { options: ["Chess", "Music"] });
    await field("lead", "alt_mobile", "Second line", "TEXT");
    await field("lead", "aadhaar", "Aadhaar number", "TEXT");
    await field("opportunity", "campus", "Campus", "TEXT");
    await field("opportunity", "seat", "Seat", "TEXT", { typeId: kind.opportunityType });
    await field("activity", "mood", "Mood", "TEXT");
    const [altOfVisit, room] = [await field("activity", "other_mobile", "Reach at", "TEXT"), await field("activity", "room", "Room", "TEXT", { typeId: kind.activityType })];
    const template = async (person: Person, permissions: unknown) => {
      const id = randomUUID();
      await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `MCP ${id.slice(0, 6)}`, JSON.stringify(permissions)]);
      await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [person.id, id]);
    };
    await template(limited, { fieldPermissions: { lead: { budget: "hidden", company: "readonly" } }, actions: { [`opportunity:${kind.opportunityType}`]: { view: false }, [`activity:${kind.activityType}`]: { view: false } } });
    await template(phoneless, { fieldPermissions: { lead: { phone: "hidden" } } });
    await template(noNames, { fieldPermissions: { lead: { name: "hidden" } } });
    const team = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name, "leadId") values ($1, $2, 'Admissions', $3), ($4, $2, 'Closed team', null)`, [team, tenantId, admin.id, randomUUID()]);
    await q(`update "Team" set "isActive" = false where "tenantId" = $1 and name = 'Closed team'`, [tenantId]);
    await q(`update "User" set "teamId" = $2 where id = $1`, [rep.id, team]);
    const [catalog, university, program, oldProgram, intake] = Array.from({ length: 5 }, () => randomUUID());
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Catalogue')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name, city) values ($1, $2, $3, 'Smoke University', 'Jaipur')`, [university, tenantId, catalog]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name, level, "isActive") values ($1, $3, $4, 'Online MBA', 'POSTGRADUATE', true), ($2, $3, $4, 'Old BCom', 'UNDERGRADUATE', false)`, [program, oldProgram, tenantId, university]);
    await q(`insert into "Course" (id, "tenantId", "programId", name, "isActive") values ($1, $3, $4, 'Finance', true), ($2, $3, $4, 'Dropped course', false)`, [randomUUID(), randomUUID(), tenantId, program]);
    await q(`insert into "Intake" (id, "tenantId", "programId", name, "startDate", "isActive") values ($1, $3, $4, 'January 2027', '2027-01-15', true), ($2, $3, $4, 'Closed intake', '2026-01-15', false)`, [intake, randomUUID(), tenantId, program]);
    await q(`insert into "FeePlan" (id, "tenantId", "programId", "intakeId", name, currency, "tuitionFeeTotal") values ($1, $2, $3, $4, 'Full fee', 'INR', 150000)`, [randomUUID(), tenantId, program, intake]);
    const [group, outcome, sub, oldOutcome] = Array.from({ length: 4 }, () => randomUUID());
    await q(`insert into "DispositionGroup" (id, "tenantId", name) values ($1, $2, 'Reached')`, [group, tenantId]);
    await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", "parentOutcomeId", name, "isActive", "requiredFields") values ($1, $4, $5, null, 'Interested', true, '["callbackAt"]'), ($2, $4, $5, $1, 'Wants a visit', true, '[]'), ($3, $4, $5, null, 'Retired outcome', false, '[]')`, [outcome, sub, oldOutcome, tenantId, group]);
    await q(`insert into "DispositionField" (id, "tenantId", key, label, type, options) values ($1, $2, 'language', 'Language', 'DROPDOWN', '["Hindi","English"]')`, [randomUUID(), tenantId]);

    // --- Records, and what was sent, said and called ---
    const devi = await make.lead(rep, "Devi Rao", NUMBER, ADDRESS, { source: "Website" });
    const hers = await make.lead(admin, "Esha Nair", "+919811199999", "esha.mcp@smoke.invalid");
    const outside = await make.lead(otherAdmin, "Farah Khan", "+919811188888");
    const deal = await make.opportunity(rep, devi, "Devi MBA", { amount: 1000 });
    const herDeal = await make.opportunity(admin, hers, "Esha BCA");
    const visit = await make.activity(rep, devi, `Visited. Asked to call ${NUMBER} or write to ${ADDRESS}`);
    for (const [definition, value] of [[altOfVisit, "55512"], [room, "B12"]]) await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueString", "updatedAt") values ($1, $2, $3, $4, 'ACTIVITY', $5, now())`, [randomUUID(), tenantId, definition, visit, value]);
    await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", mentions, "isPinned", "createdAt", "updatedAt") values ($1, $2, 'LEAD', $3, $4, $5, '{}', true, now(), now())`, [randomUUID(), tenantId, devi, `Father: 98111 22233, ${ADDRESS}`, rep.id]);
    await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before) values ($1, $2, $3, 'DELETE', 'NOTE', $4, $5)`, [randomUUID(), tenantId, rep.id, randomUUID(), JSON.stringify({ entityType: "LEAD", entityId: devi, content: "Deleted words", authorId: rep.id })]);
    const emailType = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "systemKey", "isSystem", "updatedAt") values ($1, $2, $3, 'Email', 'EMAIL', true, now())`, [emailType, tenantId, kind.objects.activity]);
    const message = async (by: Person, link: { lead?: string; deal?: string } | null, text: string, more: { channel?: string; activity?: boolean; event?: boolean; own?: boolean } = {}) => {
      const [id, activityId] = [randomUUID(), more.activity ? randomUUID() : null];
      const [entityType, entityId] = link?.lead ? ["LEAD", link.lead] : link?.deal ? ["OPPORTUNITY", link.deal] : [null, null];
      if (activityId) await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", notes, "leadId", "opportunityId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
        [activityId, by.tenantId, make.of(by.tenantId).objects.activity, by.tenantId === tenantId ? emailType : make.of(by.tenantId).activityType, more.own ? null : `Subject: About ${text}\nTo: ${ADDRESS}\n\n${text}`, link?.lead ?? null, link?.deal ?? null, by.id]);
      await q(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, status, dispatcher, "entityType", "entityId", "createdBy", "activityId", "providerMessageId", payload, category, "sentAt", "updatedAt")
               values ($1, $2, $3, $4, $5, $6, 'SENT', coalesce($7, 'LEGACY'), $8, $9, $10, $11, 'provider-id-1', '{"provider":"payload-word"}', $12, now(), now())`,
        [id, by.tenantId, more.channel ?? "EMAIL", more.channel ? NUMBER : ADDRESS, `About ${text}`, more.own ? "" : text, more.own ? "COMM_SERVICE" : null, entityType, entityId, by.id, activityId, more.own ? "BUSINESS_COMMUNICATION" : null]);
      if (more.event) await q(`insert into "CommunicationDeliveryEvent" (id, "tenantId", "outboxId", channel, "eventType", "entityType", "entityId", "providerPayload") values ($1, $2, $3, $4, 'SENT', $5, $6, '{"provider":"payload-word"}')`, [randomUUID(), by.tenantId, id, more.channel ?? "EMAIL", entityType, entityId]);
      return id;
    };
    const plain = await message(rep, { lead: devi }, `the fee of BUDGETWORD, reply to ${ADDRESS} or ${NUMBER} https://crm.smoke.invalid/unsubscribe/abcdefgh1234 https://crm.smoke.invalid/t/c/token-word`, { activity: true });
    const sms = await message(rep, { lead: devi }, `your visit, call 98111-22233`, { channel: "SMS", event: true });
    const unlinked = await message(rep, { lead: devi }, "never shown");
    const system = await message(admin, null, "a report nobody asked for");
    const sealed = await message(rep, { lead: devi }, "BUDGETWORD plan", { activity: true, own: true });
    const herMessage = await message(admin, { lead: hers }, "for Esha", { activity: true });
    const herDealMessage = await message(admin, { deal: herDeal }, "for the BCA", { activity: true });
    const outsideMessage = await message(otherAdmin, { lead: outside }, "for Farah", { activity: true });
    const snapshot = await as(rep, () => writeSentSnapshot({
      tenantId, messageRef: sealed, category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: devi }, subject: "BUDGETWORD plan", html: `<p>Dear Devi, your plan is <b>SEALEDWORD</b>. Call ${NUMBER}.</p>`, text: null,
      headers: { from: "Smoke School <hello@school.invalid>", to: [ADDRESS] }, compliance: { unsubscribe: "NONE" } as any, createdBy: rep.id,
    }));
    storageKeys.push(snapshot.storageKey);
    await q(`update "CommunicationOutbox" set "snapshotId" = $2 where id = $1`, [sealed, snapshot.snapshotId]);
    const chat = async (tenant: string, leadId: string | null, phone: string, name: string | null, lines: Array<["IN" | "OUT", string]>) => {
      const [connection, number, id] = [randomUUID(), randomUUID(), randomUUID()];
      await q(`insert into public."WhatsAppConnection" (id, "tenantId", provider, name, "accountId", secrets) values ($1, $2, 'META', 'Main', $3, '{}')`, [connection, tenant, `acct-${connection.slice(0, 12)}`]);
      await q(`insert into public."WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "verifiedName") values ($1, $2, $3, $4, '+91 80311 28040', 'Smoke School')`, [number, tenant, connection, `num-${number.slice(0, 12)}`]);
      await q(`insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "contactName", "leadId", "lastInboundAt", "lastReceivedAt", "lastMessageAt", "waitingSince") values ($1, $2, $3, $4, $5, $6, now(), now(), now(), now())`, [id, tenant, number, phone, name, leadId]);
      for (const [index, [direction, body]] of lines.entries()) await q(`insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, status, source, "occurredAt") values ($1, $2, $3, $4, 'TEXT', $5, $6, $7, date_trunc('second', now()) - make_interval(mins => $8))`,
        [randomUUID(), tenant, id, direction, body, direction === "IN" ? "RECEIVED" : "READ", direction === "IN" ? "CUSTOMER" : "USER", lines.length - index]);
      return id;
    };
    const deviChat = await chat(tenantId, devi, NUMBER, "Devi 9811122233", [["IN", "First words"], ["OUT", `Hi Devi, write to ${ADDRESS}`], ["IN", `My other number: 98111 22233`]]);
    const herChat = await chat(tenantId, hers, "+919811199999", null, [["IN", "Hello from Esha"]]);
    const strangerChat = await chat(tenantId, null, "+919811177777", "98111 77777", [["IN", "Who is this?"]]);
    const mailChat = await chat(tenantId, null, "+919811166666", "ravi.lead@gmail.com", [["IN", "Info please"]]);
    const outsideChat = await chat(other, outside, "+919811188888", null, [["IN", "Hello from Farah"]]);
    const call = async (by: Person, link: { lead?: string; deal?: string }) => {
      const id = randomUUID();
      await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "leadId", "opportunityId", "fromNumber", "toNumber", "recordingUrl", transcript, metadata, "startedAt", "endedAt")
               values ($1, $2, 'plivo', $3, 'OUTBOUND', 'completed', 200, $4, $5, $6, '+918031128040', $7, 'https://recording.invalid/secret-tape', 'TRANSCRIPTWORD', '{"provider":"payload-word"}', now(), now())`,
        [id, by.tenantId, `provider-call-${id}`, by.id, link.lead ?? null, link.deal ?? null, NUMBER]);
      return id;
    };
    const [deviCall, herCall, herDealCall, outsideCall, looseCall] = [await call(rep, { lead: devi, deal }), await call(admin, { lead: hers }), await call(admin, { deal: herDeal }), await call(otherAdmin, { lead: outside }), await call(admin, {})];
    for (const [callId, leadId, by, text] of [[deviCall, devi, rep.id, `Call father on ${NUMBER}`], [herCall, hers, admin.id, "Esha only"]]) {
      await q(`insert into "CallDisposition" (id, "tenantId", "callLogId", "leadId", "dispositionOutcomeId", "interestLevel", notes, "nextAction", "createdBy", "fieldValues") values ($1, $2, $3, $4, $5, 'HOT', $6, $6, $7, '{"language":"FIELDVALUEWORD"}')`, [randomUUID(), tenantId, callId, leadId, sub, text, by]);
    }

    // --- Callers ---
    await make.open(admin, [admin, rep, noLeads, noDeals, noActivities, noReports, noRecords, limited, phoneless, noNames]);
    await make.open(otherAdmin, [otherAdmin]);
    await make.open(bareAdmin, [bareAdmin]);
    const passes = new Map<string, string>();
    for (const person of [admin, rep, noLeads, noDeals, noActivities, noReports, noRecords, limited, phoneless, noNames, otherAdmin, bareAdmin]) passes.set(person.id, (await connect(person)).pass);
    const caller = (person: Person) => resolveMcpPerson(passes.get(person.id)!, CLAUDE_IP);
    const everything: string[] = [];
    const ask = async (who: Person | McpCaller, name: string, args: Record<string, unknown> = {}) => {
      const answer = await runTool("kind" in who ? who : await caller(who), name, args, find);
      everything.push(answer.text);
      return { ...answer, data: answer.ok ? JSON.parse(answer.text) : null };
    };
    const asked = async (who: Person | McpCaller, name: string, args: Record<string, unknown> = {}) => {
      const answer = await ask(who, name, args);
      assert.ok(answer.ok, `${name} ${JSON.stringify(args)}: ${answer.text}`);
      return answer;
    };
    const refuses = async (who: Person | McpCaller, name: string, args: Record<string, unknown>, words: string | RegExp, label: string) => {
      const answer = await ask(who, name, args);
      check(!answer.ok && (typeof words === "string" ? answer.text === words : words.test(answer.text)), `${label}: ${answer.text.slice(0, 300)}`);
    };
    const leadOf = (id: string) => ({ recordType: "LEAD", recordId: id });
    const dealOf = (id: string) => ({ recordType: "OPPORTUNITY", recordId: id });

    // --- The workspace's lists ---
    const statuses = await asked(rep, "list_lead_statuses");
    check(statuses.data.statuses.some((row: any) => row.key === "NEW" && row.label && row.category === "OPEN"), "lead statuses");
    const types = await asked(rep, "list_opportunity_types");
    check(types.data.types.length === 1 && types.data.types[0].stages.map((row: any) => row.name).join() === "Applied,Enrolled" && types.data.types[0].stages[1].closed === true, "opportunity types with their stages in order");
    const kinds = (await asked(rep, "list_activity_types")).data.types;
    check(kinds.find((row: any) => row.id === kind.activityType).canLog === true && kinds.find((row: any) => row.id === emailType).canLog === false, "activity types, and which can be logged by hand");
    check(!(await asked(limited, "list_opportunity_types")).data.types.length && !(await asked(limited, "list_activity_types")).data.types.some((row: any) => row.id === kind.activityType), "types a permission template closes are left out");
    const people = await asked(rep, "list_users", { limit: 50 });
    const names = people.data.users.map((row: any) => row.name);
    check(people.data.users.find((row: any) => row.id === rep.id).me === true && people.data.users.filter((row: any) => row.me).length === 1 && people.data.users.find((row: any) => row.id === rep.id).team.name === "Admissions", "people, with their team and who I am");
    check(![partner.id, left.id, otherAdmin.id].some((id) => people.data.users.some((row: any) => row.id === id)), "not a partner, someone who left, or another workspace");
    check(names.includes("(no name)") && names.includes("Nia [number hidden]") && people.data.users.every((row: any) => Object.keys(row).every((key) => ["id", "name", "team", "me"].includes(key))), "never an email, a phone or a role");
    check((await asked(rep, "list_users", { search: "98111" })).data.total === 0 && (await asked(rep, "list_users", { search: "someone@" })).data.total === 0 && (await asked(rep, "list_users", { search: "nia" })).data.total === 1, "a hidden number in a name can't be searched");
    check((await asked(rep, "list_users", { teamId: team })).data.total === 1 && (await asked(rep, "list_users", { page: 2, limit: 1 })).data.users.length === 1, "by team, by page");
    const teams = (await asked(rep, "list_teams")).data.teams;
    check(teams.length === 1 && teams[0].leader.id === admin.id && teams[0].people === 1, "teams in use");
    const courses = (await asked(rep, "list_courses")).data;
    check(courses.total === 1 && courses.programs[0].university.name === "Smoke University" && (await asked(rep, "list_courses", { search: "jaipur" })).data.total === 1 && (await asked(rep, "list_courses", { search: "bcom" })).data.total === 0, "courses on offer");
    const one = (await asked(rep, "list_courses", { programId: program })).data;
    check(one.courses.length === 1 && one.intakes.length === 1 && one.intakes[0].startDate === "2027-01-15" && one.fees[0].tuitionFeeTotal === 150000 && one.fees[0].intake.name === "January 2027", "a program's courses, intakes and fees");
    await refuses(rep, "list_courses", { programId: oldProgram }, MISSING, "a program no longer offered");
    const outcomes = (await asked(rep, "list_call_outcomes")).data;
    check(outcomes.groups[0].outcomes.length === 1 && outcomes.groups[0].outcomes[0].required.join() === "callbackAt" && outcomes.groups[0].outcomes[0].subOutcomes[0].id === sub && outcomes.groups[0].outcomes[0].subOutcomeRequired === true, "call outcomes with what they need");
    check(outcomes.fields.some((row: any) => row.key === "language" && row.choices.length === 2 && row.ownField), "and the workspace's own fields for them");

    // --- describe_fields, against the lists' own filters ---
    const fields = (await asked(rep, "describe_fields", { recordType: "LEAD" })).data;
    const about = (list: any[], name: string) => list.find((row) => row.field === name);
    check(about(fields.customFields, "customFields.city").required === true && about(fields.customFields, "customFields.city").choices.join() === "Pune,GOA" && about(fields.customFields, "customFields.city").key === "city", "a custom field with its choices");
    check(about(fields.fields, "phone").canRead === false && about(fields.fields, "phone").canFilter === false && about(fields.fields, "phone").canChange === true, "a phone may be set, not read, where contacts are hidden from AI apps");
    check(about(fields.customFields, "customFields.alt_mobile").canRead === false && about(fields.customFields, "customFields.aadhaar").canRead === false && about(fields.customFields, "customFields.marks").canRead === true, "nor any field that names a number or an identity document");
    const seen = await asked(limited, "describe_fields", { recordType: "LEAD" });
    check(!/budget/i.test(seen.text) && about(seen.data.fields, "company").canChange === false && about(seen.data.fields, "company").canRead === true, "a field hidden from the role isn't named at all; a read-only one can't be changed");
    check(!/Seat/.test((await asked(rep, "describe_fields", { recordType: "OPPORTUNITY" })).text) && /customFields\.seat/.test((await asked(rep, "describe_fields", { recordType: "OPPORTUNITY", typeId: kind.opportunityType })).text), "a type's own fields come with the type");
    const visitFields = (await asked(rep, "describe_fields", { recordType: "ACTIVITY", typeId: kind.activityType })).data;
    check(about(visitFields.customFields, "customFields.room").canFilter === false && about(visitFields.customFields, "customFields.other_mobile").canRead === false, "activity fields, which lists can't filter by");
    for (const [who, args] of [[limited, { recordType: "OPPORTUNITY", typeId: kind.opportunityType }], [limited, { recordType: "ACTIVITY", typeId: kind.activityType }], [rep, { recordType: "OPPORTUNITY", typeId: randomUUID() }], [rep, { recordType: "LEAD", typeId: kind.opportunityType }], [otherAdmin, { recordType: "OPPORTUNITY", typeId: kind.opportunityType }]] as const) await refuses(who, "describe_fields", args, MISSING, "a type this account can't see");
    const columnsOf = (file: string, name: string) => {
      const source = readFileSync(new URL(`../src/lib/repositories/${file}`, import.meta.url), "utf8").split(`const ${name} = new Map`)[1].split("\n]);")[0];
      return [...source.matchAll(/^ {2}\["([A-Za-z]+)"/gm)].map((match) => match[1]).filter((column) => column !== "id" && !column.startsWith("predictive"));
    };
    for (const [recordType, list, file, name] of [["LEAD", "list_leads", "leads-postgres.ts", "LEAD_FILTER_COLUMNS"], ["OPPORTUNITY", "list_opportunities", "opportunities-postgres.ts", "OPPORTUNITY_FILTER_COLUMNS"], ["ACTIVITY", "list_activities", "activities-postgres.ts", "ACTIVITY_FILTER_COLUMNS"]] as const) {
      const described = (await asked(admin, "describe_fields", { recordType })).data;
      const all = [...described.fields, ...described.customFields] as any[];
      assert.deepEqual(described.fields.map((row: any) => row.field).filter((entry: string) => entry !== "ownerTeamId").sort(), columnsOf(file, name).sort(), `${recordType}: the fields are the list's own`);
      checks++;
      for (const row of all.filter((entry) => entry.canFilter)) check((await ask(admin, list, { filters: [{ field: row.field, operator: "is_not_empty" }], limit: 1 })).ok, `${list} filters by ${row.field}`);
    }

    // --- Messages of one record ---
    const sent = await asked(rep, "list_messages", leadOf(`lead:${devi}`));
    check(sent.data.total === 6 && sent.data.messages.length === 6, `emails, SMS and WhatsApp in one list: ${sent.data.total}`);
    check(![unlinked, system, herMessage].some((id) => sent.text.includes(id)), "only what the CRM's pages show on this record");
    const times = sent.data.messages.map((row: any) => Date.parse(row.at));
    check(times.every((time: number, index: number) => !index || time <= times[index - 1]), "newest first");
    const inList = (id: string) => sent.data.messages.find((row: any) => row.id === id);
    check(inList(plain).status === "Sent" && inList(plain).by === "Smoke rep" && inList(plain).text.includes("[email hidden]") && !("recipient" in inList(plain) && inList(plain).recipient), "an email with its status, without the address it went to");
    check(inList(sealed).openWith === "get_message" && !inList(sealed).text && inList(sealed).subject.includes("BUDGETWORD"), "an email of the workspace's own domain, by its subject");
    check(sent.data.messages.filter((row: any) => row.chatId === deviChat).length === 3, "WhatsApp messages with their chat");
    check((await asked(rep, "list_messages", { ...leadOf(devi), channel: "SMS" })).data.total === 1 && (await asked(rep, "list_messages", { ...leadOf(devi), channel: "WHATSAPP", limit: 2, page: 2 })).data.messages.length === 1, "by channel and by page");
    check((await asked(admin, "list_messages", dealOf(herDeal))).data.messages[0].id === herDealMessage, "an opportunity's");
    const opened = await asked(rep, "get_message", { messageId: sealed });
    check(opened.data.text.includes("SEALEDWORD") && opened.data.text.includes("[number hidden]") && !opened.data.text.includes("<") && opened.data.lead.id === devi && !("technical" in opened.data), "an email's full text, read from its sealed copy");
    const old = await asked(rep, "get_message", { messageId: plain });
    check(old.data.text.includes("BUDGETWORD") && !/unsubscribe\/abc|token-word/.test(old.text), "a link that acts for the customer is taken out");
    check((await asked(rep, "get_message", { messageId: sms })).data.channel === "SMS", "an SMS");
    for (const id of [herMessage, herDealMessage, outsideMessage, unlinked, system, randomUUID()]) await refuses(rep, "get_message", { messageId: id }, MISSING, "someone else's message, or none");
    for (const id of [system, unlinked, outsideMessage]) await refuses(admin, "get_message", { messageId: id }, MISSING, "nor for an admin when no page shows it");
    // An email may hold a hidden field's value: its words are held back.
    const held = [await asked(limited, "list_messages", leadOf(devi)), await asked(limited, "get_message", { messageId: plain }), await asked(limited, "get_message", { messageId: sealed }), await asked(limited, "get_timeline", leadOf(devi))];
    check(held.every((answer) => !/BUDGETWORD|SEALEDWORD/.test(answer.text)) && /left out/.test(held[1].text) && /left out/.test(held[3].text), "an email's words are held back where fields are hidden");
    for (const [name, args] of [["list_messages", leadOf(devi)], ["get_message", { messageId: sealed }], ["get_timeline", leadOf(devi)], ["list_chats", {}], ["read_chat", { chatId: deviChat }], ["list_calls", leadOf(devi)], ["get_call", { callId: deviCall }]] as const) {
      check(!/Devi/.test((await asked(noNames, name, args)).text), `${name}: no lead's name for a role that may not see names`);
    }
    check((await asked(noNames, "list_chats", { search: "devi" })).data.chats.length === 0, "nor by searching for it");
    check(/First words/.test(held[0].text), "WhatsApp knows its blanks, so its messages stay");

    // --- Chats ---
    const chats = await asked(admin, "list_chats");
    check(chats.data.chats.length === 4 && chats.data.chats.find((row: any) => row.id === deviChat).lead.id === devi && chats.data.chats.every((row: any) => !row.phone && !row.username), "an admin's chats, without numbers");
    check([strangerChat, mailChat].every((id) => chats.data.chats.find((row: any) => row.id === id).name === "Unknown customer"), `nor a number or an address used as a name (${[strangerChat, mailChat].map((id) => chats.data.chats.find((row: any) => row.id === id).name).join(", ")})`);
    check((await asked(rep, "list_chats")).data.chats.map((row: any) => row.id).join() === deviChat, "a person's own chats only");
    check((await asked(admin, "list_chats", { view: "UNKNOWN" })).data.chats.length === 2 && (await asked(admin, "list_chats", { search: "devi" })).data.chats.length === 1 && (await asked(admin, "list_chats", { owner: rep.id })).data.chats.length === 1, "by view, name and owner");
    for (const search of ["98", "9811177777", "+91 98", "a@gmail"]) await refuses(admin, "list_chats", { search }, /only be searched by name/, `chats can't be searched by ${search}`);
    check((await asked(admin, "list_chats", { search: "gmail" })).data.chats.length === 0, "nor by a part of an address");
    const firstPage = await asked(admin, "list_chats", { limit: 3 });
    check(firstPage.data.chats.length === 3 && (await asked(admin, "list_chats", { limit: 3, next: firstPage.data.next })).data.chats.length === 1, "chats page by page");
    const talk = await asked(rep, "read_chat", { chatId: deviChat });
    check(talk.data.messages.map((row: any) => row.direction).join() === "RECEIVED,SENT,RECEIVED" && talk.data.messages[2].text === "My other number: [number hidden]" && !("next" in talk.data), "a chat, oldest first");
    const latest = await asked(rep, "read_chat", { chatId: deviChat, limit: 2 });
    const earlier = await asked(rep, "read_chat", { chatId: deviChat, limit: 2, next: latest.data.next });
    check(latest.data.messages.length === 2 && earlier.data.messages.length === 1 && earlier.data.messages[0].text === "First words", "and its older messages");
    for (const id of [herChat, strangerChat, outsideChat, randomUUID()]) await refuses(rep, "read_chat", { chatId: id }, MISSING, "someone else's chat, one of no lead, or none");
    await refuses(rep, "read_chat", { chatId: deviChat, next: "nonsense" }, /isn't valid/, "a made-up place in a chat");
    check((await q(`select count(*)::int as c from public."WhatsAppConversationRead" where "tenantId" = $1`, [tenantId])).rows[0].c === 0, "reading here marks nothing as read");
    const agent = async (tools: string[]): Promise<McpCaller> => ({ ...(await caller(rep)), kind: "AGENT", tools, agentId: null });
    await refuses(await agent(["list_chats"]), "list_chats", { view: "MINE" }, /no chats of its own/, "an agent has no own chats");
    check(!(await asked(await agent(["list_users"]), "list_users")).data.users.some((row: any) => row.me), "nor is anyone \"me\" to an agent");
    await refuses(await agent(["list_users"]), "list_chats", {}, UNAVAILABLE, "an agent without the tool");

    // --- The timeline ---
    const story = await asked(rep, "get_timeline", leadOf(devi));
    const visitEntry = story.data.entries.find((row: any) => row.id === visit);
    check(visitEntry.details.Notes.includes("[number hidden]") && visitEntry.details["Reach at"] === null && visitEntry.details.Room === "B12", "an activity's facts, a number under any label hidden");
    check(story.data.entries.some((row: any) => row.what === "Note" && row.pinned && row.text.includes("[number hidden]")), "notes");
    check(story.data.entries.some((row: any) => row.what === "Note deleted" && row.by) && !story.text.includes("Deleted words"), "that something was deleted, not what it said");
    check(story.data.entries.find((row: any) => row.messageId === sealed)?.what === "Email", "an email, with the id that opens it");
    const part = await asked(rep, "get_timeline", { ...leadOf(devi), limit: 2 });
    const rest = await asked(rep, "get_timeline", { ...leadOf(devi), limit: 50, next: part.data.next });
    check(part.data.entries.length === 2 && part.data.entries.length + rest.data.entries.length === story.data.entries.length, "page by page, nothing twice or missing");
    check((await asked(rep, "get_timeline", { ...leadOf(devi), show: "NOTES" })).data.entries.every((row: any) => row.what.startsWith("Note")) && (await asked(rep, "get_timeline", { ...leadOf(devi), typeId: kind.activityType })).data.entries.length === 1, "only notes, or one kind");
    await refuses(rep, "get_timeline", { ...leadOf(devi), next: "nonsense" }, /isn't valid/, "a made-up place in the timeline");
    const onlyNotes = await asked(noActivities, "get_timeline", leadOf(devi));
    check(onlyNotes.data.entries.every((row: any) => row.what.startsWith("Note")) && /only notes/.test(onlyNotes.data.note), "a role without activities gets the notes, and is told");
    await refuses(noActivities, "get_timeline", { ...leadOf(devi), typeId: kind.activityType }, NOT_ALLOWED, "and can't ask for a kind of activity");
    await refuses(limited, "get_timeline", { ...leadOf(devi), typeId: kind.activityType }, NOT_ALLOWED, "nor for a kind its template closes");

    // --- Calls ---
    const calls = await asked(rep, "list_calls", leadOf(devi));
    check(calls.data.total === 1 && calls.data.calls[0].id === deviCall && calls.data.calls[0].length === "3 min 20 s" && calls.data.calls[0].agent.name === "Smoke rep" && calls.data.calls[0].recordingInCrm === true, "a lead's calls");
    check(calls.data.calls[0].logged[0].outcome === "Interested" && calls.data.calls[0].logged[0].subOutcome === "Wants a visit" && calls.data.calls[0].logged[0].notes === "Call father on [number hidden]", "with what was logged");
    check((await asked(rep, "list_calls", dealOf(deal))).data.total === 1, "an opportunity's calls");
    const opencall = await asked(rep, "get_call", { callId: deviCall });
    check(opencall.data.lead.id === devi && opencall.data.opportunity.id === deal && !("toNumber" in opencall.data), "one call, without the number dialled");
    for (const id of [herCall, herDealCall, outsideCall, looseCall, randomUUID(), "x"]) await refuses(rep, "get_call", { callId: id }, MISSING, "someone else's call, or none");
    check((await asked(admin, "get_call", { callId: looseCall })).data.id === looseCall, "an admin opens a call of no record");
    check(!(await asked(noActivities, "list_calls", leadOf(devi))).data.calls[0].logged, "a logged outcome is an activity: not for a role without them");
    const report = await asked(admin, "get_call_report", { report: "counsellor_day_summary" });
    check(report.data.totals.calls === 4 && report.data.people.find((row: any) => row.personId === rep.id).calls === 1 && report.data.people.length === 2, "a call report, everyone's");
    check((await asked(rep, "get_call_report", { report: "counsellor_day_summary" })).data.people.every((row: any) => row.personId === rep.id), "or one's own");
    check((await asked(admin, "get_call_report", { report: "disposition_summary", person: rep.id })).data.people[0].byOutcome[0].outcome === "Interested", "outcomes by name");
    for (const name of ["counsellor_performance", "call_log", "calls_by_hour", "disposition_log", "call_disposition_gaps", "lead_coverage", "call_attempts", "callback_follow_up", "missed_calls", "disposition_results"]) check((await asked(admin, "get_call_report", { report: name })).data.totals, `report ${name}`);
    await refuses(admin, "get_call_report", { report: "call_log", from: "2026-12-10", to: "2026-12-01" }, /after the last day/, "days the wrong way round");
    for (const args of [{ report: "leads" }, { report: "call_log", from: "10/12/2026" }, { report: "call_log", extra: 1 }]) check(!(await ask(admin, "get_call_report", args)).ok, `refused: ${JSON.stringify(args)}`);

    // --- Someone else's record, another workspace's and none at all look the same ---
    for (const tool of ["list_messages", "get_timeline", "list_calls"]) {
      for (const target of [leadOf(hers), leadOf(outside), leadOf(randomUUID()), leadOf("x"), dealOf(herDeal), dealOf(devi)]) await refuses(rep, tool, target, MISSING, `${tool} of a record that isn't theirs`);
      await refuses(admin, tool, leadOf(outside), MISSING, `${tool}: an admin, another workspace`);
      check((await ask(otherAdmin, tool, leadOf(outside))).ok, `${tool}: its own admin`);
    }

    // --- One role with the module closed, for each tool ---
    for (const [who, name, args, words] of [
      [noLeads, "list_lead_statuses", {}, UNAVAILABLE], [noDeals, "list_opportunity_types", {}, UNAVAILABLE], [noActivities, "list_activity_types", {}, UNAVAILABLE],
      [noLeads, "describe_fields", { recordType: "LEAD" }, NOT_ALLOWED], [noDeals, "describe_fields", { recordType: "OPPORTUNITY" }, NOT_ALLOWED], [noActivities, "describe_fields", { recordType: "ACTIVITY" }, NOT_ALLOWED],
      [noLeads, "list_messages", leadOf(devi), MISSING], [noDeals, "list_messages", dealOf(deal), MISSING], [noActivities, "list_messages", leadOf(devi), UNAVAILABLE],
      [noLeads, "get_message", { messageId: plain }, MISSING], [noDeals, "get_message", { messageId: herDealMessage }, MISSING], [noActivities, "get_message", { messageId: plain }, UNAVAILABLE],
      [noRecords, "list_chats", {}, UNAVAILABLE], [noRecords, "read_chat", { chatId: deviChat }, UNAVAILABLE],
      [noLeads, "get_timeline", leadOf(devi), MISSING], [noDeals, "get_timeline", dealOf(deal), MISSING],
      [noLeads, "list_calls", leadOf(devi), MISSING], [noDeals, "list_calls", dealOf(deal), MISSING], [noLeads, "get_call", { callId: herCall }, MISSING], [noDeals, "get_call", { callId: herDealCall }, MISSING],
      [noReports, "get_call_report", { report: "call_log" }, UNAVAILABLE],
    ] as const) await refuses(who, name, args, words, `${name} ${JSON.stringify(args)} with the module closed`);
    // Leads or Opportunities is enough for the chats: an opportunity has the student's phone itself (27 Dec 2026).
    const dealChats = (await asked(noLeads, "list_chats", {})).data.chats;
    check(dealChats.some((row: any) => row.id === deviChat && row.opportunity?.id === deal && !row.lead && !row.owner), `without Leads a chat leads to the opportunity: ${JSON.stringify(dealChats).slice(0, 500)}`);
    const dealChat = await asked(noLeads, "read_chat", { chatId: deviChat });
    check(dealChat.data.opportunity?.id === deal && !dealChat.text.includes(devi) && dealChat.data.messages.length === 3, "and opens there, without the lead's id");
    const onDeal = (await asked(noLeads, "list_messages", dealOf(deal))).data.messages;
    check(onDeal.filter((row: any) => row.chatId === deviChat).length === 3 && (await asked(rep, "list_messages", { ...dealOf(deal), channel: "WHATSAPP" })).data.total === 3, "an opportunity's messages have its student's WhatsApp");
    check(!("opportunity" in (await asked(noDeals, "get_call", { callId: deviCall })).data), "a call names only the record that opens");

    // --- The workspace's own switches ---
    const listed = async (who: Person) => (await toolsFor(await caller(who), TOOLS)).map((entry) => entry.name);
    check((await listed(rep)).length === TOOLS.length, "everything on: every tool");
    const bareTools = await listed(bareAdmin);
    const switched = ["list_courses", "list_call_outcomes", "list_chats", "read_chat", "list_calls", "get_call", "get_call_report"];
    check(!switched.some((name) => bareTools.includes(name)) && bareTools.length === TOOLS.length - switched.length, "modules off: their tools aren't listed");
    for (const name of switched) await refuses(bareAdmin, name, name === "read_chat" ? { chatId: deviChat } : {}, UNAVAILABLE, `${name} with the module off`);
    const bareLead = await make.lead(bareAdmin, "Bare Lead", "+919811155555");
    await chat(bare, bareLead, "+919811155555", null, [["IN", "Before it was switched off"]]);
    check((await asked(bareAdmin, "list_messages", leadOf(bareLead))).data.total === 0, "WhatsApp off: its messages aren't in the list");
    await refuses(bareAdmin, "list_messages", { ...leadOf(bareLead), channel: "WHATSAPP" }, /isn't switched on/, "and asking for them says so");

    // --- Everything answered so far, together ---
    const NEVER = /98111[\s-]?22233|9811122233|devi\.mcp|98111[\s-]?77777|ravi\.lead|98111[\s-]?99999|esha\.mcp|55512|recording\.invalid|secret-tape|TRANSCRIPTWORD|payload-word|provider-id-1|provider-call|FIELDVALUEWORD|smoke\.invalid\/unsubscribe|token-word|80311 ?28040|snapshot|tenants\//;
    for (const text of everything) assert.doesNotMatch(text, NEVER);
    check(everything.length > 150, `no number, address, recording or provider data in ${everything.length} answers`);

    // --- Contacts shown to AI apps ---
    await as(admin, () => updateMcpWorkspaceSettings(admin, { showContacts: true }));
    const from = everything.length;
    check((await asked(rep, "get_call", { callId: deviCall })).data.toNumber === NUMBER && (await asked(rep, "read_chat", { chatId: deviChat })).data.phone && (await asked(rep, "get_message", { messageId: plain })).data.recipient === ADDRESS, "shown when the workspace says so");
    check((await asked(rep, "get_timeline", leadOf(devi))).text.includes(NUMBER) && about((await asked(rep, "describe_fields", { recordType: "LEAD" })).data.fields, "phone").canRead === true, "in the timeline and the field list too");
    for (const text of everything.slice(from)) assert.doesNotMatch(text, /recording\.invalid|secret-tape|TRANSCRIPTWORD|payload-word|provider-id-1|provider-call|FIELDVALUEWORD|smoke\.invalid\/unsubscribe|token-word|tenants\//);
    check(true, "never a recording or provider data, whatever the setting");
    // The person's own role still decides.
    for (const [name, args] of [["get_call", { callId: deviCall }], ["list_calls", leadOf(devi)], ["read_chat", { chatId: deviChat }], ["list_chats", {}], ["get_timeline", leadOf(devi)], ["list_messages", leadOf(devi)], ["get_message", { messageId: sms }], ["get_message", { messageId: sealed }]] as const) {
      check(!/98111[\s-]?22233|9811122233/.test((await asked(phoneless, name, args)).text), `${name}: a role that hides phones, in a workspace that shows them`);
    }
    check(!/"phone"/.test((await asked(phoneless, "describe_fields", { recordType: "LEAD" })).text), "and the field isn't named to that role");
    console.log(`mcp-messages-smoke: ${checks} checks passed`);
  } catch (error) {
    // Told before the cleaning up, which could fail as well and hide it.
    console.error(error);
    failure = error;
  } finally {
    for (const key of storageKeys) await deletePrivateFile(key).catch(() => undefined);
    const mine = [make.tenants];
    // A sealed copy's row may only go once its file is gone, step by step, as the CRM's own retention does it.
    await q(`update "CommunicationSentSnapshot" set state = 'DELETING', "deleteClaimedAt" = now() where "tenantId" = any($1)`, mine);
    await q(`update "CommunicationSentSnapshot" set state = 'DELETED', "deletedAt" = now() where "tenantId" = any($1)`, mine);
    for (const table of ["CallDisposition", "TelephonyCallLog", "DispositionOutcome", "DispositionGroup", "DispositionField", "WhatsAppMessage", "WhatsAppConversationRead", "WhatsAppConversation", "WhatsAppNumber", "WhatsAppConnection", "CommunicationDeliveryEvent",
      "CommunicationSentSnapshot", "CommunicationOutbox", "Note", "CustomFieldValue", "FieldDefinition", "FeePlan", "Intake", "Course", "Program", "University", "ProductCatalog", "LeadStatusDefinition"]) await q(`delete from public."${table}" where "tenantId" = any($1)`, mine);
    await q(`update "User" set "teamId" = null where "tenantId" = any($1)`, mine);
    await q(`delete from "Team" where "tenantId" = any($1)`, mine);
    await make.cleanUp();
    await pool.end();
  }
  if (failure) throw failure;
}

main().then(() => process.exit(0), () => process.exit(1));
