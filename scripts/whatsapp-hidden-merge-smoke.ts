/**
 * Local-only real-database check that a value merged into a WhatsApp template from a hidden field stays
 * hidden after sending (owner, 26 Dec 2026): Meta gets the real value; a person who may not see the field
 * reads a placeholder in the chat, both chat lists, the lead's Activity tab, the WhatsApp log, its file and a
 * campaign's pages, and no answer holds the real value; a workspace admin with such a permission template
 * is held to it, one without reads everything. The same for a campaign's and an automation's message. A
 * message from before this is unchanged. Erasing a lead removes the heading files chosen for that lead's
 * messages and never a template's own file or a file another lead's message holds. Meta is a stand-in: no
 * real provider is called.
 *
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 *   tsx scripts/whatsapp-hidden-merge-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { mergeRecordsForTenant } from "../src/lib/repositories/dedupe-postgres";
import { getPrivacyRequestDownload, runPrivacyDeleteForLead, runPrivacyExportForLead } from "../src/lib/repositories/privacy-postgres";
import { getMarketingCampaignForTenant, launchMarketingCampaignForTenant, previewMarketingCampaignAudienceForTenant, updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant } from "../src/lib/server/marketing-communications";
import { listWhatsAppCampaignRecipients, sendWhatsAppCampaignTest } from "../src/lib/server/marketing-whatsapp";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { fetchTableExport } from "../src/lib/server/table-exports";
import { inTenant } from "../src/lib/server/whatsapp/access";
import { sendTemplateStep } from "../src/lib/server/whatsapp/automation";
import { createMetaConnection, getWhatsAppSettings } from "../src/lib/server/whatsapp/connections";
import { getChat, listChats, openLeadChat } from "../src/lib/server/whatsapp/conversations";
import { listInbox } from "../src/lib/server/whatsapp/inbox";
import { getMessageLogEntry, listMessageLog } from "../src/lib/server/whatsapp/message-log";
import { sendChatMessage, sendDueMessages } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { chatTemplateForm, listTemplatesForAdmin, saveTemplateFile, syncTemplates, updateTemplate } from "../src/lib/server/whatsapp/templates";
import { deletePrivateFile, readPrivateFile } from "../src/lib/storage/file-storage";
import { tableExportRequest } from "../src/lib/table-export-keys";
import { MASKED_VALUE } from "../src/lib/whatsapp/blanks";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
// Built here, never written out as one value.
const TOKEN = "stand-in access token for the hidden merge smoke".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the hidden merge smoke".replace(/ /g, "-");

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

  const tenantId = randomUUID(), otherTenantId = randomUUID();
  // Digits only, unique per run: two modes can run side by side on one database.
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  const WABA = `49${n}`, PHONE_ID = `59${n}`;
  // Values nobody would write by chance, so finding one anywhere is a finding.
  const FEE = `FEE${n}`, PLAN = `PLAN${n}`;
  const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);

  type Sent = { to?: string; template?: any; biz_opaque_callback_data: string };
  const sent: Sent[] = [];
  let counter = 0;
  const base = { language: "en", status: "APPROVED" };
  const templates = [
    { id: "1", name: "fee_note", category: "MARKETING", ...base, components: [{ type: "BODY", text: "Hi {{1}}, your fee of {{2}} is due. Your number is {{3}}." }] },
    { id: "2", name: "cards_note", category: "MARKETING", ...base, components: [{ type: "BODY", text: "Courses for you." }, { type: "CAROUSEL", cards: [
      { components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "MBA, fee {{1}}." }] }, { components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "BBA, ask us." }] }] }] },
    { id: "3", name: "plan_note", category: "UTILITY", ...base, components: [{ type: "BODY", text: "Your plan is {{1}}." }] },
    { id: "4", name: "typed_note", category: "UTILITY", ...base, components: [{ type: "BODY", text: "A note: {{1}}." }] },
    { id: "5", name: "picture_note", category: "UTILITY", ...base, components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Please look." }] },
  ];
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const path = new URL(url).pathname.replace("/v26.0/", "");
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 49050", verified_name: "Merge School", quality_rating: "GREEN" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates")) return reply(200, { data: templates });
    if (path.endsWith("/media") && init.method === "POST") return reply(200, { id: `media-${n}-${++counter}` });
    if (path.endsWith("/messages")) {
      sent.push(JSON.parse(init.body as string));
      return reply(200, { messages: [{ id: `wamid.hm.${n}.${++counter}` }], contacts: [{ input: sent.at(-1)!.to }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  });
  const storedKeys: string[] = [];

  try {
    // ---- Workspaces, people and what each may not see -----------------------------------------------------
    const objects: Record<string, string> = {};
    for (const [id, name] of [[tenantId, "Hidden merge smoke school"], [otherTenantId, "Hidden merge smoke other"]]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      for (const object of ["lead", "opportunity", "activity"]) {
        const objectId = randomUUID();
        if (id === tenantId) objects[object] = objectId;
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectId, id, object]);
      }
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), id]);
    }
    const typeId = randomUUID(), otherType = randomUUID(), stage = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $3, $4, 'Admission', now()), ($2, $3, $4, 'Hostel', now())`, [typeId, otherType, tenantId, objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $2, $3, 'Applied', 1, false, now())`, [stage, tenantId, typeId]);
    let order = 0;
    const person = async (tenant: string, name: string, permissions: Record<string, unknown>, hidden?: Record<string, Record<string, string>>) => {
      const roleId = randomUUID(), id = randomUUID(), templateId = hidden ? randomUUID() : null;
      if (hidden) await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "isActive", "updatedAt") values ($1, $2, $3, $4, true, now())`, [templateId, tenant, `${name} template`, { actions: {}, fieldPermissions: hidden }]);
      await q(`insert into "Role" (id, "tenantId", name, permissions, "permissionTemplateId", "updatedAt") values ($1, $2, $3, $4, $5, now())`, [roleId, tenant, `${name} role`, permissions, templateId]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now() - make_interval(mins => $6), now())`,
        [id, tenant, `whm.${id.slice(0, 8)}@smoke.invalid`, name, roleId, 100 - ++order]);
      return (await getCurrentUserById(id)) as any;
    };
    const everything = { leads: "write", opportunities: "write", activities: "write" };
    const writer = { recordAccess: "OWN", modules: everything }, seesAll = { recordAccess: "ALL", modules: everything }, adminRole = { recordAccess: "ALL", modules: { admin: "full" } };
    const admin = await person(tenantId, "Asha Admin", adminRole);
    const strictAdmin = await person(tenantId, "Hema Admin", adminRole, { lead: { fee_due: "hidden", phone: "hidden" }, [`opportunity:${typeId}`]: { plan: "hidden" } });
    const nikhil = await person(tenantId, "Nikhil Feehidden", writer, { lead: { fee_due: "hidden" }, [`opportunity:${typeId}`]: { plan: "hidden" } });
    const pia = await person(tenantId, "Pia Phonehidden", writer, { lead: { phone: "hidden" } });
    const typed = await person(tenantId, "Tara Othertype", seesAll, { [`opportunity:${otherType}`]: { plan: "hidden" } });
    const noDeals = await person(tenantId, "Noor Nodeals", { recordAccess: "ALL", modules: { leads: "write", opportunities: "none", activities: "write" } });
    const otherAdmin = await person(otherTenantId, "Omar Other", adminRole);
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, run);

    const field = async (object: string, key: string, label: string) => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, 'TEXT', true, true, now())`, [id, tenantId, objects[object], key, label]);
      return id;
    };
    const feeField = await field("lead", "fee_due", "Fee due"), planField = await field("opportunity", "plan", "Plan");
    const custom = (objectType: string, fieldId: string, recordId: string, value: string) =>
      q(`insert into "CustomFieldValue" (id, "tenantId", "objectType", "fieldDefinitionId", "recordId", "valueString", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [randomUUID(), tenantId, objectType, fieldId, recordId, value]);
    let national = 6300000000 + ((process.pid % 6999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string) => {
      const id = randomUUID(), phone = `+91${++national}`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`, [id, tenantId, objects.lead, name, phone, phone.slice(3), ownerId]);
      await custom("LEAD", feeField, id, FEE);
      return { id, phone, digits: phone.slice(3), name };
    };
    const priya = await lead("Priya Sharma", nikhil.id), ravi = await lead("Ravi Kumar", pia.id), gita = await lead("Gita Nair", nikhil.id), meena = await lead("Meena Iyer", nikhil.id), kiran = await lead("Kiran Rao", nikhil.id);
    const deal = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'MBA admission', $7, now())`, [deal, tenantId, objects.opportunity, priya.id, typeId, stage, nikhil.id]);
    await custom("OPPORTUNITY", planField, deal, PLAN);

    // ---- The account and the templates: every blank locked, filled from a field -------------------------------
    const connection = await as(admin, () => createMetaConnection(admin, { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET }));
    const [number] = ((await as(admin, () => getWhatsAppSettings(admin))) as any).connections[0].numbers as any[];
    await as(admin, () => syncTemplates(admin, connection.id));
    const all = Object.fromEntries((await as(admin, () => listTemplatesForAdmin(admin))).map((row) => [row.name, row])) as Record<string, any>;
    const upload = async (templateId: string, key: string, name: string) => {
      const form = new FormData();
      form.set("key", key);
      form.set("file", new File([new Uint8Array(JPG)], name));
      await as(admin, () => saveTemplateFile(admin, templateId, form));
      const storageKey = (await q(`select variables -> $2 -> 'file' ->> 'storageKey' as k from "WhatsAppTemplate" where id = $1`, [templateId, key]))[0].k as string;
      storedKeys.push(storageKey);
      return storageKey;
    };
    const setUp = (templateId: string, variables: Record<string, unknown>) => as(admin, () => updateTemplate(admin, templateId, { variables } as any));
    await setUp(all.fee_note.id, { "body.1": { source: "lead.firstName", editable: false }, "body.2": { source: "lead.fee_due", editable: false }, "body.3": { source: "lead.phone", editable: false } });
    await upload(all.cards_note.id, "card.0.header.media", "mba.jpg");
    await upload(all.cards_note.id, "card.1.header.media", "bba.jpg");
    await setUp(all.cards_note.id, { "card.0.header.media": { source: "file", editable: false }, "card.1.header.media": { source: "file", editable: false }, "card.0.body.1": { source: "lead.fee_due", editable: false } });
    await setUp(all.plan_note.id, { "body.1": { source: "opportunity.plan", fallback: "not chosen yet", editable: false } });
    await setUp(all.typed_note.id, { "body.1": { source: "none", editable: true } });
    const defaultPicture = await upload(all.picture_note.id, "header.media", "default.jpg");
    await setUp(all.picture_note.id, { "header.media": { source: "file", editable: true } });

    // ---- Everything one person can read of a lead's chat, by where they read it ---------------------------------
    const chatOn = async (user: any, leadId: string) => (await as(user, () => openLeadChat(user, { leadId }))).conversationId;
    const send = (user: any, chatId: string, templateId: string, values: Record<string, string> = {}, files: Record<string, File> = {}) =>
      as(user, () => sendChatMessage(user, chatId, { kind: "TEMPLATE", templateId, values, idempotencyKey: randomUUID() }, files));
    const got = (messageId: string) => sent.find((item) => item.biz_opaque_callback_data === messageId)?.template;
    const params = (messageId: string) => (got(messageId)?.components ?? []).filter((part: any) => part.type === "body").flatMap((part: any) => part.parameters.map((item: any) => item.text));
    const log = (user: any, more: Record<string, string> = {}) => as(user, () => listMessageLog(user, new URLSearchParams(more)));
    const places = async (user: any, leadId: string, chatId: string, messageId: string): Promise<Record<string, any>> => ({
      "the open chat": await as(user, () => getChat(user, chatId)),
      "the chat list": await as(user, () => listChats(user, { view: "ALL" })),
      "the inbox list": await as(user, () => listInbox(user, { view: "MINE" })),
      "the inbox list (everyone's)": await as(user, () => listInbox(user, { view: "ALL" })),
      "the Activity tab": await as(user, () => getRecordFeedForUser(user, "LEAD", leadId, { limit: 50 })),
      "the WhatsApp log": await log(user),
      "the log's opened message": await as(user, () => getMessageLogEntry(user, messageId)),
      "the log's file": await as(user, () => fetchTableExport(user, tableExportRequest("WHATSAPP_MESSAGES", {}), "Asia/Kolkata")),
      "the template form": await as(user, () => chatTemplateForm(user, { numberId: number.id, leadId })),
    });
    // The value as it is, and a number however it is spaced.
    const holds = (value: unknown, secret: string) => { const text = JSON.stringify(value); return text.includes(secret) || text.replace(/[ ()-]/g, "").includes(secret); };
    const leaks = (found: Record<string, any>, secret: string) => Object.entries(found).filter(([, value]) => holds(value, secret)).map(([name]) => name);
    const bubble = (found: Record<string, any>, id: string) => found["the open chat"].messages.find((item: any) => item.id === id);
    const viewed = (found: Record<string, any>, id: string) => found["the Activity tab"].items.map((item: any) => item.whatsapp?.message).find((message: any) => message?.id === id);
    const line = (found: Record<string, any>, chatId: string, list = "the chat list") => found[list].chats.find((chat: any) => chat.id === chatId)?.preview.text;

    // ---- A person with a hidden custom field sends it from the chat ----------------------------------------------
    const priyaChat = await chatOn(nikhil, priya.id);
    const fee = await send(nikhil, priyaChat, all.fee_note.id);
    const feeText = (value: string, phone: string) => `Hi Priya, your fee of ${value} is due. Your number is ${phone}.`;
    const realPhone = params(fee.messageId)[2] as string;
    equal([params(fee.messageId).slice(0, 2), realPhone.replace(/\D/g, "").endsWith(priya.digits)], [["Priya", FEE], true], "Meta gets the real values");
    const seen = await places(nikhil, priya.id, priyaChat, fee.messageId);
    const masked = feeText(MASKED_VALUE, realPhone);
    equal(leaks(seen, FEE), [], "no answer the sender gets holds the fee he may not see");
    equal([bubble(seen, fee.messageId).body, bubble(seen, fee.messageId).hiddenPart], [masked, true], "the chat shows the placeholder and says a part is hidden");
    equal([viewed(seen, fee.messageId).body, viewed(seen, fee.messageId).hiddenPart], [masked, true], "\"View message\" on the Activity tab shows the same");
    equal([line(seen, priyaChat), line(seen, priyaChat, "the inbox list"), seen["the log's opened message"].message.body, seen["the log's opened message"].message.hiddenPart], [masked, masked, masked, true], "so do both lists' preview lines and the message opened from the log");
    equal([(await log(nikhil, { search: FEE })).total, (await as(nikhil, () => listChats(nikhil, { view: "ALL", search: FEE }))).chats.length, (await as(nikhil, () => listInbox(nikhil, { view: "ALL", search: FEE }))).chats.length], [0, 0, 0], "searching for the hidden value finds nothing");

    // ---- Who may see the field reads it; an admin with a permission template doesn't -----------------------------
    const forAdmin = await places(admin, priya.id, priyaChat, fee.messageId);
    equal([bubble(forAdmin, fee.messageId).body, bubble(forAdmin, fee.messageId).hiddenPart, viewed(forAdmin, fee.messageId).body, line(forAdmin, priyaChat), forAdmin["the log's opened message"].message.body],
      [feeText(FEE, realPhone), undefined, feeText(FEE, realPhone), feeText(FEE, realPhone), feeText(FEE, realPhone)], "an admin without a permission template reads the message as it was sent, with no note");
    equal(leaks(forAdmin, FEE), ["the open chat", "the chat list", "the inbox list (everyone's)", "the Activity tab", "the log's opened message", "the template form"], "so the places looked at do show the value to someone who may see it");
    const forStrict = await places(strictAdmin, priya.id, priyaChat, fee.messageId);
    equal([leaks(forStrict, FEE), leaks(forStrict, priya.digits), bubble(forStrict, fee.messageId).body, viewed(forStrict, fee.messageId).hiddenPart], [[], [], feeText(MASKED_VALUE, MASKED_VALUE), true], "an admin whose permission template hides both fields reads neither, anywhere");

    // ---- A person with hidden phone numbers -----------------------------------------------------------------------
    const raviChat = await chatOn(pia, ravi.id);
    const toRavi = await send(pia, raviChat, all.fee_note.id);
    ok(String(params(toRavi.messageId)[2]).replace(/\D/g, "").endsWith(ravi.digits), "Meta gets the real number");
    const forPia = await places(pia, ravi.id, raviChat, toRavi.messageId);
    equal([leaks(forPia, ravi.digits), bubble(forPia, toRavi.messageId).body, bubble(forPia, toRavi.messageId).hiddenPart], [[], `Hi Ravi, your fee of ${FEE} is due. Your number is ${MASKED_VALUE}.`, true], "a hidden number is the placeholder everywhere; the fee, which she may see, is there");
    equal((await log(pia, { search: ravi.digits })).total, 0, "and typing its digits finds nothing");

    // ---- Cards, an opportunity's field, what the sender typed ----------------------------------------------------
    const cards = await send(nikhil, priyaChat, all.cards_note.id);
    ok(JSON.stringify(got(cards.messageId)).includes(FEE), "a card goes out with the real value");
    const afterCards = await places(nikhil, priya.id, priyaChat, cards.messageId);
    equal([leaks(afterCards, FEE), bubble(afterCards, cards.messageId).template.cards.map((card: any) => [card.media?.name, card.body]), viewed(afterCards, cards.messageId).hiddenPart], [[], [["mba.jpg", `MBA, fee ${MASKED_VALUE}.`], ["bba.jpg", "BBA, ask us."]], true], "a carousel's card hides it too, and keeps its picture");
    const plan = await send(nikhil, priyaChat, all.plan_note.id);
    equal(params(plan.messageId), [PLAN], "an opportunity's field goes out as it is");
    const body = async (user: any, id: string) => { const found = (await as(user, () => getChat(user, priyaChat))); return [found.messages.find((item: any) => item.id === id)?.body, holds(found, PLAN)]; };
    equal(await body(nikhil, plan.messageId), [`Your plan is ${MASKED_VALUE}.`, false], "hidden for that opportunity's type: the placeholder");
    equal(leaks(await places(nikhil, priya.id, priyaChat, plan.messageId), PLAN), [], "and in none of the other places either");
    equal(await body(typed, plan.messageId), [`Your plan is ${PLAN}.`, true], "hidden for another type only: the real text");
    equal(await body(noDeals, plan.messageId), [`Your plan is ${MASKED_VALUE}.`, false], "a role that doesn't reach opportunities reads no value of one");
    const note = await send(nikhil, priyaChat, all.typed_note.id, { "body.1": "bring your ID" });
    equal([bubble(await places(strictAdmin, priya.id, priyaChat, note.messageId), note.messageId).body, (await as(strictAdmin, () => getChat(strictAdmin, priyaChat))).messages.find((item) => item.id === note.messageId)?.hiddenPart], ["A note: bring your ID.", undefined], "what the sender typed is shown to everyone who may read the chat");

    // ---- A campaign: the check before launch, a test, the message, the recipients ----------------------------------
    const listId = randomUUID();
    await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, 'Everyone', 'STATIC', true, $3, now())`, [listId, tenantId, admin.id]);
    await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") values ($1, $2, $3::uuid, $4, $5, now())`, [randomUUID(), tenantId, listId, gita.id, admin.id]);
    const campaign = (await as(strictAdmin, () => upsertMarketingCampaignForTenant(strictAdmin, { name: "Fees", channel: "WHATSAPP", audienceType: "LEAD_LIST", audienceConfig: { leadListId: listId }, fallbackConfig: { whatsapp: { numberId: number.id, templateId: all.fee_note.id } }, quietHours: { enabled: false }, throttlePerMinute: 600 } as any))) as any;
    const before = (await as(strictAdmin, () => previewMarketingCampaignAudienceForTenant(strictAdmin, campaign))) as any;
    equal([before.whatsapp.preview.text.body, before.whatsapp.preview.hiddenPart, holds(before.whatsapp, FEE), holds(before.whatsapp, gita.digits)], [`Hi Gita, your fee of ${MASKED_VALUE} is due. Your number is ${MASKED_VALUE}.`, true, false, false], "the check before launch shows a strict admin the placeholder");
    const open = (await as(admin, () => previewMarketingCampaignAudienceForTenant(admin, campaign))) as any;
    equal([holds(open.whatsapp.preview, FEE), open.whatsapp.preview.hiddenPart], [true, undefined], "and the real text to an admin without a permission template");
    const test = await as(strictAdmin, () => sendWhatsAppCampaignTest(strictAdmin, campaign, meena.id));
    ok(JSON.stringify(got(test.messageId)).includes(FEE), "a test goes out with the real value");
    equal([leaks(await places(strictAdmin, meena.id, test.conversationId, test.messageId), FEE), leaks(await places(nikhil, meena.id, test.conversationId, test.messageId), FEE)], [[], []], "and is hidden in the chat like the campaign's own message");
    await as(admin, () => updateMarketingCampaignStatusForTenant(admin, campaign.id, "APPROVED"));
    await as(admin, () => launchMarketingCampaignForTenant(admin, campaign.id));
    await sendDueMessages();
    const [toGita] = await q(`select id, "conversationId" from "WhatsAppMessage" where "tenantId" = $1 and "templateSnapshot" -> 'campaign' ->> 'id' = $2`, [tenantId, campaign.id]);
    ok(JSON.stringify(got(toGita.id)).includes(FEE), "the campaign's message carries the real value to Meta");
    const forOwner = await places(nikhil, gita.id, toGita.conversationId, toGita.id);
    equal([leaks(forOwner, FEE), bubble(forOwner, toGita.id).body.startsWith(`Hi Gita, your fee of ${MASKED_VALUE} is due.`), bubble(forOwner, toGita.id).campaign], [[], true, "Fees"], "the lead's owner reads the placeholder in it");
    const pages = { recipients: await as(strictAdmin, () => listWhatsAppCampaignRecipients(strictAdmin, campaign.id, { filter: "ALL", page: 1, pageSize: 50 })), campaign: await as(strictAdmin, () => getMarketingCampaignForTenant(strictAdmin, campaign.id)) };
    equal([pages.recipients.total, leaks(pages, FEE), leaks(pages, gita.digits)], [1, [], []], "neither the campaign's recipients nor its page holds a hidden value");

    // ---- An automation --------------------------------------------------------------------------------------------
    const stepData = { templateId: all.fee_note.id, variables: { "body.1": { source: "lead.firstName" }, "body.2": { source: "lead.fee_due" }, "body.3": { source: "text", value: "on your card" } }, anyTime: true };
    equal(await as(admin, () => inTenant(admin, (tx) => sendTemplateStep(tx, { tenantId, leadId: priya.id, opportunityId: null, data: stepData, idempotencyKey: `step:${randomUUID()}` }))), { sent: true, template: "fee_note" }, "an automation sends the same template");
    // On a lead the step reads its newest open opportunity, and the message doesn't say which.
    await as(admin, () => inTenant(admin, (tx) => sendTemplateStep(tx, { tenantId, leadId: priya.id, opportunityId: null, data: { templateId: all.plan_note.id, variables: { "body.1": { source: "opportunity.plan" } }, anyTime: true }, idempotencyKey: `step:${randomUUID()}` })));
    await sendDueMessages();
    const automatic = await q(`select id from "WhatsAppMessage" where "tenantId" = $1 and "conversationId" = $2 and source = 'AUTOMATION' order by "occurredAt", id`, [tenantId, priyaChat]);
    equal([automatic.length, params(automatic[0].id)[1], params(automatic[1].id)], [2, FEE, [PLAN]], "with the real values");
    const afterStep = await places(nikhil, priya.id, priyaChat, automatic[1].id);
    equal([leaks(afterStep, FEE), leaks(afterStep, PLAN), bubble(afterStep, automatic[0].id).body, bubble(afterStep, automatic[1].id).body], [[], [], `Hi Priya, your fee of ${MASKED_VALUE} is due. Your number is on your card.`, `Your plan is ${MASKED_VALUE}.`], "and the person who may not see them reads placeholders");
    equal((await body(noDeals, automatic[1].id)), [`Your plan is ${MASKED_VALUE}.`, false], "so does a role that doesn't reach opportunities");
    const holding = async (table: string) => (await q(`select count(*)::int as c from "${table}" t where t."tenantId"::text = $1 and (row_to_json(t)::text like $2 or row_to_json(t)::text like $3)`, [tenantId, `%${FEE}%`, `%${PLAN}%`]))[0].c as number;
    equal([await holding("Activity"), await holding("Notification"), await holding("AuditLog"), await holding("MarketingCampaignRecipient")], [0, 0, 0, 0], "no value is written into an Activity entry, a notification, an audit line or a recipient");

    // ---- Two leads merged ------------------------------------------------------------------------------------------
    const matchId = randomUUID();
    await q(`insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", status) values ($1, $2, 'LEAD', $3, 'EMAIL', 'PENDING')`, [matchId, tenantId, [priya.id, gita.id]]);
    await as(admin, () => mergeRecordsForTenant(admin, { matchId, survivorId: priya.id }));
    const merged = await places(nikhil, priya.id, toGita.conversationId, toGita.id);
    equal([leaks(merged, FEE), bubble(merged, toGita.id).body.includes(MASKED_VALUE), viewed(merged, toGita.id).hiddenPart, holds(await as(admin, () => getChat(admin, toGita.conversationId)), FEE)], [[], true, true, true], "after a merge the chat is the kept lead's, with the same part hidden from the same people");

    // ---- Messages from before this was kept ------------------------------------------------------------------------
    await q(`update "WhatsAppMessage" set "templateSnapshot" = "templateSnapshot" - 'sources' - 'values' - 'frame' where id = $1`, [fee.messageId]);
    const old = (await as(nikhil, () => getChat(nikhil, priyaChat))).messages.find((item) => item.id === fee.messageId)!;
    equal([old.body, old.hiddenPart], [feeText(FEE, realPhone), undefined], "a message from before this is shown as it always was");
    await q(`update "WhatsAppMessage" set "templateSnapshot" = "templateSnapshot" - 'frame' where id = $1`, [automatic[0].id]);
    const half = (await as(nikhil, () => getChat(nikhil, priyaChat))).messages.find((item) => item.id === automatic[0].id)!;
    equal([half.body, half.hiddenPart, (await as(admin, () => getChat(admin, priyaChat))).messages.find((item) => item.id === automatic[0].id)!.body], [MASKED_VALUE, true, `Hi Priya, your fee of ${FEE} is due. Your number is on your card.`], "one that names its sources but not where they sit is hidden whole, and only from someone with a hidden field in it");

    // ---- The other workspace -----------------------------------------------------------------------------------------
    await refused(() => as(otherAdmin, () => getChat(otherAdmin, priyaChat)), "CHAT_NOT_FOUND", "another workspace can't open the chat");
    await refused(() => as(otherAdmin, () => getMessageLogEntry(otherAdmin, plan.messageId)), "NOT_FOUND", "nor a message from the log");
    equal([(await log(otherAdmin)).total, (await as(otherAdmin, () => listInbox(otherAdmin, { view: "ALL" }))).chats.length], [0, 0], "and its lists are empty");

    // ---- A lead's export file ------------------------------------------------------------------------------------------
    const exported = await as(admin, () => runPrivacyExportForLead(admin, priya.id));
    ok((await as(admin, () => getPrivacyRequestDownload(admin, exported.requestId))).buffer.toString("utf8").includes(PLAN), "an admin who may see every field downloads a lead's whole file");
    await refused(() => as(strictAdmin, () => getPrivacyRequestDownload(strictAdmin, exported.requestId)), "PRIVACY_FILE_HAS_HIDDEN_FIELDS", "one with hidden lead fields doesn't get it");
    const planOnly = { ...admin, permissionTemplates: [{ permissions: { fieldPermissions: { [`opportunity:${typeId}`]: { plan: "hidden" } } } }] };
    await refused(() => as(planOnly, () => getPrivacyRequestDownload(planOnly, exported.requestId)), "PRIVACY_FILE_HAS_HIDDEN_FIELDS", "nor one with a hidden opportunity field");

    // ---- Erasing a lead: only the files chosen for that lead's own messages ----------------------------------------------
    const kiranChat = await chatOn(nikhil, kiran.id), meenaChat = await chatOn(nikhil, meena.id);
    const picture = (name: string) => ({ "header.media": new File([new Uint8Array(JPG)], name) });
    const keyOf = async (id: string) => { const key = (await q(`select "templateSnapshot" -> 'files' -> 'header.media' ->> 'storageKey' as k from "WhatsAppMessage" where id = $1`, [id]))[0].k as string; storedKeys.push(key); return key; };
    const there = async (key: string) => [await readPrivateFile(key).then(() => true, () => false), (await q(`select count(*)::int as c from "FileObject" where "tenantId" = $1 and "storageKey" = $2`, [tenantId, key]))[0].c];
    const own = await keyOf((await send(nikhil, kiranChat, all.picture_note.id, {}, picture("own.jpg"))).messageId);
    const alsoElsewhere = await keyOf((await send(nikhil, kiranChat, all.picture_note.id, {}, picture("also-elsewhere.jpg"))).messageId);
    const alsoTemplate = await keyOf((await send(nikhil, kiranChat, all.picture_note.id, {}, picture("also-template.jpg"))).messageId);
    const withDefault = (await send(nikhil, kiranChat, all.picture_note.id)).messageId;
    equal(await keyOf(withDefault), defaultPicture, "a message without a chosen file goes with the template's own");
    const ofMeena = (await send(nikhil, meenaChat, all.picture_note.id, {}, picture("meena.jpg"))).messageId, meenaFile = await keyOf(ofMeena);
    // What must never happen by itself, made by hand: the template's own file marked as chosen, a file two leads' messages hold, a file a template holds.
    await q(`update "WhatsAppMessage" set "templateSnapshot" = jsonb_set(jsonb_set("templateSnapshot", '{files,header.media,shared}', 'false'), '{sources,header.media}', '"upload"') where id = $1`, [withDefault]);
    await q(`update "WhatsAppMessage" set "templateSnapshot" = jsonb_set("templateSnapshot", '{files,extra}', jsonb_build_object('storageKey', $2::text, 'shared', false)) where id = $1`, [ofMeena, alsoElsewhere]);
    await q(`update "WhatsAppTemplate" set variables = jsonb_set(variables, '{header.media,previous}', to_jsonb($2::text)) where id = $1`, [all.picture_note.id, alsoTemplate]);
    equal([await there(own), await there(alsoElsewhere), await there(alsoTemplate), await there(defaultPicture), await there(meenaFile)], Array(5).fill([true, 1]), "before: every file is stored and counted");
    const erased = await as(admin, () => runPrivacyDeleteForLead(admin, kiran.id));
    equal([erased.status, (await q(`select count(*)::int as c from "WhatsAppMessage" where "conversationId" = $1`, [kiranChat]))[0].c], ["COMPLETED", 0], "erasing a lead removes its messages, and what their blanks held with them");
    equal(await there(own), [false, 0], "and the file someone chose for one of them");
    equal([await there(defaultPicture), await there(alsoTemplate)], [[true, 1], [true, 1]], "never a template's own file, even when a message wrongly calls it chosen");
    equal([await there(alsoElsewhere), await there(meenaFile)], [[true, 1], [true, 1]], "nor a file another lead's message holds");
    equal((await send(nikhil, meenaChat, all.picture_note.id)).messageId.length > 0, true, "the template still sends with its own file");

    console.log(`WhatsApp hidden merge smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    for (const key of new Set(storedKeys)) await deletePrivateFile(key).catch(() => undefined);
    await removeWorkspaces(q, [tenantId, otherTenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
