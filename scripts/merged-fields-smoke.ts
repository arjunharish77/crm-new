/**
 * Local-only real-database check that a sent email or SMS doesn't show a field that is hidden from its reader
 * (owner, 27 Dec 2026; src/lib/server/merged-fields.ts, docs/crm/modules/access-permissions.md). Each message
 * has its own word in the text. People with different hidden fields then read the timeline, the email window,
 * the activity list, its search and its filter, the outbox and events addresses, the audit log, an export file
 * and a report; the word must be there, or nowhere in the reply. Then the messages that wait for approval. Nothing is sent: the messages stay queued in
 * a temporary workspace, removed afterwards. Run: tsx scripts/merged-fields-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { GET as eventsRoute } from "../src/app/api/communications/events/route";
import { GET as outboxRoute } from "../src/app/api/communications/outbox/route";
import { GET as requestsRoute } from "../src/app/api/privileged-action-requests/route";
import { POST as approveRoute } from "../src/app/api/privileged-action-requests/[id]/approve/route";
import { POST as rejectRoute } from "../src/app/api/privileged-action-requests/[id]/reject/route";
import { updateActivityForTenant, listActivitiesForTenant } from "../src/lib/repositories/activities-postgres";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { listAuditLogPage } from "../src/lib/server/audit-log-list";
import { getMessageHistoryForUser } from "../src/lib/server/comm-message-history";
import { writeSentSnapshot } from "../src/lib/server/comm-sent-snapshots";
import { queueCommunicationForTenant } from "../src/lib/server/communications";
import { fetchExportRows } from "../src/lib/server/exports";
import { TEXT_LEFT_OUT } from "../src/lib/server/merged-fields";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { executeReportQueryForTenant } from "../src/lib/server/reporting-query";
import { deletePrivateFile } from "../src/lib/storage/file-storage";
import { as, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const SOURCE = "Zqfair"; // the lead's source: the value that must not come back
const ADDRESS = "asha.merged@smoke.invalid";

async function main() {
  process.env.JWT_SECRET ||= "merged-fields-smoke-local-secret-value";
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const make = mcpFixtures(q);
  const storageKeys: string[] = [];
  let checks = 0;
  let failure: unknown = null;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  try {
    // --- A workspace with two opportunity types, and people who differ in one hidden field ---
    const tenantId = await make.workspace("Merged fields smoke");
    const kind = make.of(tenantId);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId, "COMMUNICATIONS_EMAIL"]);
    const [otherType, otherStage] = [randomUUID(), randomUUID()];
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Scholarship', now())`, [otherType, tenantId, kind.objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'Asked', 1, now())`, [otherStage, tenantId, otherType]);

    const person = async (label: string, fieldPermissions: Record<string, Record<string, string>>, modules: Record<string, string> = {}) => {
      const who = await make.person(tenantId, label, { recordAccess: "ALL", modules: { leads: "full", opportunities: "full", activities: "full", reports: "full", ...modules } });
      const template = randomUUID();
      await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [template, tenantId, `Smoke ${label}`, JSON.stringify({ actions: {}, fieldPermissions })]);
      await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [who.id, template]);
      return who;
    };
    const everything = await person("everything", {}, { admin: "full" });
    const noSource = await person("no-source", { lead: { source: "hidden" } });
    const adminNoSource = await person("admin-no-source", { lead: { source: "hidden" } }, { admin: "full" });
    const noCompany = await person("no-company", { lead: { company: "hidden" } });
    const noPhone = await person("no-phone", { lead: { phone: "hidden", email: "hidden" } });
    const noAdmissionAmount = await person("no-admission-amount", { [`opportunity:${kind.opportunityType}`]: { amount: "hidden" } });
    const noOpportunities = await person("no-opportunities", {}, { opportunities: "none" });
    const people: Array<[string, Person]> = Object.entries({ everything, noSource, adminNoSource, noCompany, noPhone, noAdmissionAmount, noOpportunities });

    const lead = await make.lead(everything, "Asha Rao", "+919811122233", ADDRESS, { source: SOURCE, company: "Rao Traders" });
    const admission = await make.opportunity(everything, lead, "Asha MBA", { amount: 7310 });
    const scholarship = await make.opportunity(everything, lead, "Asha grant", { amount: 4520 });
    await q(`update "Opportunity" set "opportunityTypeId" = $2, "stageId" = $3 where id = $1`, [scholarship, otherType, otherStage]);

    // --- Messages, through the same function that automations, campaigns and people's sends use ---
    const template = async (body: string, more: { subject?: string; variables?: unknown[]; channel?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "variableSchema") values ($1, $2, $3, $4, $5, $6, 'APPROVED', 'plain', $7)`,
        [id, tenantId, more.channel ?? "EMAIL", `Smoke ${id.slice(0, 6)}`, more.subject ?? null, body, JSON.stringify(more.variables ?? [])]);
      return id;
    };
    const sender: any = await getCurrentUserById(everything.id);
    const about = (record: string) => (record === lead ? { entityType: "LEAD", entityId: lead } : { entityType: "OPPORTUNITY", entityId: record });
    const send = async (record: string, input: Record<string, unknown>) =>
      (await as(everything, () => queueCommunicationForTenant(sender, { channel: "EMAIL", recipient: ADDRESS, ...about(record), ...input } as never))) as { id: string; payload: any };
    // A message sent before the list was kept.
    const old = async (message: { id: string }) => { await q(`update "CommunicationOutbox" set payload = payload - 'mergedFields' where id = $1`, [message.id]); return message; };
    const tokens = { name: "Asha Rao", source: SOURCE, "opportunity.amount": "7310" };

    const fresh = await send(lead, { templateId: await template("Hi {{name}}, FRESHWORD. We met at {{source}}.", { subject: "Met at {{source}}" }), tokens, sourceType: "AUTOMATION" });
    check(JSON.stringify(fresh.payload.mergedFields) === '["lead.name","lead.source"]' && !JSON.stringify(fresh.payload).includes(SOURCE), "a new message keeps which fields it shows, not their values");
    const harmless = await send(lead, { templateId: await template("Hi {{name}}, HARMLESSWORD."), tokens, subject: "Hello", mergedFields: [], sourceType: "AUTOMATION" });
    check(JSON.stringify(harmless.payload.mergedFields) === '["lead.name"]', "and a harmless one says so");
    await old(await send(lead, { templateId: await template("OLDTEMPLATEWORD {{ source }}", { subject: "Old" }), tokens, sourceType: "MARKETING_CAMPAIGN" }));
    await old(await send(lead, { templateId: await template("OLDPLAINWORD {{name}}", { subject: "Old" }), tokens, sourceType: "MARKETING_CAMPAIGN" }));
    const unresolved = await send(lead, { subject: "Automation", body: `UNRESOLVEDWORD ${SOURCE}`, sourceType: "AUTOMATION" });
    check(!("mergedFields" in unresolved.payload), "a text nobody described keeps no list");
    const typed = await send(lead, { subject: "Typed", body: "TYPEDWORD, see you on Monday", sourceType: "MANUAL" });
    check(!("mergedFields" in typed.payload), "nor does a typed one");
    await send(lead, { channel: "SMS", recipient: "+919811122233", templateId: await template("SMSWORD {{source}}", { channel: "SMS" }), tokens, sourceType: "AUTOMATION" });
    await send(admission, { templateId: await template("ADMISSIONWORD {{opportunity.amount}}", { subject: "Fee" }), tokens, sourceType: "AUTOMATION" });
    await send(scholarship, { templateId: await template("SCHOLARSHIPWORD {{opportunity.amount}}", { subject: "Fee" }), tokens, sourceType: "AUTOMATION" });

    // An email on the workspace's own domain: the text is only in the sealed copy, the row keeps the subject.
    const emailType = (await q(`select "typeId" from "Activity" where id = (select "activityId" from "CommunicationOutbox" where id = $1)`, [fresh.id])).rows[0].typeId;
    const senderId = randomUUID();
    await q(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, "updatedAt") values ($1, $2, 'EMAIL', 'Smoke School', 'hello@school.invalid', now())`, [senderId, tenantId]);
    const sealed = async (word: string, payload: unknown, templateId: string | null, entryPoint: string) => {
      const [id, activityId] = [randomUUID(), randomUUID()];
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [activityId, tenantId, kind.objects.activity, emailType, lead, everything.id]);
      await q(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, payload, status, dispatcher, category, "entryPoint", "entityType", "entityId", "createdBy", "activityId", "templateId", "updatedAt")
               values ($1, $2, 'EMAIL', $3, $4, '', $5, 'SENT', 'COMM_SERVICE', 'BUSINESS_COMMUNICATION', null, 'LEAD', $6, $7, $8, $9, now())`, [id, tenantId, ADDRESS, `${word} subject`, JSON.stringify(payload), lead, everything.id, activityId, templateId]);
      const snapshot = await as(everything, () => writeSentSnapshot({ tenantId, messageRef: id, category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: lead }, subject: `${word} subject`, html: `<p>${word} text</p>`, text: `${word} text`,
        headers: { from: "Smoke School <hello@school.invalid>", to: [ADDRESS] }, compliance: { unsubscribe: "NONE" } as never, createdBy: everything.id }));
      storageKeys.push(snapshot.storageKey);
      await q(`update "CommunicationOutbox" set "snapshotId" = $2, "entryPoint" = $3, "actorKind" = 'USER', "senderIdentityId" = $4, "sendingDomainId" = $5, "contentSha256" = repeat('a', 64), "consentPurposeKey" = 'business_updates',
               "consentBasis" = 'OPT_OUT_BASIS', "creditReservationId" = $6, "expiresAt" = now() + interval '1 day' where id = $1`, [id, snapshot.snapshotId, entryPoint, senderId, randomUUID(), randomUUID()]);
      return id;
    };
    const declared = [{ key: "from", source: "lead", fieldId: "lead_source" }];
    const windows: Record<string, string> = {
      SEALEDWORD: await sealed("SEALEDWORD", { mergedFields: ["lead.source"] }, null, "WORKFLOW"),
      SEALEDOLDWORD: await sealed("SEALEDOLDWORD", {}, await template("{{from}}", { variables: declared }), "INDIVIDUAL"),
      SEALEDSYSTEMWORD: await sealed("SEALEDSYSTEMWORD", {}, null, "WORKFLOW"),
      SEALEDWRITTENWORD: await sealed("SEALEDWRITTENWORD", {}, null, "INDIVIDUAL"),
    };
    // A saved change of an activity's notes, and a delivery event.
    const freshActivity = (await q(`select "activityId" from "CommunicationOutbox" where id = $1`, [fresh.id])).rows[0].activityId as string;
    await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff) values ($1, $2, $3, 'UPDATE', 'ACTIVITY', $4, $5, $5, $6)`,
      [randomUUID(), tenantId, everything.id, freshActivity, JSON.stringify({ notes: `FRESHWORD ${SOURCE}` }), JSON.stringify({ notes: { from: `FRESHWORD ${SOURCE}`, to: "x" } })]);
    await q(`insert into "CommunicationDeliveryEvent" (id, "tenantId", "outboxId", channel, "eventType", "entityType", "entityId", "providerPayload") values ($1, $2, $3, 'EMAIL', 'SENT', 'LEAD', $4, $5)`, [randomUUID(), tenantId, fresh.id, lead, JSON.stringify({ echo: `FRESHWORD ${SOURCE}` })]);

    // --- Who may read which message ---
    const SHOWS_SOURCE = ["FRESHWORD", "OLDTEMPLATEWORD", "SMSWORD", "SEALEDWORD", "SEALEDOLDWORD"];
    const UNKNOWN = ["UNRESOLVEDWORD", "SEALEDSYSTEMWORD"];
    const AMOUNTS = ["ADMISSIONWORD", "SCHOLARSHIPWORD"];
    const ALL = [...SHOWS_SOURCE, ...UNKNOWN, ...AMOUNTS, "HARMLESSWORD", "OLDPLAINWORD", "TYPEDWORD", "SEALEDWRITTENWORD"];
    const held: Record<string, string[]> = {
      everything: [], noPhone: [],
      noSource: [...SHOWS_SOURCE, ...UNKNOWN], adminNoSource: [...SHOWS_SOURCE, ...UNKNOWN],
      noCompany: UNKNOWN,
      noAdmissionAmount: [...UNKNOWN, "ADMISSIONWORD"],
      noOpportunities: AMOUNTS,
    };

    // --- Everything each person can read, address by address ---
    const has = (text: string, word: string) => text.includes(word);
    check(ALL.every((word) => ALL.filter((other) => other.includes(word)).length === 1), "no word is part of another");
    const request = async (who: Person, path: string) => {
      const sid = randomUUID();
      await q(`insert into "UserSession" (id, "tenantId", "userId", "expiresAt") values ($1, $2, $3, now() + interval '1 day')`, [sid, tenantId, who.id]);
      const token = jwt.sign({ sub: who.id, sid, tenantId, roleId: who.roleId, isPlatformAdmin: false, platformAdminId: null }, process.env.JWT_SECRET!, { expiresIn: "1h" });
      return new Request(`http://localhost:3000/api${path}`, { headers: { authorization: `Bearer ${token}`, cookie: `token=${token}` } });
    };
    for (const [label, who] of people) {
      const user: any = await getCurrentUserById(who.id);
      const isAdmin = label === "everything" || label === "adminNoSource";
      const mine = held[label];
      const replies: Record<string, string> = {};
      await as(who, async () => {
        const feeds: any[] = [];
        for (const [type, id] of [["LEAD", lead], ["OPPORTUNITY", admission], ["OPPORTUNITY", scholarship]] as const) if (type === "LEAD" || label !== "noOpportunities") feeds.push(await getRecordFeedForUser(user, type, id, {}));
        replies.feed = JSON.stringify(feeds);
        replies.activities = JSON.stringify(await listActivitiesForTenant(user, 100, null));
        replies.file = JSON.stringify(await fetchExportRows(user, "ACTIVITIES", {}));
        replies.audit = JSON.stringify(await listAuditLogPage(user, { pageSize: 100 }));
        for (const [root, object, field] of [["activity", "activity", "notes"], ["lead", "communication", "subject"]]) {
          replies[`report ${object}`] = JSON.stringify(await executeReportQueryForTenant(user, { root, fields: [{ object, field }], filters: [], limit: 100 } as never));
        }
        for (const [word, id] of Object.entries(windows)) {
          const opened = await getMessageHistoryForUser(user, id);
          const text = JSON.stringify(opened);
          if (mine.includes(word)) check(!text.includes(word) && opened.content.available === false && opened.content.reason === "FIELD_HIDDEN" && opened.message.status === "SENT", `${label}: the window of ${word} keeps its status and leaves out the text`);
          else check(opened.content.available && opened.content.text?.includes(`${word} text`) && opened.content.subject === `${word} subject`, `${label}: the window of ${word} shows the text`);
        }
        for (const word of ALL.filter((item) => !item.startsWith("SEALED"))) {
          const found = (await listActivitiesForTenant(user, 100, null, 1, { search: word })).data.length;
          if (mine.includes(word)) check(found === 0, `${label}: searching the activities for ${word} finds nothing`);
          else if (label !== "noOpportunities" || !AMOUNTS.includes(word)) check(found === 1, `${label}: searching the activities for ${word} finds it (${found})`);
          const filtered = (await listActivitiesForTenant(user, 100, { conditions: [{ field: "notes", operator: "contains", value: word }] } as never)).data.length;
          check(mine.includes(word) ? filtered === 0 : filtered === found, `${label}: so does a filter (${word}: ${filtered})`);
        }
      });
      replies.events = await (await eventsRoute(await request(who, `/communications/events?entityType=LEAD&entityId=${lead}`))).text();
      const outbox = await outboxRoute(await request(who, "/communications/outbox"));
      check(outbox.status === (isAdmin ? 200 : 403), `${label}: the outbox is for admins (${outbox.status})`);
      if (isAdmin) replies.outbox = await outbox.text();

      for (const [place, text] of Object.entries(replies)) {
        const shown = ALL.filter((word) => has(text, word));
        assert.deepEqual(shown.filter((word) => mine.includes(word)), [], `${label}, ${place}: a held back text came back`);
        if (label === "noSource" || label === "adminNoSource") check(!text.includes(SOURCE), `${label}, ${place}: the source's value is nowhere`);
        checks++;
      }
      // Readable means readable: the word is really there.
      const open = ALL.filter((word) => !mine.includes(word));
      const missing = (text: string, words: string[]) => words.filter((word) => !has(text, word));
      const onRecords = open.filter((word) => !word.startsWith("SEALED"));
      check(missing(replies.feed, open).length === 0, `${label}: the timeline shows every other message (missing: ${missing(replies.feed, open)})`);
      check(missing(replies.activities, onRecords).length === 0, `${label}: so does the activity list (missing: ${missing(replies.activities, onRecords)})`);
      check(missing(replies.file, onRecords).length === 0, `${label}: and the file (missing: ${missing(replies.file, onRecords)})`);
      check(missing(replies["report activity"], onRecords).length === 0, `${label}: and the report (missing: ${missing(replies["report activity"], onRecords)})`);
      if (isAdmin) check(missing(replies.outbox, onRecords).length === 0, `${label}: and the outbox (missing: ${missing(replies.outbox, onRecords)})`);
      const says = (text: string) => text.includes(TEXT_LEFT_OUT);
      check(says(replies.feed) === mine.some((word) => label !== "noOpportunities" || !AMOUNTS.includes(word)), `${label}: the timeline says so where a text is left out`);
      if (label !== "noOpportunities") check(says(replies.activities) === mine.some((word) => !word.startsWith("SEALED")), `${label}: so does the activity list`);
    }

    // --- Messages that wait for approval: who hides a field in one can't read or approve it (owner, 27 Dec 2026, "A") ---
    const adminNoPhone = await person("admin-no-phone", { lead: { phone: "hidden", email: "hidden", name: "hidden" } }, { admin: "full" });
    const adminNoAdmissionAmount = await person("admin-no-admission-amount", { [`opportunity:${kind.opportunityType}`]: { amount: "hidden" } }, { admin: "full" });
    const ask = async (word: string, payload: Record<string, unknown>, target = lead, actionType = "AI_EXTERNAL_SEND", targetType = about(target).entityType) => {
      const id = randomUUID();
      const whole = { ...about(target), channel: "EMAIL", recipient: ADDRESS, subject: `${word} subject`, body: `${word} text for Asha Rao, call +91 98111 22233`, source: "MANUAL", ...payload };
      await q(`insert into "PrivilegedActionRequest" (id, "tenantId", "actionType", "targetType", "targetId", payload, "requestedBy") values ($1, $2, $3, $4, $5, $6, $7)`, [id, tenantId, actionType, targetType, target, JSON.stringify(whole), noPhone.id]);
      return id;
    };
    const rich = { kind: "RICH_EMAIL", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `DOCWORD ${SOURCE}` }] }] } };
    const designed = await template("{{from}}", { variables: declared });
    const waiting: Record<string, string> = {
      ASKLISTED: await ask("ASKLISTED", { ...rich, mergedFields: ["lead.source"] }),
      ASKFILLED: await ask("ASKFILLED", { ...rich, filledFrom: designed }), // asked before the list was kept
      ASKDESIGNED: await ask("ASKDESIGNED", { kind: "RICH_EMAIL", templateId: designed, subject: undefined, body: undefined }),
      ASKGONE: await ask("ASKGONE", { ...rich, filledFrom: randomUUID() }),
      ASKTYPED: await ask("ASKTYPED", {}),
      ASKNONE: await ask("ASKNONE", { ...rich, filledFrom: designed, mergedFields: [] }),
      ASKADMISSION: await ask("ASKADMISSION", { ...rich, mergedFields: ["opportunity.amount"] }, admission),
      ASKSCHOLARSHIP: await ask("ASKSCHOLARSHIP", { ...rich, mergedFields: ["opportunity.amount"] }, scholarship),
      ASKMACRO: await ask("ASKMACRO", { body: "ASKMACRO text" }, randomUUID(), "CASE_MACRO_EXTERNAL_REPLY", "CASE"),
    };
    const WITH_SOURCE = ["ASKLISTED", "ASKFILLED", "ASKDESIGNED", "ASKGONE"];
    const post = async (route: typeof approveRoute | typeof rejectRoute, who: Person, id: string) => {
      const get = await request(who, `/privileged-action-requests/${id}`);
      return route(new Request(get.url, { method: "POST", headers: get.headers }), { params: Promise.resolve({ id }) });
    };
    const statusOf = async (id: string) => (await q(`select status from "PrivilegedActionRequest" where id = $1`, [id])).rows[0].status;
    for (const [label, who, closed] of [
      ["everything", everything, []], ["adminNoSource", adminNoSource, WITH_SOURCE], ["adminNoPhone", adminNoPhone, []],
      ["adminNoAdmissionAmount", adminNoAdmissionAmount, ["ASKADMISSION", "ASKGONE"]],
    ] as Array<[string, Person, string[]]>) {
      const answer = await requestsRoute(await request(who, "/privileged-action-requests"));
      const said = await answer.text();
      const list: any[] = JSON.parse(said);
      check(answer.status === 200 && list.length === Object.keys(waiting).length && !said.includes("DOCWORD") && !said.includes(SOURCE), `${label}: the list has every request, never the stored message`);
      for (const [word, id] of Object.entries(waiting)) {
        const row = list.find((item) => item.id === id);
        const hidden = closed.includes(word);
        check(row.message.leftOut === hidden && row.requestedByName && Object.keys(row.payload).length === 0, `${label}, ${word}: ${hidden ? "left out" : "readable"}`);
        if (hidden) check(!said.includes(word) && row.message.text === null && row.message.subject === null, `${label}: nothing of ${word} is sent`);
        else if (word === "ASKDESIGNED") check(row.message.template?.startsWith("Smoke") && row.message.text === null, `${label}: a designed message names its template`);
        else check(row.message.text.startsWith(`${word} text`) && row.message.subject === `${word} subject`, `${label}: ${word} can be read`);
        if (hidden) {
          const refused = await post(approveRoute, who, id);
          check(refused.status === 403 && (await refused.text()).includes("hidden from you") && await statusOf(id) === "PENDING", `${label}: ${word} can't be approved`);
        }
      }
      if (label === "adminNoPhone") check(!said.includes(ADDRESS) && !/98111/.test(said) && !said.includes("Asha Rao") && said.includes("[name hidden]"), "numbers, addresses and names are taken out of the text, which stays readable");
      else check(said.includes(ADDRESS), `${label}: the address is shown`);
    }
    check((await requestsRoute(await request(noSource, "/privileged-action-requests"))).status === 403, "the list stays for admins");
    const typedSent = await post(approveRoute, adminNoSource, waiting.ASKTYPED);
    check(typedSent.status === 200 && await statusOf(waiting.ASKTYPED) === "EXECUTED", `a typed message can be approved by them (${typedSent.status})`);
    check((await post(rejectRoute, adminNoSource, waiting.ASKLISTED)).ok && await statusOf(waiting.ASKLISTED) === "REJECTED", "and one they can't read can be rejected");
    check(!(await (await requestsRoute(await request(adminNoSource, "/privileged-action-requests"))).text()).includes("ASKLISTED"), "a decided one stays left out");

    // --- Saving something else on the activity doesn't put the sentence in the place of the message ---
    const saver: any = await getCurrentUserById(noSource.id);
    const saved = await as(noSource, () => updateActivityForTenant(saver, freshActivity, { completedAt: new Date().toISOString(), notes: TEXT_LEFT_OUT }));
    check(saved.completedAt && !JSON.stringify(saved).includes("FRESHWORD"), "the reply to a save has no held back text");
    check(((await q(`select notes from "Activity" where id = $1`, [freshActivity])).rows[0].notes as string).includes("FRESHWORD"), "and the message's own words stay stored");
    console.log(`merged-fields-smoke: ${checks} checks passed`);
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
    for (const table of ["CommunicationDeliveryEvent", "CommunicationSentSnapshot", "CommunicationOutbox", "CommunicationTemplate", "SenderIdentity", "PrivilegedActionRequest"]) await q(`delete from public."${table}" where "tenantId" = any($1)`, mine);
    await make.cleanUp();
    await pool.end();
  }
  if (failure) throw failure;
}

main().then(() => process.exit(0), () => process.exit(1));
