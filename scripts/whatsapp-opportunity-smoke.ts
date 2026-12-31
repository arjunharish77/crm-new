/**
 * Local-only real-database check of WhatsApp from an opportunity (owner decision, 27 Dec 2026): someone who
 * can open an opportunity but not its lead (a role without Leads, or a colleague's lead) opens the student's
 * chat from it, reads it and sends text, a file and a template. They see the student's name, phone and email,
 * which the opportunity has as its own. The rest of the lead stays closed: no answer names its owner or holds
 * another field, nothing links to it, and assigning, linking and adding leads are refused. Chats
 * where neither record is theirs stay closed, hidden phone numbers stay hidden, and people who work with
 * leads only, and partner logins, have what they had. Then the lists over many chats, timed. Meta is a stand-in.
 *
 * Run it on a DISPOSABLE cluster. Temporary workspaces, removed afterwards.
 *   tsx scripts/whatsapp-opportunity-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { maskNotificationsForUser } from "../src/lib/server/notification-privacy";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { createMetaConnection, getWhatsAppSettings, updateWhatsAppSettings } from "../src/lib/server/whatsapp/connections";
import { chatButton, getChat, linkChat, listChats, markChatRead, openLeadChat } from "../src/lib/server/whatsapp/conversations";
import { readChatFile } from "../src/lib/server/whatsapp/files";
import { addLeadFromChat, assignChat, chatAssignment, inboxCounts, inboxOptions, listInbox } from "../src/lib/server/whatsapp/inbox";
import { processWebhookEvents, receiveWebhook } from "../src/lib/server/whatsapp/inbound";
import { getMessageLogEntry, listMessageLog, messageLogFileRows, messageLogOptions } from "../src/lib/server/whatsapp/message-log";
import { sendChatFile, sendChatMessage } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { NO_WHATSAPP_FILTERS, loadWaEnv } from "../src/lib/server/whatsapp/report-scope";
import { chatTemplateForm, listTemplatesForAdmin, syncTemplates, updateTemplate } from "../src/lib/server/whatsapp/templates";
import { deletePrivateFile } from "../src/lib/storage/file-storage";
import { MASKED_VALUE } from "../src/lib/whatsapp/blanks";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
// Built here, never written out as one value.
const TOKEN = "stand-in access token for the opportunity smoke".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the opportunity smoke".replace(/ /g, "-");
/** A list over many chats that takes longer than this has lost its way to the rows. */
const SLOW_MS = 5000;

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspaces were not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    // On GitHub Actions the default port is CI's own throwaway database (the "Database smoke tests" step).
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const q = async (sql: string, args: unknown[] = []) => (await getPool().query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (run: () => Promise<unknown>, code: string, label: string) => {
    const error = await run().then(() => null, (caught) => caught);
    equal(error?.code ?? error?.message ?? "NO ERROR", code, label);
  };

  const tenantId = randomUUID(), volumeId = randomUUID();
  // Digits only, unique per run: two runs can go side by side on one database.
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  const WABA = `47${n}`, PHONE_ID = `57${n}`;
  // Names nobody would write by chance, so finding one in an answer is a finding.
  const LEAD = "Zephyrine", OWNER = "Olwenkeeper", COMPANY = `COMPANY${n}`;

  type Sent = { to?: string; type?: string; text?: { body: string }; template?: any; biz_opaque_callback_data: string };
  const sent: Sent[] = [];
  let counter = 0;
  const base = { language: "en", category: "UTILITY", status: "APPROVED" };
  const templates = [
    { id: "1", name: "admission_note", ...base, components: [{ type: "BODY", text: "Hi {{1}}, about {{2}}. We have {{3}} and {{4}}. Yours, {{5}} ({{6}}, {{7}})." }] },
    { id: "2", name: "open_note", ...base, components: [{ type: "BODY", text: "Dear {{1}}, thank you." }] },
  ];
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const path = new URL(url).pathname.replace("/v26.0/", "");
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 49050", verified_name: "Smoke School", quality_rating: "GREEN" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates")) return reply(200, { data: templates });
    if (path.endsWith("/media") && init.method === "POST") return reply(200, { id: `media-${n}-${++counter}` });
    if (path.endsWith("/messages")) {
      const body = JSON.parse(init.body as string);
      if (body.status === "read") return reply(200, { success: true });
      sent.push(body);
      return reply(200, { messages: [{ id: `wamid.op.${n}.${++counter}` }], contacts: [{ input: body.to }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  });
  const storedKeys: string[] = [];

  try {
    const objects: Record<string, Record<string, string>> = { [tenantId]: {}, [volumeId]: {} };
    for (const [id, name] of [[tenantId, "Opportunity chat smoke"], [volumeId, "Opportunity chat volume"]]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      for (const object of ["lead", "opportunity", "activity"]) {
        objects[id][object] = randomUUID();
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[id][object], id, object]);
      }
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), id]);
    }
    const typeId = randomUUID(), stage = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, objects[tenantId].opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $2, $3, 'Applied', 1, false, now())`, [stage, tenantId, typeId]);

    let order = 0;
    const person = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const roleId = randomUUID(), id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `${name} role`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now() - make_interval(mins => $6), now())`,
        [id, tenant, `wop.${id.slice(0, 8)}@example.com`, name, roleId, 100 - ++order]);
      return (await getCurrentUserById(id)) as any;
    };
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, run);
    const deals = { leads: "none", opportunities: "write", activities: "write", reports: "read" };
    const admin = await person(tenantId, "Workspace Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const owner = await person(tenantId, `${OWNER} Person`, { recordAccess: "OWN", modules: { leads: "write", opportunities: "none", activities: "write" } });
    const seller = await person(tenantId, "Sales One", { recordAccess: "OWN", modules: deals });
    // Works with leads as well, but this one is a colleague's.
    const mate = await person(tenantId, "Sales Two", { recordAccess: "OWN", modules: { leads: "write", opportunities: "write", activities: "write" } });
    const stranger = await person(tenantId, "Sales Three", { recordAccess: "OWN", modules: deals });
    const masked = await person(tenantId, "Sales Four", { recordAccess: "OWN", modules: deals, fieldPermissions: { leads: { phone: "hidden", email: "hidden" } } });
    const allDeals = await person(tenantId, "Sales Head", { recordAccess: "ALL", modules: deals });
    const onlooker = await person(tenantId, "Sales Viewer", { recordAccess: "OWN", modules: { leads: "none", opportunities: "read" } });
    // May look at every lead and work on their own opportunities.
    const mixed = await person(tenantId, "Mixed Role", { recordAccess: "ALL", modules: { leads: "read", opportunities: "none" } });
    const partner = { ...(await person(tenantId, "Partner Login", { isPartnerRole: true, recordAccess: "OWN", modules: { leads: "write", opportunities: "write" } })), isPartner: true };

    let national = 6400000000 + ((process.pid % 5999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string, more: { email?: string; company?: string; noPhone?: boolean } = {}) => {
      const id = randomUUID(), phone = more.noPhone ? null : `+91${++national}`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", email, company, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, case when $5::text is null then null else '91' end, $6, $7, $8, $9, now())`,
        [id, tenantId, objects[tenantId].lead, name, phone, phone?.slice(3) ?? null, more.email ?? null, more.company ?? null, ownerId]);
      return { id, phone: phone ?? "", digits: phone?.slice(3) ?? "", name };
    };
    const opportunity = async (leadId: string, title: string, ownerId: string, minutesAgo = 0) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(mins => $9))`,
        [id, tenantId, objects[tenantId].opportunity, leadId, typeId, stage, title, ownerId, minutesAgo]);
      return id;
    };
    const mail = `student.${n}@example.com`;
    const student = await lead(`${LEAD} Quill`, owner.id, { email: mail, company: COMPANY });
    const other = await lead("Other Student", owner.id), bare = await lead("No Number", owner.id, { noPhone: true });
    const mba = await opportunity(student.id, "MBA admission", seller.id), mbaOld = await opportunity(student.id, "Hostel place", seller.id, 60);
    const matesDeal = await opportunity(student.id, "BBA admission", mate.id), maskedDeal = await opportunity(student.id, "Loan help", masked.id);
    const viewerDeal = await opportunity(student.id, "Visa help", onlooker.id), partnerDeal = await opportunity(student.id, "Partner deal", partner.id);
    const strangersDeal = await opportunity(other.id, "Another course", stranger.id), bareDeal = await opportunity(bare.id, "Nobody to call", seller.id);

    const connection = await as(admin, () => createMetaConnection(admin, { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET }));
    const [number] = ((await as(admin, () => getWhatsAppSettings(admin))) as any).connections[0].numbers as any[];
    await as(admin, () => syncTemplates(admin, connection.id));
    const all = Object.fromEntries((await as(admin, () => listTemplatesForAdmin(admin))).map((row) => [row.name, row])) as Record<string, any>;
    const locked = (source: string) => ({ source, editable: false });
    await as(admin, () => updateTemplate(admin, all.admission_note.id, { variables: { "body.1": locked("lead.firstName"), "body.2": locked("opportunity.title"), "body.3": locked("lead.phone"), "body.4": locked("lead.email"), "body.5": locked("sender.name"), "body.6": locked("owner.name"), "body.7": locked("lead.company") } } as any));
    await as(admin, () => updateTemplate(admin, all.open_note.id, { variables: { "body.1": { source: "none", editable: true } } } as any));

    const deliver = async (from: { phone: string; name: string }, text: string) => {
      const waId = from.phone.replace("+", "");
      const value = { messaging_product: "whatsapp", metadata: { phone_number_id: PHONE_ID }, contacts: [{ profile: { name: from.name }, wa_id: waId }], messages: [{ id: `wamid.in.op.${n}.${++counter}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text }, from: waId }] };
      const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field: "messages", value }] }] }));
      const received = await receiveWebhook(connection.id, raw, `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`);
      assert.equal(received.result, "STORED", "the customer's message is taken");
      if (received.result === "STORED") await processWebhookEvents({ eventId: received.eventId });
      // Another run on this database may have picked the event up first, as a second worker would.
      for (let i = 0; i < 100 && received.result === "STORED"; i++) {
        if ((await q(`select state from "WhatsAppWebhookEvent" where id = $1`, [received.eventId]))[0].state !== "PENDING") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };

    // ---- Opening the chat ---------------------------------------------------------------------------------
    const open = (user: any, leadId: string, opportunityId?: string) => as(user, () => openLeadChat(user, { leadId, ...(opportunityId ? { opportunityId } : {}) }));
    equal([(await as(seller, () => chatButton(seller))).enabled, (await as(seller, () => chatButton(seller)) as any).canSend, (await as(seller, () => chatButton(seller)) as any).canUseLeads], [true, true, false], "Opportunities is enough for the chat button; choosing leads isn't offered");
    const chatId = (await open(seller, student.id, mba)).conversationId;
    equal([(await open(seller, student.id, mbaOld)).conversationId, (await open(mate, student.id, matesDeal)).conversationId, (await open(owner, student.id)).conversationId], [chatId, chatId, chatId], "one chat for the student, whoever opens it and from where");
    await refused(() => open(seller, student.id), "LEAD_NOT_FOUND", "the lead alone, without the opportunity, is refused");
    await refused(() => open(seller, student.id, matesDeal), "LEAD_NOT_FOUND", "so is a colleague's opportunity");
    await refused(() => open(seller, other.id, mba), "LEAD_NOT_FOUND", "and an opportunity of another lead");
    await refused(() => open(mate, student.id), "LEAD_NOT_FOUND", "someone with Leads can't open a colleague's lead's chat by the lead either");
    await refused(() => open(stranger, student.id, strangersDeal), "LEAD_NOT_FOUND", "nor someone whose opportunity is another student's");
    await refused(() => open(seller, bare.id, bareDeal), "OPPORTUNITY_HAS_NO_PHONE", "an opportunity whose student has no number says so");
    await refused(() => open(owner, bare.id), "LEAD_HAS_NO_PHONE", "a lead without one as before");
    await refused(() => open(onlooker, student.id, viewerDeal), "NOT_ALLOWED", "a role that may only look at opportunities starts no chat");

    // ---- Sending ----------------------------------------------------------------------------------------------
    await deliver({ phone: student.phone, name: "z_q" }, "Is the course open?");
    const text = await as(seller, () => sendChatMessage(seller, chatId, { kind: "TEXT", body: "Yes, it is.", idempotencyKey: randomUUID() }));
    equal([sent.at(-1)?.to?.endsWith(student.digits), sent.at(-1)?.text?.body], [true, "Yes, it is."], "text goes to the student's number");
    const form = new FormData();
    form.set("file", new File([new Uint8Array(Buffer.from("%PDF-1.7 fees"))], "Fees.pdf"));
    form.set("caption", "Fees"); form.set("idempotencyKey", randomUUID());
    const file = await as(seller, () => sendChatFile(seller, chatId, form));
    storedKeys.push((await q(`select media ->> 'storageKey' as k from "WhatsAppMessage" where id = $1`, [file.messageId]))[0].k);
    equal([sent.at(-1)?.type, (await as(seller, () => readChatFile(seller, chatId, file.messageId))).fileName], ["document", "Fees.pdf"], "a file is sent, and opens again for the sender");

    const templateForm = await as(seller, () => chatTemplateForm(seller, { numberId: number.id, leadId: student.id, opportunityId: mba }));
    const note = templateForm.templates.find((item) => item.name === "admission_note")!;
    equal([note.values["body.1"], note.values["body.2"], note.values["body.3"].replace(/\D/g, "").endsWith(student.digits), note.values["body.4"], note.values["body.5"], note.values["body.6"], note.values["body.7"]], [LEAD, "MBA admission", true, mail, "Sales One", MASKED_VALUE, MASKED_VALUE], "the form shows the student's name, phone and email and the opportunity; the lead's owner and company are placeholders");
    equal([...new Set(templateForm.insertable.map((field) => field.source).filter((source) => source.startsWith("lead.") || source.startsWith("owner.")))].sort(), ["lead.email", "lead.firstName", "lead.name", "lead.phone"], "of the lead only the name, phone and email can be inserted");
    equal(templateForm.opportunities.map((item) => item.id).sort(), [mba, mbaOld].sort(), "only their own opportunities can be chosen");
    await refused(() => as(seller, () => chatTemplateForm(seller, { numberId: number.id, leadId: other.id })), "LEAD_NOT_FOUND", "another student's form is refused");
    await refused(() => as(seller, () => chatTemplateForm(seller, { numberId: number.id, leadId: student.id, opportunityId: matesDeal })), "LEAD_NOT_FOUND", "and this one's for a colleague's opportunity");
    const templated = await as(seller, () => sendChatMessage(seller, chatId, { kind: "TEMPLATE", templateId: all.admission_note.id, values: {}, opportunityId: mba, idempotencyKey: randomUUID() }));
    const parameters = sent.at(-1)!.template.components.flatMap((part: any) => part.parameters.map((item: any) => item.text)) as string[];
    equal([parameters[0], parameters[1], parameters[3], parameters[5], parameters[6]], [LEAD, "MBA admission", mail, `${OWNER} Person`, COMPANY], "the student gets the real values");
    await refused(() => as(seller, () => sendChatMessage(seller, chatId, { kind: "TEMPLATE", templateId: all.admission_note.id, values: {}, opportunityId: matesDeal, idempotencyKey: randomUUID() })), "OPPORTUNITY_NOT_FOUND", "a template can't be about a colleague's opportunity");

    // ---- Everything they can read, and what must not be in it ----------------------------------------------------
    const log = (user: any, more: Record<string, string> = {}) => as(user, () => listMessageLog(user, new URLSearchParams(more)));
    const places = async (user: any): Promise<Record<string, any>> => ({
      "the open chat": await as(user, () => getChat(user, chatId)),
      "the chat list": await as(user, () => listChats(user, { view: "ALL" })),
      "the inbox list": await as(user, () => listInbox(user, { view: "WAITING", limit: "50" })),
      "the inbox list of the team": await as(user, () => listInbox(user, { view: "TEAM" })),
      "the inbox choices": await as(user, () => inboxOptions(user)),
      "whose chat it is": await as(user, () => chatAssignment(user, chatId)),
      "the log": await log(user),
      "the log's message": await as(user, () => getMessageLogEntry(user, templated.messageId)),
      "the log's choices": await as(user, () => messageLogOptions(user)),
      "the template form": user === onlooker ? null : await as(user, () => chatTemplateForm(user, { numberId: number.id, leadId: student.id })),
    });
    // The value as it is, and a number however it is spaced.
    const holds = (value: unknown, secret: string) => { const written = JSON.stringify(value); return written.includes(secret) || written.replace(/[ ()-]/g, "").includes(secret); };
    const leaks = (found: Record<string, any>, ...secrets: string[]) => secrets.flatMap((secret) => Object.entries(found).filter(([, value]) => holds(value, secret)).map(([name]) => `${secret}: ${name}`));
    for (const [user, title, id] of [[seller, "MBA admission", mba], [mate, "BBA admission", matesDeal], [masked, "Loan help", maskedDeal], [onlooker, "Visa help", viewerDeal]] as const) {
      const seen = await places(user);
      equal(leaks(seen, OWNER, COMPANY), [], `${user.name}: nothing names the lead's owner or its company`);
      const chat = seen["the open chat"].chat;
      equal([chat.name, chat.ownerName, chat.leadClosed, chat.opportunityId, chat.opportunityTitle], [`${LEAD} Quill`, null, true, id, title], `${user.name}: the chat has the student's name, and links to their own opportunity`);
      const line = seen["the chat list"].chats.find((item: any) => item.id === chatId), team = seen["the inbox list of the team"].chats.find((item: any) => item.id === chatId);
      equal([line.name, line.leadClosed, team.name, team.ownerId, team.ownerSeen, team.mine], [`${LEAD} Quill`, true, `${LEAD} Quill`, null, null, false], `${user.name}: the lists say the same, without an owner`);
      equal([seen["whose chat it is"].leadClosed, seen["whose chat it is"].opportunityId, seen["whose chat it is"].owner, seen["whose chat it is"].pending], [true, id, null, null], `${user.name}: whose chat it is isn't said`);
      equal([seen["the log"].rows[0].who.name, seen["the log"].rows[0].who.leadClosed, seen["the log"].rows[0].who.opportunityId, seen["the log"].total], [`${LEAD} Quill`, true, id, 4], `${user.name}: the log has the chat's messages, linked to the opportunity`);
      equal([await log(user, { search: LEAD }), await log(user, { search: OWNER })].map((page) => page.total), [4, 0], `${user.name}: the log is searched by the student's name, never by the owner's`);
      for (const list of [listChats, listInbox] as const) {
        const found = async (search: string) => ((await as(user, () => list(user, { view: "ALL", search }) as Promise<{ chats: unknown[] }>)).chats.length);
        equal([await found(LEAD), await found(OWNER), await found("z_q")], [1, 0, 1], `${user.name}: ${list.name} finds the chat by the student's name and the WhatsApp name`);
      }
      const byOwner = await as(user, () => listInbox(user, { view: "ALL", owner: owner.id }));
      equal([byOwner.chats.length, seen["the inbox choices"].owners.some((item: any) => item.id === owner.id)], [0, false], `${user.name}: filtering by a guessed owner confirms nothing`);
      equal([await as(user, () => inboxCounts(user, {})).then((counts) => [counts.MINE, counts.TEAM, counts.UNKNOWN, counts.ALL])], [[0, 1, null, null]], `${user.name}: the chat counts under My team, and unknown numbers aren't theirs`);
    }
    const seen = await places(seller);
    const bubble = (found: Record<string, any>) => found["the open chat"].messages.find((item: any) => item.id === templated.messageId);
    ok(bubble(seen).body.startsWith(`Hi ${LEAD}, about MBA admission. We have `) && bubble(seen).body.includes(mail) && bubble(seen).body.endsWith(`Sales One (${MASKED_VALUE}, ${MASKED_VALUE}).`) && bubble(seen).hiddenPart === true, "the sent template shows placeholders for the owner and the company, and the name, phone and email as they are");
    equal([seen["the open chat"].canText, seen["the open chat"].messages.length], [true, 4], "they read the whole chat and may answer");
    ok(!holds(await as(mate, () => getChat(mate, chatId)), "MBA admission"), "a colleague's opportunity isn't named to someone who can't open it");
    ok(holds(seen["the open chat"].chat, student.digits), "the phone is the opportunity's own");
    const hidden = await places(masked);
    equal(leaks(hidden, student.digits, mail), [], "a phone and email hidden by a permission template stay hidden everywhere");
    equal([hidden["the open chat"].chat.phone, hidden["the open chat"].chat.phoneHidden, (await log(masked, { search: student.digits })).total], [null, true, 0], "the chat says the number is hidden, and its digits find nothing");
    await refused(() => as(onlooker, () => sendChatMessage(onlooker, chatId, { kind: "TEXT", body: "Hello", idempotencyKey: randomUUID() })), "NOT_ALLOWED", "a role that may only look at opportunities sends nothing");

    const nameless = { ...seller, role: { ...seller.role, permissions: { recordAccess: "OWN", modules: deals, fieldPermissions: { leads: { name: "hidden" } } } } };
    equal([leaks(await places(nameless), LEAD), (await log(nameless, { search: LEAD })).total], [[], 0], "a student's name hidden by a permission template stays hidden everywhere, and a search doesn't confirm it");

    // ---- Neither the lead nor an opportunity --------------------------------------------------------------------
    await refused(() => as(stranger, () => getChat(stranger, chatId)), "CHAT_NOT_FOUND", "a stranger can't open the chat");
    await refused(() => as(stranger, () => sendChatMessage(stranger, chatId, { kind: "TEXT", body: "Hello", idempotencyKey: randomUUID() })), "CHAT_NOT_FOUND", "or write in it");
    await refused(() => as(stranger, () => readChatFile(stranger, chatId, file.messageId)), "CHAT_NOT_FOUND", "or open its file");
    await refused(() => as(stranger, () => markChatRead(stranger, chatId)), "CHAT_NOT_FOUND", "or mark it read");
    await refused(() => as(stranger, () => chatAssignment(stranger, chatId)), "CHAT_NOT_FOUND", "or ask whose it is");
    await refused(() => as(stranger, () => getMessageLogEntry(stranger, text.messageId)), "NOT_FOUND", "or read a message in the log");
    equal([(await log(stranger)).total, (await as(stranger, () => listChats(stranger, {}))).chats.length], [0, 0], "and their lists are empty");
    await q(`update "Opportunity" set "ownerId" = $2 where id = $1`, [strangersDeal, seller.id]);
    const otherChat = (await open(seller, other.id, strangersDeal)).conversationId;
    await q(`update "Opportunity" set "ownerId" = $2 where id = $1`, [strangersDeal, stranger.id]);
    await refused(() => as(seller, () => getChat(seller, otherChat)), "CHAT_NOT_FOUND", "an opportunity that is given away takes the chat with it");
    for (const [column, value] of [["deletedAt", new Date()], ["mergedIntoId", mba]] as const) {
      await q(`update "Opportunity" set "${column}" = $2 where id = $1`, [viewerDeal, value]);
      await refused(() => as(onlooker, () => getChat(onlooker, chatId)), "CHAT_NOT_FOUND", `an opportunity with ${column} set opens nothing`);
      await q(`update "Opportunity" set "${column}" = null where id = $1`, [viewerDeal]);
    }

    // ---- What changes the lead still needs the lead -----------------------------------------------------------------
    await deliver({ phone: `+91${++national}`, name: "Someone New" }, "Hello there");
    const unknown = (await q(`select id from "WhatsAppConversation" where "tenantId" = $1 and "leadId" is null`, [tenantId]))[0].id as string;
    for (const user of [seller, mate]) await refused(() => as(user, () => assignChat(user, chatId, { ownerId: user.id })), "LEAD_CLOSED", `${user.name} can't take over the lead by assigning its chat`);
    equal((await q(`select "ownerId" from "Lead" where id = $1`, [student.id]))[0].ownerId, owner.id, "the lead keeps its owner");
    for (const user of [seller, allDeals]) {
      await refused(() => as(user, () => getChat(user, unknown)), "CHAT_NOT_FOUND", `${user.name}: a chat that is nobody's lead stays with people who see every lead`);
      await refused(() => as(user, () => addLeadFromChat(user, unknown, { name: "New" })), "NOT_ALLOWED", `${user.name} can't add a lead from it`);
      await refused(() => as(user, () => linkChat(user, unknown, { leadId: student.id })), user === seller ? "LEAD_NOT_FOUND" : "NOT_ALLOWED", `${user.name} can't link it to a lead`);
      const options = await as(user, () => inboxOptions(user));
      equal([options.canSend, options.canUseLeads, options.canAssign, options.canAddLead, options.owners, options.views.includes("UNKNOWN")], [true, false, false, false, [], false], `${user.name}: none of it is offered`);
    }
    const everyDeal = await as(allDeals, () => listChats(allDeals, { view: "ALL" }));
    equal([everyDeal.chats.map((chat) => chat.id), everyDeal.chats.every((chat) => (chat as any).leadClosed), holds(everyDeal, OWNER)], [[chatId], true, false], "every opportunity without Leads: every student's chat, no owner's name");
    await refused(() => as(allDeals, () => loadWaEnv(allDeals, NO_WHATSAPP_FILTERS)), "NOT_ALLOWED", "the WhatsApp reports still need Leads");
    await refused(() => as(allDeals, () => messageLogFileRows(allDeals, new URLSearchParams(), 10)), "NOT_ALLOWED", "and so does the log as a file");

    // ---- When the student answers ---------------------------------------------------------------------------------------
    // Whoever of ours wrote last is told beside the lead's owner (owner decision, 27 Dec 2026).
    const bells = async () => (await q(`select "userId", message, data from "Notification" where "tenantId" = $1 order by "createdAt", id`, [tenantId])) as Array<{ userId: string; message: string; data: any }>;
    const told = async () => (await bells()).map((row) => row.userId).sort();
    const both2 = [owner.id, seller.id].sort();
    const writes = async (user: any) => { await as(user, () => sendChatMessage(user, chatId, { kind: "TEXT", body: "Noted.", idempotencyKey: randomUUID() })); };
    const answered = async (user: any | null, text: string) => {
      await q(`delete from "Notification" where "tenantId" = $1`, [tenantId]);
      if (user) await writes(user);
      await deliver({ phone: student.phone, name: "z_q" }, text);
      return told();
    };
    equal(await answered(seller, "Thank you"), both2, "the lead's owner and the person who wrote from the opportunity are told");
    const sellers = (await bells()).find((row) => row.userId === seller.id)!;
    equal([sellers.message, sellers.data.type, sellers.data.entityType, [mba, mbaOld].includes(sellers.data.entityId), sellers.data.conversationId], [`From ${LEAD} Quill`, "WHATSAPP_MESSAGE", "OPPORTUNITY", true, chatId], "theirs opens the chat and points to their opportunity, not to the closed lead");
    const unnamed = { ...seller, role: { ...seller.role, permissions: { ...seller.role.permissions, fieldPermissions: { leads: { name: "hidden" } } } } };
    ok(!JSON.stringify(await as(seller, () => maskNotificationsForUser(unnamed, [{ title: "New WhatsApp message", message: sellers.message, data: sellers.data }]))).includes(LEAD), "without the name for somebody who may not see names");
    await deliver({ phone: student.phone, name: "z_q" }, "One more thing");
    equal(await told(), both2, "a second message doesn't ring again");
    await as(seller, () => markChatRead(seller, chatId));
    equal((await q(`select "userId" from "Notification" where "tenantId" = $1 and "isRead" = false`, [tenantId])).map((row) => row.userId), [owner.id], "reading clears their own notification only");
    equal(await answered(owner, "And now?"), [owner.id], "once the lead's owner wrote last, only the owner is told");
    await writes(seller);
    const dealOwner = (id: string) => q(`update "Opportunity" set "ownerId" = $2 where id = any($1::text[])`, [[mba, mbaOld], id]);
    await dealOwner(stranger.id);
    equal(await answered(null, "Anybody there?"), [owner.id], "somebody who can't open the chat any more isn't told");
    await dealOwner(seller.id);
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [seller.id]);
    equal(await answered(null, "Hello?"), [owner.id], "nor somebody whose account is switched off");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [seller.id]);
    await as(owner, () => markChatRead(owner, chatId));
    await new Promise((resolve) => setTimeout(resolve, 20));
    equal(await answered(null, "Thank you"), both2, "with their access back they are told again");
    const unread = async (user: any) => ((await as(user, () => chatButton(user))) as any).unread as number;
    equal([await unread(owner), await unread(seller)], [1, 0], "and has it as unread");
    ok((await as(seller, () => listInbox(seller, { view: "WAITING" }))).chats.some((chat) => chat.id === chatId), "the person who wrote from the opportunity finds it under Waiting for a reply");
    // ---- The Activity tab: a message sent from an opportunity shows there too (owner, 27 Dec 2026) -----------------------
    const entries = async (user: any, type: "LEAD" | "OPPORTUNITY", id: string) => (await as(user, () => getRecordFeedForUser(user, type, id, { limit: 50 }))).items.filter((item: any) => item.whatsapp) as any[];
    const onDeal = await entries(seller, "OPPORTUNITY", mba);
    equal([onDeal.length, onDeal[0]?.whatsapp.message.id], [1, templated.messageId], "the opportunity has the template that was sent about it, and nothing else of the chat");
    ok(holds(onDeal, LEAD) && !holds(onDeal, OWNER) && !holds(onDeal, COMPANY) && holds(onDeal, MASKED_VALUE), "read as in the chat: the student's name, a placeholder for the lead's owner and company");
    equal(onDeal[0].links.map((link: any) => link.href), [null], "and the lead it names isn't linked for someone who can't open it");
    const before = (await entries(owner, "LEAD", student.id)).length;
    const say = (user: any, body: string, sentFrom?: string) => as(user, () => sendChatMessage(user, chatId, { kind: "TEXT", body, ...(sentFrom ? { sentFrom } : {}), idempotencyKey: randomUUID() }));
    await say(seller, "Sent from the MBA page.", mba);
    const second = new FormData();
    second.set("file", new File([new Uint8Array(Buffer.from("%PDF-1.7 hostel"))], "Hostel.pdf")); second.set("caption", "Rooms"); second.set("idempotencyKey", randomUUID()); second.set("sentFrom", mbaOld);
    const secondFile = await as(seller, () => sendChatFile(seller, chatId, second));
    storedKeys.push((await q(`select media ->> 'storageKey' as k from "WhatsAppMessage" where id = $1`, [secondFile.messageId]))[0].k);
    await as(seller, () => sendChatMessage(seller, chatId, { kind: "TEMPLATE", templateId: all.open_note.id, values: { "body.1": "Rooms are open" }, sentFrom: mbaOld, idempotencyKey: randomUUID() }));
    await say(seller, "Sent from the inbox.");
    await say(seller, "Says it is from a colleague's opportunity.", matesDeal);
    await say(seller, "Says it is from another student's opportunity.", strangersDeal);
    await deliver({ phone: student.phone, name: "z_q" }, "Thank you, I will look.");
    const lines = async (user: any, id: string) => (await entries(user, "OPPORTUNITY", id)).map((item) => item.excerpt);
    equal(await lines(seller, mba), ["Sent from the MBA page.", onDeal[0].excerpt], "text sent from an opportunity shows on it, newest first");
    equal((await lines(seller, mbaOld)).length, 2, "a file and a template sent from another one show on that one");
    equal([await lines(mate, matesDeal), await lines(stranger, strangersDeal)], [[], []], "a message can't be put on an opportunity the sender can't open, or on another student's; it still goes");
    const onLead = await entries(owner, "LEAD", student.id);
    equal(onLead.length, before + 7, "the lead's Activity tab has every message, sent and received");
    equal(onLead.filter((item) => item.links.length).map((item) => item.links[0].href), [null, null, null, null], "and says which came from an opportunity, without a link for someone who can't open it");
    equal((await entries(allDeals, "OPPORTUNITY", mba)).length, 2, "someone else who can open the opportunity sees them too");
    await refused(() => entries(mate, "OPPORTUNITY", mba), "RECORD_NOT_FOUND", "someone who can't open the opportunity gets nothing");

    // ---- People who work with leads, and partner logins: as before --------------------------------------------------------
    const forOwner = await places(owner);
    equal([forOwner["the open chat"].chat.name, forOwner["the open chat"].chat.ownerName, "leadClosed" in forOwner["the open chat"].chat, forOwner["the inbox choices"].canAssign], [`${LEAD} Quill`, `${OWNER} Person`, false, true], "the lead's owner sees the lead's name and owner and may assign");
    ok(bubble(forOwner).body.startsWith(`Hi ${LEAD}, about ${MASKED_VALUE}.`), "and reads the name in the sent template; the opportunity isn't theirs to read");
    await refused(() => as(owner, () => getChat(owner, unknown)), "CHAT_NOT_FOUND", "someone with their own leads only doesn't get unknown numbers");
    equal([(await as(mixed, () => listChats(mixed, { view: "UNKNOWN" }))).chats.length, (await as(mixed, () => getChat(mixed, chatId))).chat.name], [1, `${LEAD} Quill`], "someone who sees every lead does, and reads every chat by the lead's name");
    // May look at every lead but edit opportunities only: writes where an opportunity is theirs.
    const both = { ...mixed, role: { ...mixed.role, permissions: { recordAccess: "ALL", modules: { leads: "read", opportunities: "write" } } } };
    equal((await as(both, () => getChat(both, chatId))).canText, true, "a lead to look at and an opportunity to edit: they may write");
    const lonely = await lead("Without Opportunity", owner.id), lonelyChat = (await open(owner, lonely.id)).conversationId;
    const shut = await as(both, () => getChat(both, lonelyChat));
    equal([shut.canText, shut.canTemplate, shut.textRefusal], [false, false, "You can read this chat, but your role can't write in it."], "without an opportunity they only read, and the chat says so");
    await refused(() => as(both, () => sendChatMessage(both, lonelyChat, { kind: "TEXT", body: "Hello", idempotencyKey: randomUUID() })), "CHAT_READ_ONLY", "and sending is refused with those words");
    await refused(() => open(partner, student.id, partnerDeal), "NOT_ALLOWED", "a partner login has nothing while the workspace doesn't allow it");
    await as(admin, () => updateWhatsAppSettings(admin, { partnerAccess: true }));
    await refused(() => open(partner, student.id, partnerDeal), "LEAD_NOT_FOUND", "allowed, it still chats with its own leads only");
    await refused(() => as(partner, () => getChat(partner, chatId)), "CHAT_NOT_FOUND", "an opportunity opens no chat for it");
    const partnerLead = await lead("Partner Student", partner.id);
    equal((await as(partner, async () => getChat(partner, (await openLeadChat(partner, { leadId: partnerLead.id })).conversationId))).chat.name, "Partner Student", "its own lead's chat works as before");

    // ---- Many chats: 20,000 students, most with an opportunity -------------------------------------------------------------
    {
      const T = volumeId, volumeType = randomUUID(), volumeStage = randomUUID(), connectionId = randomUUID(), numberId = randomUUID();
      const keeper = await person(T, "Volume Owner", { recordAccess: "OWN", modules: { leads: "write", opportunities: "write" } });
      const vSeller = await person(T, "Volume Seller", { recordAccess: "OWN", modules: deals }), vAll = await person(T, "Volume Head", { recordAccess: "ALL", modules: deals });
      await q(`insert into public."WhatsAppConnection" (id, "tenantId", provider, name, "accountId") values ($1, $2, 'META', 'Volume', $3)`, [connectionId, T, `46${n}`]);
      await q(`insert into public."WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "isDefault") values ($1, $2, $3, $4, '+91 80311 49051', true)`, [numberId, T, connectionId, `56${n}`]);
      await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Course', now())`, [volumeType, T, objects[T].opportunity]);
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $2, $3, 'Applied', 1, false, now())`, [volumeStage, T, volumeType]);
      const id = (kind: string) => `'${kind}-${n}-' || g`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", "updatedAt") select ${id("l")}, $1, $2, 'Student ' || g, $3, now() from generate_series(1, 20000) g`, [T, objects[T].lead, keeper.id]);
      // By the tables' owner: the app's role may not refresh what the database knows about them.
      const direct = new Pool({ connectionString: d.directDatabaseUrl(), max: 1 });
      // Counted before rows that point to them: with old figures ("no rows") each of the many new rows may read the whole table, for minutes.
      await direct.query('analyze "Lead"');
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") select ${id("o")}, $1, $2, ${id("l")}, $5, $6, 'Course ' || g, case when g % 50 = 0 then $3 else $4 end, now() from generate_series(1, 18000) g`, [T, objects[T].opportunity, vSeller.id, keeper.id, volumeType, volumeStage]);
      await q(`insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "leadId", "lastMessageAt", "lastInboundAt", "lastReceivedAt", "waitingSince") select ${id("c")}, $1, $2, '+9170' || lpad(g::text, 8, '0'), ${id("l")}, now() - make_interval(secs => g), now() - make_interval(secs => g), now() - make_interval(secs => g), case when g % 3 = 0 then now() - make_interval(secs => g) end from generate_series(1, 20000) g`, [T, numberId]);
      await direct.query('analyze "WhatsAppConversation"');
      await q(`insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, source, status, "occurredAt") select ${id("m")} || '-' || k, $1, ${id("c")}, 'IN', 'TEXT', 'Hello', 'CUSTOMER', 'RECEIVED', now() - make_interval(secs => g + k) from generate_series(1, 20000) g, generate_series(1, 3) k`, [T]);
      for (const table of ["Lead", "User", "Opportunity", "WhatsAppConversation", "WhatsAppMessage"]) await direct.query(`analyze "${table}"`);
      await direct.end();
      // Leads and Opportunities together: both rules are asked of every chat.
      const vBoth = { ...vSeller, name: "Volume Both", role: { ...vSeller.role, permissions: { recordAccess: "OWN", modules: { leads: "write", opportunities: "write" } } } };
      for (const [user, count] of [[vSeller, 360], [vBoth, 360], [vAll, 18000]] as const) {
        const timed = async <R>(label: string, run: () => Promise<R>): Promise<R> => {
          const start = Date.now(), result = await as(user, run), took = Date.now() - start;
          console.log(`20,000 chats: ${user.name}, ${label}: ${took} ms`);
          ok(took < SLOW_MS, `${user.name}, ${label}: under ${SLOW_MS} ms`);
          return result;
        };
        equal((await timed("the window's list", () => listChats(user, { view: "ALL" }))).chats.length, 30, `${user.name}: a full first page`);
        await timed("the inbox, My team", () => listInbox(user, { view: "TEAM" }));
        equal((await timed("the inbox, a name", () => listInbox(user, { view: "TEAM", search: "Student 1750" }))).chats.length, user === vAll ? 12 : 3, `${user.name}: found by the student's name`);
        equal((await timed("the counts", () => inboxCounts(user, {}))).TEAM, count, `${user.name}: every chat of an opportunity they can open`);
        await timed("the button's number", () => chatButton(user));
        await timed("the log", () => listMessageLog(user, new URLSearchParams()));
      }
    }

    console.log(`WhatsApp opportunity smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    for (const key of storedKeys) await deletePrivateFile(key).catch(() => undefined);
    await removeWorkspaces(q, [tenantId, volumeId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
