/**
 * Local-only real-database check of bulk WhatsApp campaigns through the workspace's own WhatsApp account
 * (owner decision W11, docs/crm/WHATSAPP_DESIGN.md): the check before launch, what is sent to Meta, the
 * pace, chat messages going first, pause, resume and stop, Meta's sending limit, results from status
 * updates and replies, record access and hidden numbers, and a second workspace left untouched.
 * Also the owner's answers of 25 Dec 2026: "Send a test to one of my leads" before launch (a real message in
 * that lead's chat, marked as a test, refused with the reason, never a recipient, never in the results, and
 * the lead still gets the campaign), and one frequency limit per lead across both WhatsApp routes (the older
 * provider route leaves out a lead who is at the limit through messages of the WhatsApp account).
 * Meta is a stand-in: no real provider is called.
 *
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 *   tsx scripts/whatsapp-campaign-smoke.ts
 */
import { readFileSync } from "node:fs";
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import {
  getMarketingCampaignForTenant, launchMarketingCampaignForTenant, listMarketingCampaignsForTenant, previewMarketingCampaignAudienceForTenant, processDueCampaignLaunches,
  sendMarketingCampaignTestForTenant, updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant,
} from "../src/lib/server/marketing-communications";
import { listCampaignDirectory, parseDirectoryQuery } from "../src/lib/server/campaign-directory";
import { listWhatsAppCampaignRecipients, whatsAppCampaignOptions } from "../src/lib/server/marketing-whatsapp";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { createMetaConnection, getWhatsAppSettings } from "../src/lib/server/whatsapp/connections";
import { getChat } from "../src/lib/server/whatsapp/conversations";
import { processWebhookEvents, receiveWebhook } from "../src/lib/server/whatsapp/inbound";
import { sendChatMessage, sendDueMessages } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { listTemplatesForAdmin, syncTemplates, updateTemplate } from "../src/lib/server/whatsapp/templates";
import { LEFT_OUT, META_BILLING_NOTE } from "../src/lib/whatsapp/campaigns";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const TOKEN = "stand-in access token for the campaign smoke".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the campaign smoke".replace(/ /g, "-");

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name);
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
  const WABA = `44${n}`, PHONE_ID = `55${n}`, SECOND_ID = `66${n}`;

  // ---- Meta's stand-in ------------------------------------------------------------------------------
  type Sent = { to?: string; type: string; text?: any; template?: any; biz_opaque_callback_data: string };
  const sent: Sent[] = [];
  /** OK: taken. LIMIT: Meta's sending limit for the account is used up. RATE: asked to wait. BROKEN: refused with a code the CRM doesn't know. */
  let answer: "OK" | "LIMIT" | "RATE" | "BROKEN" | "DOWN" = "OK";
  let counter = 0;
  const templates = [
    { id: "1", name: "welcome", language: "en", category: "MARKETING", status: "APPROVED", components: [{ type: "BODY", text: "Hello {{1}}, this is {{2}}." }, { type: "FOOTER", text: "Smoke School" }] },
    { id: "2", name: "offer", language: "en", category: "MARKETING", status: "APPROVED", components: [{ type: "BODY", text: "New batch starts soon." }] },
    { id: "3", name: "callback", language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "Hi {{1}}, we will call you on {{2}} today." }] },
    { id: "4", name: "waiting", language: "en", category: "UTILITY", status: "PENDING", components: [{ type: "BODY", text: "Not yet" }] },
  ];
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const target = new URL(url);
    assert.equal(`${target.protocol}//${target.host}`, "https://graph.facebook.com");
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    const path = target.pathname.replace("/v26.0/", "");
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 38040", verified_name: "Smoke School", quality_rating: "GREEN" }, { id: SECOND_ID, display_phone_number: "+91 80311 38041", verified_name: "Smoke School 2" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates")) return reply(200, { data: templates });
    if (path.endsWith("/messages")) {
      const body = JSON.parse(init.body as string);
      sent.push(body);
      if (answer === "LIMIT") return reply(400, { error: { code: 131048, message: "Spam rate limit hit" } });
      if (answer === "RATE") return reply(429, { error: { code: 130429 } });
      if (answer === "BROKEN") return reply(400, { error: { code: 999001, message: "Something new" } });
      if (answer === "DOWN") return reply(503, { error: { code: 131016, message: "Service unavailable" } });
      return reply(200, { messages: [{ id: `wamid.c.${n}.${++counter}` }], contacts: [{ input: body.to }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  });

  try {
    // ---- Workspaces, people, leads ------------------------------------------------------------------
    const objects: Record<string, string> = {};
    for (const [id, name] of [[tenantId, "WhatsApp campaign smoke"], [otherTenantId, "WhatsApp campaign smoke other"]]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      for (const object of ["lead", "opportunity", "activity"]) {
        const objectId = randomUUID();
        if (id === tenantId) objects[object] = objectId;
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectId, id, object]);
      }
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), id]);
    }
    let order = 0;
    const person = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const roleId = randomUUID(), id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `${name} role`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now() - make_interval(mins => $6), now())`,
        [id, tenant, `wac.${id.slice(0, 8)}@smoke.invalid`, name, roleId, 100 - ++order]);
      // As a request or the worker would load them.
      return (await getCurrentUserById(id)) as any;
    };
    const admin = await person(tenantId, "Asha Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const masked = await person(tenantId, "Mina Masked", { recordAccess: "ALL", modules: { admin: "full" }, fieldPermissions: { leads: { phone: "hidden" } } });
    const scoped = await person(tenantId, "Sanjay Scoped", { recordAccess: "OWN", modules: { admin: "full" } });
    const leaver = await person(tenantId, "Leela Leaver", { recordAccess: "ALL", modules: { admin: "full" } });
    const nikhil = await person(tenantId, "Nikhil Owner", { recordAccess: "OWN", modules: { leads: "write" } });
    const otherAdmin = await person(otherTenantId, "Omar Other", { recordAccess: "ALL", modules: { admin: "full" } });
    ok(admin.isTenantAdmin && masked.isTenantAdmin && scoped.isTenantAdmin && !nikhil.isTenantAdmin, "the people of the check");
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, run);

    let national = 6000000000 + ((process.pid % 8999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string | null, extra: { phone?: string | null; dnw?: boolean; review?: string } = {}) => {
      const id = randomUUID();
      const phone = extra.phone === undefined ? `+91${++national}` : extra.phone;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "phoneReviewReason", "ownerId", "doNotWhatsapp", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
        // A number waiting for review is kept as it was typed, without its parts.
        [id, tenantId, objects.lead, name, phone, phone && !extra.review ? "91" : null, phone && !extra.review ? phone.slice(3) : null, extra.review ?? null, ownerId, extra.dnw === true]);
      return { id, phone: phone as string, name };
    };
    const list = async (name: string, leads: Array<{ id: string }>) => {
      const id = randomUUID();
      await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, $3, 'STATIC', true, $4, now())`, [id, tenantId, name, admin.id]);
      await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") select gen_random_uuid(), $1, $2::uuid, id, $3, now() from unnest($4::text[]) as id`, [tenantId, id, admin.id, leads.map((item) => item.id)]);
      return id;
    };
    // Leads of every kind: nine who get it (one of two who share a number), and seven left out, one or two for each reason.
    type SmokeLead = { id: string; phone: string; name: string };
    const fine: SmokeLead[] = [];
    for (const name of ["Asha One", "Bala Two", "Chitra Three", "Dev Four", "Esha Five", "Farid Six", "Gauri Seven"]) fine.push(await lead(name, nikhil.id));
    const ownLead = await lead("Sana Scoped", scoped.id);
    const noPhone = await lead("Nita Nophone", nikhil.id, { phone: null });
    const badPhone = await lead("Bharat Badphone", nikhil.id, { phone: "98x-typed-wrong", review: "INVALID" });
    const dnw = await lead("Dina Donot", nikhil.id, { dnw: true });
    const stopped = await lead("Sita Stopped", nikhil.id);
    const frequent = await lead("Farah Frequent", nikhil.id);
    const noOwner = await lead("Omkar Ownerless", null);
    const twinA = await lead("Tara Twin", nikhil.id);
    const twinB = await lead("Tarun Twin", nikhil.id, { phone: twinA.phone });
    const everyone: SmokeLead[] = [...fine, ownLead, noPhone, badPhone, dnw, stopped, frequent, noOwner, twinA, twinB];
    const mainList = await list("Everyone", everyone);

    // ---- Before an account is connected ------------------------------------------------------------------
    equal((await as(admin, () => whatsAppCampaignOptions(admin))).available, false, "no connected account: the WhatsApp account route isn't offered");
    const details = { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET };
    const connection = await as(admin, () => createMetaConnection(admin, details));
    const [first] = (await as(admin, () => getWhatsAppSettings(admin))).connections[0].numbers as any[];
    await as(admin, () => syncTemplates(admin, connection.id));
    const all = await as(admin, () => listTemplatesForAdmin(admin));
    const welcome = all.find((row) => row.name === "welcome")!, offer = all.find((row) => row.name === "offer")!, callback = all.find((row) => row.name === "callback")!, waiting = all.find((row) => row.name === "waiting")!;
    let options = await as(admin, () => whatsAppCampaignOptions(admin));
    equal([options.available, options.numbers.length, options.templates.map((row: any) => row.name), options.templates.find((row: any) => row.name === "welcome")!.fields.map((field: any) => field.from)],
      [true, 2, ["callback", "offer", "welcome"], [null, null]], "connected: both numbers and the approved templates, blanks not matched yet");
    await as(admin, () => updateTemplate(admin, welcome.id, { variables: { "body.1": { source: "lead.firstName" }, "body.2": { source: "owner.name" } } }));
    await as(admin, () => updateTemplate(admin, callback.id, { variables: { "body.1": { source: "lead.firstName" }, "body.2": { source: "lead.phone" } } }));
    options = await as(admin, () => whatsAppCampaignOptions(admin));
    equal(options.templates.find((row: any) => row.name === "welcome")!.fields.map((field: any) => field.from), ["Lead's first name", "Owner's name"], "each blank says which lead field fills it");
    equal((await as(otherAdmin, () => whatsAppCampaignOptions(otherAdmin))).available, false, "another workspace has no account, so nothing is offered there");

    // ---- Receiving, so a chat is open and one customer has said STOP -----------------------------------------
    const sign = (raw: Buffer) => `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;
    const deliver = async (value: Record<string, unknown>) => {
      const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PHONE_ID }, ...value } }] }] }));
      const received = await receiveWebhook(connection.id, raw, sign(raw));
      assert.equal(received.result, "STORED");
      if (received.result !== "STORED") return;
      await processWebhookEvents({ eventId: received.eventId });
      let state = "PENDING";
      for (let i = 0; i < 100 && state === "PENDING"; i++) {
        state = (await q(`select state from "WhatsAppWebhookEvent" where id = $1`, [received.eventId]))[0].state;
        if (state === "PENDING") await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(state, "PROCESSED", "event processed");
    };
    let messageNumber = 0;
    const inbound = (phone: string, text: string) => {
      const waId = phone.replace("+", "");
      return { contacts: [{ profile: { name: "Customer" }, wa_id: waId }], messages: [{ id: `wamid.cin.${n}.${++messageNumber}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text }, from: waId }] };
    };
    const statusOf = async (messageId: string, state: string, more: Record<string, unknown> = {}) => {
      const row = (await q(`select "providerMessageId" as p from "WhatsAppMessage" where id = $1`, [messageId]))[0];
      await deliver({ statuses: [{ id: row.p, status: state, timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: messageId, ...more }] });
    };
    await deliver(inbound(stopped.phone, "STOP"));
    await deliver(inbound(fine[0].phone, "Hi, is admission open?"));
    const chatOf = async (leadId: string) => (await q(`select id from "WhatsAppConversation" where "leadId" = $1`, [leadId]))[0]?.id as string;

    // ---- Saving a campaign through the account ------------------------------------------------------------------------
    const route = (templateId: string, numberId: string = first.id) => ({ whatsapp: { numberId, templateId } });
    const quiet = { enabled: false };
    const draft = (name: string, templateId: string, listId: string, more: Record<string, unknown> = {}) => ({ name, channel: "WHATSAPP" as const, audienceType: "LEAD_LIST" as const, audienceConfig: { leadListId: listId }, fallbackConfig: route(templateId), quietHours: quiet, ...more });
    const save = (user: any, input: Record<string, unknown>) => as(user, () => upsertMarketingCampaignForTenant(user, input as any)) as Promise<any>;
    const approve = (user: any, id: string) => as(user, () => updateMarketingCampaignStatusForTenant(user, id, "APPROVED"));
    const setStatus = (user: any, id: string, status: any) => as(user, () => updateMarketingCampaignStatusForTenant(user, id, status)) as Promise<any>;
    const launch = (user: any, id: string) => as(user, () => launchMarketingCampaignForTenant(user, id)) as Promise<any>;
    const campaignRow = async (id: string) => (await q(`select status, "launchState" as state, "fallbackConfig", body, "templateId", "throttlePerMinute" as pace from "MarketingCampaign" where id = $1`, [id]))[0];
    const messagesOf = (id: string) => q(`select m.id, m.status, m."errorCode", m."nextAttemptAt", m.source, m."sentBy", m."idempotencyKey", m."templateSnapshot" as snapshot, m.attempts, m."providerMessageId", c."leadId", c."contactPhone" as phone
      from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where m."tenantId" = $1 and m."templateSnapshot" -> 'campaign' ->> 'id' = $2 order by m."nextAttemptAt" nulls last, m.id`, [tenantId, id]);
    const recipientsOf = (id: string) => q(`select "entityId" as "leadId", status, metadata ->> 'reason' as reason, metadata ->> 'whatsappMessageId' as "messageId" from "MarketingCampaignRecipient" where "campaignId" = $1`, [id]);
    const makeDue = (id: string) => q(`update "WhatsAppMessage" set "nextAttemptAt" = now() - interval '1 minute' where "tenantId" = $1 and status = 'QUEUED' and "nextAttemptAt" is not null and "templateSnapshot" -> 'campaign' ->> 'id' = $2`, [tenantId, id]);
    /** The worker's minute: the launch job, with every lease free as it would be a minute later. */
    const tick = async () => {
      await q(`update "MarketingCampaign" set "launchState" = "launchState" || '{"leaseUntil": null}'::jsonb where "tenantId" = $1 and "launchState" is not null`, [tenantId]);
      await processDueCampaignLaunches(50, 30_000);
    };

    const main = await save(admin, draft("Diwali offer", welcome.id, mainList, { throttlePerMinute: 4, body: "ignored" }));
    equal([main.status, main.fallbackConfig, main.templateId, main.providerConfigId, main.body, main.throttlePerMinute],
      ["DRAFT", route(welcome.id), null, null, "Hello {{1}}, this is {{2}}.\n\nSmoke School", 4], "saved with its number and template; the template's words are the message");
    await refused(() => save(admin, { ...draft("Typed in", welcome.id, mainList), audienceType: "MANUAL", audienceConfig: { recipients: [fine[0].phone] } }), "WHATSAPP_CAMPAIGN_AUDIENCE", "typed-in numbers can't be the audience: a message needs a lead's chat");
    await refused(() => save(admin, { ...draft("Drip", welcome.id, mainList), campaignType: "DRIP", steps: [{ body: "x" }] }), "WHATSAPP_CAMPAIGN_ONE_MESSAGE", "one template, not a series");
    await refused(() => save(admin, draft("Not approved", waiting.id, mainList)), "WHATSAPP_CAMPAIGN_TEMPLATE", "a template Meta hasn't approved can't be chosen");
    await refused(() => save(admin, { ...draft("No number", welcome.id, mainList), fallbackConfig: route(welcome.id, randomUUID()) }), "WHATSAPP_CAMPAIGN_NUMBER", "nor a number that isn't connected");
    await refused(() => save(otherAdmin, { ...draft("Borrowed", welcome.id, mainList) }), "WHATSAPP_CAMPAIGN_NUMBER", "another workspace can't use this one's number or template");
    const sms = await save(admin, { name: "SMS as before", channel: "SMS", audienceType: "LEAD_LIST", audienceConfig: { leadListId: mainList }, body: "Hi {{name}}", fallbackConfig: route(welcome.id) });
    equal([sms.fallbackConfig, sms.body], [{}, "Hi {{name}}"], "an SMS campaign keeps no WhatsApp route and stays as it was");
    await refused(() => as(admin, () => sendMarketingCampaignTestForTenant(admin, main.id, fine[0].phone)), "WHATSAPP_CAMPAIGN_NO_TEST", "no test send to a typed-in number");

    // A first, small campaign: one lead gets a template today, so she is over the limit set afterwards.
    const frequentList = await list("One lead", [frequent]);
    const early = await save(admin, draft("Early bird", offer.id, frequentList, { throttlePerMinute: 600 }));
    await approve(admin, early.id);
    const earlyLaunch = await launch(admin, early.id);
    equal([earlyLaunch.queued, earlyLaunch.totalAudience, earlyLaunch.inProgress, sent.length], [1, 1, true, 0], "launched: one message queued, nothing sent by the launch itself");
    await sendDueMessages();
    equal([sent.length, sent[0].to, sent[0].type, sent[0].template.name, sent[0].template.components], [1, frequent.phone, "template", "offer", []], "the worker sends it: what Meta gets");
    await tick();
    equal((await campaignRow(early.id)).status, "RUNNING", "it isn't Completed the moment its queue is empty: a late refusal from Meta can still come");
    await q(`update "MarketingCampaign" set "launchState" = "launchState" || $2::jsonb where id = $1`, [early.id, JSON.stringify({ lastFedAt: new Date(Date.now() - 10 * 60_000).toISOString() })]);
    await tick();
    const earlyDone = await campaignRow(early.id);
    equal([earlyDone.status, earlyDone.state.done, earlyDone.state.audienceDone], ["COMPLETED", true, true], "and then Completed");
    await q(`insert into "MarketingFatigueSettings" ("tenantId", "dailyCapPerContact", "channelCaps", "exclusionWindows") values ($1, 1, '{}', '[]')`, [tenantId]);

    // ---- The check before launch ---------------------------------------------------------------------------------------
    const preview = (user: any, campaign: any) => as(user, () => previewMarketingCampaignAudienceForTenant(user, campaign)) as Promise<any>;
    const before = (await preview(admin, main)).whatsapp;
    const expected = [["NO_PHONE", 2], ["DO_NOT_WHATSAPP", 1], ["OPTED_OUT", 1], ["SAME_NUMBER", 1], ["FREQUENCY_LIMIT", 1], ["EMPTY_BLANK", 1]];
    equal([before.check.total, before.check.checked, before.check.willGet, before.check.leftOut.map((item: any) => [item.reason, item.count])], [16, 16, 9, expected], "the check counts who gets it and who is left out, by reason");
    equal(before.check.leftOut.map((item: any) => item.label), expected.map(([reason]) => (LEFT_OUT as any)[reason as string]), "in plain words");
    ok(/^Hello [A-Z][a-z]+, this is (Nikhil Owner|Sanjay Scoped)\.$/.test(before.preview.text.body) && before.preview.wouldGet && before.preview.text.footer === "Smoke School", `the preview is filled with a real lead's values: ${before.preview.text.body}`);
    equal([before.problems, before.from.phone, before.template.name, before.pace], [[], "+91 80311 38040", "welcome", 4], "nothing stops it; it says which number and template");
    ok(META_BILLING_NOTE.includes("Meta bills") && !/[0-9]/.test(META_BILLING_NOTE), "the billing note names no price");
    equal((await preview(scoped, main)).whatsapp.check.total, 1, "someone who sees only their own leads would reach only those");
    const hiddenCheck = (await preview(masked, { ...main, fallbackConfig: route(callback.id) })).whatsapp;
    ok(hiddenCheck.preview && !/[0-9]{5}/.test(JSON.stringify(hiddenCheck.preview)), "a person who can't see phone numbers doesn't get one in the preview");
    const plain = await save(admin, draft("Second look", offer.id, mainList));
    await as(admin, () => updateTemplate(admin, welcome.id, { variables: { "body.1": { source: "lead.firstName" } } }));
    ok((await preview(admin, main)).whatsapp.problems.some((problem: string) => /not matched to a lead field/.test(problem)), "a blank nobody matched to a field is a problem before launch");
    await refused(() => launch(admin, main.id), "CAMPAIGN_MUST_BE_APPROVED_BEFORE_LAUNCH", "a draft can't be launched: the approval rule is as before");
    await approve(admin, main.id);
    await refused(() => launch(admin, main.id), "WHATSAPP_CAMPAIGN_BLANKS", "nor a campaign with an unmatched blank: nobody would get it");
    await as(admin, () => updateTemplate(admin, welcome.id, { variables: { "body.1": { source: "lead.firstName" }, "body.2": { source: "owner.name" } } }));
    equal((await campaignRow(main.id)).status, "APPROVED", "a refused launch leaves the campaign approved, not running");

    // ---- A test send to one of my leads, before launch (owner's answer 13) -------------------------------------------------
    // The workspace allows one marketing message a day (set above), and the campaign is approved, not launched.
    const sendTest = (user: any, id: string, leadId: string) => as(user, () => sendMarketingCampaignTestForTenant(user, id, "", leadId)) as Promise<any>;
    const testLead = fine[6], beforeTest = sent.length;
    const tested = await sendTest(admin, main.id, testLead.id);
    const testRow = async (id: string) => (await q(`select m.status, m.source, m."sentBy", m."templateSnapshot" as snapshot, m.body, c."leadId" from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where m.id = $1`, [id]))[0];
    const testMessage = await testRow(tested.messageId);
    equal([testMessage.status, testMessage.source, testMessage.sentBy, testMessage.leadId, testMessage.snapshot.campaignTest, testMessage.snapshot.campaign ?? null, testMessage.body],
      ["ACCEPTED", "USER", admin.id, testLead.id, { id: main.id, name: "Diwali offer" }, null, "Hello Gauri, this is Nikhil Owner.\n\nSmoke School"],
      "the test is a real message in that lead's chat, sent by the person, marked as a test of the campaign, with the lead's own values");
    const testSent = sent.slice(beforeTest);
    equal([testSent.length, testSent[0].to, testSent[0].template.name, testSent[0].template.components[0].parameters.map((parameter: any) => parameter.text), tested.testsToday, tested.testsAllowed],
      [1, testLead.phone, "welcome", ["Gauri", "Nikhil Owner"], 1, 10], "Meta gets the campaign's template once, filled as the campaign fills it (the lead's owner as the sender)");
    const testChat = await as(admin, () => getChat(admin, tested.conversationId));
    const testInChat = testChat.messages.find((message: any) => message.id === tested.messageId) as any;
    equal([testInChat.campaignTest, testInChat.campaign, testInChat.automatic, testInChat.senderName], ["Diwali offer", null, false, "Asha Admin"], "the chat shows it as a test of the campaign, from the person who sent it");
    const testLine = (await as(admin, () => getRecordFeedForUser(admin, "LEAD", testLead.id, { limit: 50 }))).items.find((entry: any) => entry.title === "WhatsApp") as any;
    equal([testLine.addedBy.text, testLine.addedBy.isPerson, testLine.details.find((detail: any) => detail.label === "Test of campaign")?.value], ["Asha Admin (test of campaign: Diwali offer)", true, "Diwali offer"], "and so does the lead's Activity entry");
    const untouched = async () => [(await recipientsOf(main.id)).length, (await messagesOf(main.id)).length, ((await as(admin, () => getMarketingCampaignForTenant(admin, main.id))) as any).whatsapp.recipients, (await campaignRow(main.id)).status];
    equal(await untouched(), [0, 0, 0, "APPROVED"], "it is not a recipient of the campaign and not in its results, and the campaign still waits to be launched");
    ok((await q(`select 1 from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and diff -> 'whatsappTestSend' ->> 'leadId' = $3`, [tenantId, main.id, testLead.id])).length === 1, "the test send is in the campaign's audit log");
    // Refused with the reason, and nothing is sent.
    await refused(() => sendTest(admin, main.id, dnw.id), "WHATSAPP_CAMPAIGN_TEST_DO_NOT_WHATSAPP", "a lead marked Do not WhatsApp is refused, with the reason");
    await refused(() => sendTest(admin, main.id, stopped.id), "WHATSAPP_CAMPAIGN_TEST_OPTED_OUT", "so is a lead who replied STOP");
    await refused(() => sendTest(admin, main.id, noPhone.id), "WHATSAPP_CAMPAIGN_TEST_NO_PHONE", "a lead without a number");
    await refused(() => sendTest(admin, main.id, badPhone.id), "WHATSAPP_CAMPAIGN_TEST_NO_PHONE", "a lead whose number is waiting for review");
    await refused(() => sendTest(admin, main.id, noOwner.id), "WHATSAPP_CAMPAIGN_TEST_EMPTY_BLANK", "and a lead for whom a blank is empty: nobody gets a message with a hole");
    await refused(() => sendTest(scoped, main.id, fine[0].id), "WHATSAPP_CAMPAIGN_TEST_LEAD", "record access applies: not a lead the person may not open");
    await refused(() => sendTest(admin, main.id, randomUUID()), "WHATSAPP_CAMPAIGN_TEST_LEAD", "nor a lead that doesn't exist");
    await refused(() => sendTest(otherAdmin, main.id, fine[0].id), "MARKETING_CAMPAIGN_NOT_FOUND", "another workspace can't test this campaign");
    await refused(() => sendTest(admin, sms.id, fine[0].id), "TEST_RECIPIENT_REQUIRED", "a campaign of the older route still takes a typed-in recipient, not a lead");
    equal([sent.length - beforeTest, await untouched()], [1, [0, 0, 0, "APPROVED"]], "none of the refusals sent anything or touched the campaign");
    // A person who sees only their own leads: one of their own goes through.
    equal((await testRow((await sendTest(scoped, main.id, ownLead.id)).messageId)).sentBy, scoped.id, "someone who sees only their own leads can test with one of them");
    // The limit: ten test sends of one campaign in 24 hours.
    for (let count = 3; count <= 10; count++) assert.equal((await sendTest(admin, main.id, testLead.id)).testsToday, count, "each test counts");
    checks++;
    await refused(() => sendTest(admin, main.id, testLead.id), "WHATSAPP_CAMPAIGN_TEST_LIMIT", "the eleventh test send in a day is refused");
    await q(`update "WhatsAppMessage" set "occurredAt" = "occurredAt" - interval '25 hours' where "tenantId" = $1 and "templateSnapshot" -> 'campaignTest' ->> 'id' = $2`, [tenantId, main.id]);
    equal((await sendTest(admin, main.id, testLead.id)).testsToday, 1, "and allowed again a day later");
    equal([sent.length - beforeTest, await untouched()], [11, [0, 0, 0, "APPROVED"]], "eleven tests in all went to Meta; the campaign has no recipient yet");
    // A test is a check of the campaign, not a reply (owner, 26 Dec 2026): a customer who is waiting still waits.
    await deliver(inbound(testLead.phone, "Is there a scholarship?"));
    const waitingOf = async () => (await q(`select "waitingSince"::text as since from "WhatsAppConversation" where id = $1`, [tested.conversationId]))[0].since as string | null;
    const waitsSince = await waitingOf();
    ok(waitsSince !== null, "the customer wrote, so the chat waits for a reply");
    await sendTest(admin, main.id, testLead.id);
    equal(await waitingOf(), waitsSince, "a test send leaves the chat waiting, from the same moment");
    // The migration fills the column for the chats that exist by the same rule: emptied, it comes back the same.
    const backfill = readFileSync("migrations/0212_whatsapp_settings_waiting_and_reports.sql", "utf8").match(/^update public\."WhatsAppConversation"[\s\S]*?;/m)![0];
    await q(`update "WhatsAppConversation" set "waitingSince" = null where id = $1`, [tested.conversationId]);
    await q(backfill.replace(`where x."lastInboundAt" is not null`, `where x."tenantId" = '${tenantId}' and x."lastInboundAt" is not null`));
    equal(await waitingOf(), waitsSince, "and the migration works out the same moment");
    // Long ago, so that it isn't taken for a reply to the campaign below.
    await q(`update "WhatsAppMessage" set "occurredAt" = "occurredAt" - interval '3 days' where "conversationId" = $1 and direction = 'IN'`, [tested.conversationId]);
    // The same press again (the browser gave up waiting): the first message, not a second one.
    await q(`update "WhatsAppMessage" set "occurredAt" = "occurredAt" - interval '25 hours' where "tenantId" = $1 and "templateSnapshot" -> 'campaignTest' ->> 'id' = $2`, [tenantId, main.id]);
    const press = randomUUID(), beforePress = sent.length;
    const pressed = await as(admin, () => sendMarketingCampaignTestForTenant(admin, main.id, "", testLead.id, press)) as any;
    const pressedAgain = await as(admin, () => sendMarketingCampaignTestForTenant(admin, main.id, "", testLead.id, press)) as any;
    equal([pressedAgain.messageId === pressed.messageId, pressed.testsToday, pressedAgain.testsToday, sent.length - beforePress], [true, 1, 1, 1], "pressing Send test again after a time-out sends nothing more and isn't counted twice");
    // A status from Meta takes a sealed login code out, also when the process that sent it died first.
    await q(`update "WhatsAppMessage" set "templateSnapshot" = "templateSnapshot" || '{"sealed":"x"}'::jsonb where id = $1`, [pressed.messageId]);
    await statusOf(pressed.messageId, "sent");
    ok(!("sealed" in (await testRow(pressed.messageId)).snapshot), "once Meta reports on a message, nothing sealed is left in it");
    // What follows reads `sent` for the campaign itself: the tests are taken out of the stand-in's list.
    sent.splice(beforeTest);

    // ---- Launch: a minute's worth at a time ---------------------------------------------------------------------------------
    const sentBefore = sent.length;
    const launched = await launch(admin, main.id);
    await refused(() => sendTest(admin, main.id, testLead.id), "WHATSAPP_CAMPAIGN_TEST_LAUNCHED", "once the campaign is launched there is no test send any more");
    let messages = await messagesOf(main.id);
    equal([launched.queued, launched.totalAudience, launched.inProgress, messages.length, sent.length - sentBefore], [4, 16, true, 4, 0], "the launch queues four messages (the campaign's pace is four a minute) and sends none itself");
    ok(messages.every((message) => message.status === "QUEUED" && message.source === "AUTOMATION" && message.sentBy === null && message.snapshot.campaign.id === main.id && message.snapshot.campaign.name === "Diwali offer" && message.idempotencyKey === `campaign:${main.id}:${message.leadId}`),
      "each is a normal chat message, marked with its campaign");
    const spread = messages.map((message) => Math.round((new Date(message.nextAttemptAt).getTime() - new Date(messages[0].nextAttemptAt).getTime()) / 1000));
    // 0, 15, 30 and 45 seconds on; each a little more on a slow machine, as every lead is its own transaction.
    ok(spread[1] >= 14 && spread[1] <= 25 && spread[2] > spread[1] && spread[3] >= 44 && spread[3] <= 75, `their send times are spread over the minute: ${spread}`);
    await tick();
    equal((await messagesOf(main.id)).length, 4, "while those four wait, the next round adds none: never more than a minute's worth in the queue");
    equal((await as(admin, () => getMarketingCampaignForTenant(admin, main.id)) as any).whatsapp.queued, 4, "the campaign's page says four are waiting");

    // A counsellor's message goes before the campaign's, though the campaign's were due first.
    const chatId = await chatOf(fine[0].id);
    answer = "RATE";
    const typed = await as(nikhil, () => sendChatMessage(nikhil, chatId, { kind: "TEXT", body: "Yes, admissions are open.", idempotencyKey: randomUUID() }));
    answer = "OK";
    await makeDue(main.id);
    await q(`update "WhatsAppMessage" set "nextAttemptAt" = now() - interval '1 second' where id = $1 and status = 'QUEUED'`, [typed.messageId]);
    const beforeJump = sent.length;
    // Other checks may share this database: only this workspace's messages are looked at.
    const mine = () => sent.slice(beforeJump).filter((item) => everyone.some((one) => one.phone === item.to));
    for (let i = 0; i < 20 && !mine().length; i++) await sendDueMessages({ limit: 1 });
    equal([mine()[0]?.type, mine()[0]?.text?.body], ["text", "Yes, admissions are open."], "with room for one message, the counsellor's goes first");
    await sendDueMessages();
    messages = await messagesOf(main.id);
    const firstFour = messages.map((message) => message.leadId);
    equal(messages.map((message) => message.status), ["ACCEPTED", "ACCEPTED", "ACCEPTED", "ACCEPTED"], "then the campaign's four");
    const got = sent.filter((item) => item.type === "template" && item.template.name === "welcome");
    const firstGot = got.find((item) => item.to === fine[0].phone) ?? got[0];
    // By the message's own id, which Meta gets with it: two of the leads share a number.
    const firstLead = everyone.find((one) => one.id === messages.find((message) => message.id === firstGot.biz_opaque_callback_data)!.leadId)!;
    equal([firstGot.template.language.code, firstGot.template.components[0].parameters.map((parameter: any) => parameter.text)[0], firstGot.biz_opaque_callback_data.length > 10], ["en", firstLead.name.split(" ")[0], true], "Meta gets the template with the lead's own values");

    // ---- Pause and resume ----------------------------------------------------------------------------------------------
    await tick();
    equal((await messagesOf(main.id)).filter((message) => message.status === "QUEUED").length, 4, "the next minute queues four more");
    await setStatus(admin, main.id, "PAUSED");
    messages = await messagesOf(main.id);
    ok(messages.filter((message) => message.status === "QUEUED").every((message) => message.nextAttemptAt === null), "paused: what hasn't gone is held");
    const pausedAt = sent.length;
    await sendDueMessages();
    await tick();
    equal([sent.slice(pausedAt).filter((item) => item.type === "template").length, (await messagesOf(main.id)).length], [0, 8], "nothing is sent and nothing is queued while it is paused");
    await setStatus(admin, main.id, "RUNNING");
    ok((await messagesOf(main.id)).filter((message) => message.status === "QUEUED").every((message) => message.nextAttemptAt === null), "Resume lets nothing go in the request itself: the next round does, after its checks");
    await tick();
    equal([(await messagesOf(main.id)).filter((message) => message.status === "QUEUED").every((message) => message.nextAttemptAt !== null), (await messagesOf(main.id)).length, (await campaignRow(main.id)).state.retryRefused], [true, 8, false],
      "resumed: the next round gives the held ones a send time again, and queues nothing on top");

    // ---- Meta's sending limit ----------------------------------------------------------------------------------------------
    await makeDue(main.id);
    const beforeLate = sent.length;
    for (let i = 0; i < 20 && !sent.slice(beforeLate).some((item) => everyone.some((one) => one.phone === item.to)); i++) await sendDueMessages({ limit: 1 });
    const late = (await messagesOf(main.id)).find((message) => message.status === "ACCEPTED" && !firstFour.includes(message.leadId))!;
    await statusOf(late.id, "failed", { errors: [{ code: 131048, title: "Spam rate limit hit" }] });
    answer = "LIMIT";
    await sendDueMessages();
    messages = await messagesOf(main.id);
    equal([messages.filter((message) => message.status === "QUEUED" && message.errorCode === "SENDING_LIMIT").length, messages.filter((message) => message.status === "FAILED" && message.errorCode === "SENDING_LIMIT").length], [3, 1],
      "Meta's limit: three refused and still queued, one turned down after it was taken");
    await tick();
    let row = await campaignRow(main.id);
    messages = await messagesOf(main.id);
    equal([row.status, row.state.hold.reason, messages.filter((message) => message.status === "QUEUED").every((message) => message.nextAttemptAt === null), messages.length], ["PAUSED", "SENDING_LIMIT", true, 8],
      "the campaign stops by itself and says why; nothing more is queued and nothing is failed");
    const bells = async () => (await q(`select "userId" from "Notification" where "tenantId" = $1 and data ->> 'event' = 'WHATSAPP_CAMPAIGN_HELD' and data ->> 'campaignId' = $2`, [tenantId, main.id])).length;
    equal(await bells(), 4, "each admin is told once");
    await tick();
    equal(await bells(), 4, "and not again every minute");
    const held = (await as(admin, () => getMarketingCampaignForTenant(admin, main.id))) as any;
    equal([held.whatsapp.queued, held.whatsapp.notDelivered, held.whatsapp.sent, /limit/.test(held.whatsapp.notDeliveredReasons[0].reason)], [3, 1, 4, true], "its page shows three waiting and one not delivered because of the limit");
    // The next day.
    answer = "OK";
    await setStatus(admin, main.id, "RUNNING");
    await tick();
    row = await campaignRow(main.id);
    messages = await messagesOf(main.id);
    equal([row.status, row.state.hold ?? null, messages.filter((message) => message.status === "QUEUED" && message.nextAttemptAt !== null && message.errorCode === null && message.attempts === 0).length], ["RUNNING", null, 4],
      "Resume: the three held ones and the one Meta turned down are queued again");
    // Meta's word about the earlier try arrives late, under our own id for the message.
    await deliver({ statuses: [{ id: late.providerMessageId, status: "sent", timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: late.id }] });
    equal((await messagesOf(main.id)).find((message) => message.id === late.id).status, "QUEUED", "a late status for the earlier try doesn't mark the waiting message as sent");
    await makeDue(main.id);
    await sendDueMessages();
    equal((await messagesOf(main.id)).map((message) => message.status), Array(8).fill("ACCEPTED"), "and all eight are with WhatsApp");

    // ---- The rest, and Completed ---------------------------------------------------------------------------------------------
    await tick();
    row = await campaignRow(main.id);
    equal([(await messagesOf(main.id)).length, row.state.audienceDone, row.status], [9, true, "RUNNING"], "the last lead is queued; the campaign runs until its queue is empty");
    await makeDue(main.id);
    await sendDueMessages();
    await q(`update "MarketingCampaign" set "launchState" = "launchState" || $2::jsonb where id = $1`, [main.id, JSON.stringify({ lastFedAt: new Date(Date.now() - 10 * 60_000).toISOString() })]);
    await tick();
    equal((await campaignRow(main.id)).status, "COMPLETED", "then it is Completed");
    const recipients = await recipientsOf(main.id);
    const reasons: Record<string, number> = {};
    for (const recipient of recipients) if (recipient.status === "SUPPRESSED") reasons[recipient.reason] = (reasons[recipient.reason] ?? 0) + 1;
    equal([recipients.length, recipients.filter((recipient) => recipient.status === "QUEUED" && recipient.messageId).length, expected.map(([reason]) => [reason, reasons[reason as string] ?? 0])], [16, 9, expected],
      "what was sent matches the check before launch: nine messages, seven left out for the same reasons");
    const reached = new Set(sent.filter((item) => item.type === "template" && item.template.name === "welcome").map((item) => item.to));
    const leftOutPhones = [dnw.phone, stopped.phone, frequent.phone, noOwner.phone, badPhone.phone];
    ok(reached.size === 9 && leftOutPhones.every((phone) => !reached.has(phone)) && [...fine, ownLead].every((one) => reached.has(one.phone)) && reached.has(twinA.phone), "Meta was asked for the nine and never for anyone left out; the shared number once");
    equal((await q(`select count(*)::int as c from "WhatsAppMessage" m where m."tenantId" = $1 and m."templateSnapshot" -> 'campaign' ->> 'id' = $2 and m.status = 'FAILED'`, [tenantId, main.id]))[0].c, 0, "not one message failed for the limit");
    // The lead who got the tests: the campaign's own message came too, though the workspace allows one marketing
    // message a day. A test is a person's message: it isn't counted, and it doesn't stand in for the campaign's.
    const [ofTestLead] = await q(`select count(*) filter (where m."templateSnapshot" -> 'campaignTest' ->> 'id' = $3)::int as tests, count(*) filter (where m."templateSnapshot" -> 'campaign' ->> 'id' = $3)::int as campaign,
        count(*) filter (where m."templateSnapshot" -> 'campaign' ->> 'id' = $3 and m.status = 'ACCEPTED' and m.source = 'AUTOMATION')::int as went
      from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where m."tenantId" = $1 and c."leadId" = $2`, [tenantId, testLead.id, main.id]);
    equal([ofTestLead, recipients.find((recipient) => recipient.leadId === testLead.id)?.status, recipients.find((recipient) => recipient.leadId === ownLead.id)?.status], [{ tests: 12, campaign: 1, went: 1 }, "QUEUED", "QUEUED"],
      "the leads who got a test still got the real campaign, as recipients of their own");

    // ---- Results, as Meta reports and people reply ---------------------------------------------------------------------------------
    messages = await messagesOf(main.id);
    const byLead = (leadId: string) => messages.find((message) => message.leadId === leadId)!;
    await statusOf(byLead(fine[0].id).id, "read");
    await statusOf(byLead(fine[1].id).id, "read");
    for (const one of [fine[2], fine[3], fine[4]]) await statusOf(byLead(one.id).id, "delivered");
    await statusOf(byLead(fine[5].id).id, "failed", { errors: [{ code: 131026 }] });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await deliver(inbound(fine[0].phone, "Thank you!"));
    await deliver(inbound(fine[1].phone, "STOP"));
    const done = (await as(admin, () => getMarketingCampaignForTenant(admin, main.id))) as any;
    equal([done.whatsapp.recipients, done.whatsapp.queued, done.whatsapp.sent, done.whatsapp.delivered, done.whatsapp.read, done.whatsapp.replied, done.whatsapp.notDelivered, done.whatsapp.leftOut], [16, 0, 8, 5, 2, 2, 1, 7],
      "results come from the messages: sent, delivered, read, replied, not delivered, left out");
    equal([done.whatsapp.notDeliveredReasons, done.whatsapp.leftOutReasons.length, done.stats.sent, done.stats.suppressed], [[{ reason: "WhatsApp couldn't deliver to this number. It may not be on WhatsApp.", count: 1 }], 6, 8, 7], "with the reasons in plain words");
    equal(((await as(admin, () => listMarketingCampaignsForTenant(admin))) as any[]).find((item) => item.id === main.id).stats.sent, 8, "the Campaigns list reads the same figures");
    const directory = await as(admin, () => listCampaignDirectory(admin, parseDirectoryQuery(new URLSearchParams({ channel: "WHATSAPP", pageSize: "100" }))));
    const listed = directory.campaigns.find((item) => item.id === main.id)!;
    equal([directory.sources.messages, listed.audience, listed.sent], ["ok", 16, 8], "and so does the merged Campaigns screen");
    const page = (user: any, id: string, filter: string, pageNumber = 1, pageSize = 10) => as(user, () => listWhatsAppCampaignRecipients(user, id, { filter: filter as any, page: pageNumber, pageSize }));
    const firstPage = await page(admin, main.id, "ALL"), secondPage = await page(admin, main.id, "ALL", 2);
    equal([firstPage.total, firstPage.recipients.length, secondPage.recipients.length, new Set([...firstPage.recipients, ...secondPage.recipients].map((item) => item.id)).size], [16, 10, 6, 16], "the recipients list pages on the server");
    equal([(await page(admin, main.id, "LEFT_OUT")).total, (await page(admin, main.id, "READ")).total, (await page(admin, main.id, "DELIVERED")).total, (await page(admin, main.id, "REPLIED")).total, (await page(admin, main.id, "NOT_DELIVERED")).total, (await page(admin, main.id, "WAITING")).total],
      [7, 2, 5, 2, 1, 0], "and filters by status");
    const readRow = (await page(admin, main.id, "READ")).recipients.find((item) => item.leadId === fine[0].id)!;
    ok(readRow.name === "Asha One" && readRow.label === "Read" && readRow.replied && readRow.phone && readRow.readAt, "a recipient has its lead, status and times");
    const leftRow = (await page(admin, main.id, "LEFT_OUT")).recipients.find((item) => item.leadId === dnw.id)!;
    equal([leftRow.label, leftRow.note], ["Left out", LEFT_OUT.DO_NOT_WHATSAPP], "one left out says why");
    const maskedPage = await page(masked, main.id, "ALL", 1, 50);
    ok(maskedPage.recipients.every((item) => item.phone === null) && maskedPage.recipients.some((item) => item.phoneHidden) && !JSON.stringify(maskedPage).includes(fine[0].phone.slice(3)), "a hidden phone number is never shown in the list");
    const scopedPage = await page(scoped, main.id, "ALL", 1, 50);
    equal([scopedPage.recipients.filter((item) => item.leadId).map((item) => item.leadId), scopedPage.recipients.filter((item) => !item.leadId).every((item) => item.name === "A lead you can't open" && item.phone === null)], [[ownLead.id], true],
      "someone who sees only their own leads gets no name, number or link for the others");

    // In the chat and on the lead's Activity tab.
    const chat = await as(admin, () => getChat(admin, chatId));
    const inChat = chat.messages.find((message: any) => message.template?.name === "welcome") as any;
    equal([inChat.campaign, inChat.automatic, inChat.status, inChat.body.startsWith("Hello Asha, this is Nikhil Owner.")], ["Diwali offer", true, "READ", true], "the chat shows the message with its campaign's name and its ticks");
    ok(chat.messages.filter((message: any) => !message.template).every((message: any) => !message.campaign), "other messages have no campaign");
    const feed = (await as(admin, () => getRecordFeedForUser(admin, "LEAD", fine[0].id, { limit: 50 }))).items.filter((entry: any) => entry.title === "WhatsApp") as any[];
    const line = feed.find((entry) => entry.excerpt === "Template: Welcome");
    equal([line.addedBy.text, line.addedBy.href, line.outcome.label, line.details.find((detail: any) => detail.label === "Sent by").value], ["Campaign: Diwali offer", `/dashboard/marketing/campaigns/${main.id}`, "Read", "Campaign: Diwali offer"], "the Activity entry says which campaign, with its status");
    const agentFeed = (await as(nikhil, () => getRecordFeedForUser(nikhil, "LEAD", fine[0].id, { limit: 50 }))).items.find((entry: any) => entry.excerpt === "Template: Welcome") as any;
    equal([agentFeed.addedBy.text, agentFeed.addedBy.href], ["Campaign: Diwali offer", null], "a counsellor sees the campaign's name without a link to the Campaigns screen");

    // ---- STOP and START, and the frequency limit lifted ------------------------------------------------------------------------------------
    await q(`delete from "MarketingFatigueSettings" where "tenantId" = $1`, [tenantId]);
    const again = (await preview(admin, plain)).whatsapp;
    equal([again.check.willGet, again.check.leftOut.map((item: any) => [item.reason, item.count])], [10, [["NO_PHONE", 2], ["DO_NOT_WHATSAPP", 1], ["OPTED_OUT", 2], ["SAME_NUMBER", 1]]],
      "a template without blanks, no frequency limit: the lead who replied STOP is now left out too");
    await deliver(inbound(stopped.phone, "START"));
    equal((await preview(admin, plain)).whatsapp.check.leftOut.find((item: any) => item.reason === "OPTED_OUT").count, 1, "START takes a STOP back");

    // ---- Stop ---------------------------------------------------------------------------------------------------------------
    const more: SmokeLead[] = [];
    for (const name of ["Hari Eight", "Indu Nine", "Jaya Ten"]) more.push(await lead(name, nikhil.id));
    const moreList = await list("Three more", more);
    const stopping = await save(admin, draft("Stopped early", offer.id, moreList, { throttlePerMinute: 600 }));
    await approve(admin, stopping.id);
    equal((await launch(admin, stopping.id)).queued, 3, "a second campaign queues its three");
    const stopAt = sent.length;
    for (let i = 0; i < 20 && !sent.slice(stopAt).some((item) => more.some((one) => one.phone === item.to)); i++) await sendDueMessages({ limit: 1 });
    await setStatus(admin, stopping.id, "CANCELLED");
    await q(`update "WhatsAppMessage" set "nextAttemptAt" = now() where "tenantId" = $1 and "templateSnapshot" -> 'campaign' ->> 'id' = $2 and status = 'QUEUED'`, [tenantId, stopping.id]);
    await sendDueMessages();
    await tick();
    messages = await messagesOf(stopping.id);
    equal([messages.map((message) => `${message.status}:${message.errorCode ?? ""}`).sort(), sent.slice(stopAt).filter((item) => more.some((one) => one.phone === item.to)).length], [["ACCEPTED:", "FAILED:CAMPAIGN_STOPPED", "FAILED:CAMPAIGN_STOPPED"], 1],
      "stopped: one had gone, the two that hadn't are closed and never sent");
    const stoppedResults = ((await as(admin, () => getMarketingCampaignForTenant(admin, stopping.id))) as any).whatsapp;
    equal([stoppedResults.sent, stoppedResults.notDelivered, stoppedResults.notDeliveredReasons[0].reason], [1, 2, "The campaign was stopped before this message was sent."], "its page says so");
    const closedLead = messages.find((message) => message.status === "FAILED")!.leadId;
    const closedLine = (await as(admin, () => getRecordFeedForUser(admin, "LEAD", closedLead, { limit: 50 }))).items.find((entry: any) => entry.title === "WhatsApp") as any;
    equal([closedLine.outcome.label, closedLine.details.find((detail: any) => detail.label === "Not delivered").value], ["Not delivered", "The campaign was stopped before this message was sent."], "and so does the lead's Activity tab");

    // ---- Quiet hours, a no-marketing date, WhatsApp switched off, a suspended workspace -----------------------------------------------
    const waitLeads = [await lead("Kabir Eleven", nikhil.id), await lead("Lata Twelve", nikhil.id)];
    const waitList = await list("Two who wait", waitLeads);
    // Quiet hours around now, in the workspace's time, whatever the time of day this runs at.
    const clock = (shiftHours: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + shiftHours * 3_600_000));
    const waitingCampaign = await save(admin, draft("Waits", offer.id, waitList, { throttlePerMinute: 1, quietHours: { enabled: true, start: clock(-3), end: clock(3) } }));
    await approve(admin, waitingCampaign.id);
    const waitLaunch = await launch(admin, waitingCampaign.id);
    row = await campaignRow(waitingCampaign.id);
    equal([waitLaunch.queued, row.status, row.state.waiting.reason, typeof row.state.waiting.until, (await messagesOf(waitingCampaign.id)).length], [0, "RUNNING", "QUIET_HOURS", "string", 0], "inside quiet hours the campaign waits and queues nothing");
    await q(`update "MarketingCampaign" set "quietHours" = '{"enabled": false}' where id = $1`, [waitingCampaign.id]);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    await q(`insert into "MarketingFatigueSettings" ("tenantId", "channelCaps", "exclusionWindows") values ($1, '{}', $2::jsonb)`, [tenantId, JSON.stringify([{ startDate: today, endDate: today, reason: "Holiday" }])]);
    await tick();
    equal([(await campaignRow(waitingCampaign.id)).state.waiting.reason, (await messagesOf(waitingCampaign.id)).length], ["NO_MARKETING_DATE", 0], "and on a no-marketing date");
    await q(`delete from "MarketingFatigueSettings" where "tenantId" = $1`, [tenantId]);
    await q(`update "Tenant" set status = 'SUSPENDED' where id = $1`, [tenantId]);
    await tick();
    equal((await messagesOf(waitingCampaign.id)).length, 0, "a suspended workspace's campaign isn't carried on");
    await q(`update "Tenant" set status = 'ACTIVE' where id = $1`, [tenantId]);
    await q(`update "TenantModuleEntitlement" set status = 'SUSPENDED' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_WHATSAPP'`, [tenantId]);
    await tick();
    row = await campaignRow(waitingCampaign.id);
    equal([row.status, row.state.hold.reason], ["PAUSED", "WHATSAPP_OFF"], "WhatsApp switched off for the workspace: the campaign stops and says so");
    await refused(() => save(admin, draft("While off", offer.id, waitList)), "WHATSAPP_CAMPAIGN_OFF", "and no new campaign can be set up through the account meanwhile");
    await q(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_WHATSAPP'`, [tenantId]);
    await setStatus(admin, waitingCampaign.id, "RUNNING");
    await tick();
    equal([(await messagesOf(waitingCampaign.id)).length, (await campaignRow(waitingCampaign.id)).state.waiting ?? null], [1, null], "switched on and resumed: one message a minute, as its pace says");

    // ---- The person who launched has left: the engine's own rule ------------------------------------------------------------------------
    const leftLeads = [await lead("Manu Thirteen", nikhil.id), await lead("Nila Fourteen", nikhil.id)];
    const leftList = await list("Two of a leaver", leftLeads);
    const orphan = await save(leaver, draft("Launched by a leaver", offer.id, leftList, { throttlePerMinute: 1 }));
    await approve(leaver, orphan.id);
    equal((await launch(leaver, orphan.id)).queued, 1, "one of two is queued");
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [leaver.id]);
    await makeDue(orphan.id);
    await sendDueMessages();
    await tick();
    row = await campaignRow(orphan.id);
    equal([row.status, row.state.launcherLeft, (await messagesOf(orphan.id)).length], ["PAUSED", true, 1], "the campaign is paused and nothing more is queued in their name");
    await setStatus(admin, orphan.id, "RUNNING");
    await tick();
    row = await campaignRow(orphan.id);
    equal([row.state.startedBy, (await messagesOf(orphan.id)).length], [admin.id, 2], "whoever resumes it carries it on");

    // ---- Record access and hidden numbers of the person launching ------------------------------------------------------------------------
    const scopedCampaign = await save(scoped, draft("Only my leads", offer.id, mainList, { throttlePerMinute: 600 }));
    await approve(scoped, scopedCampaign.id);
    const scopedLaunch = await launch(scoped, scopedCampaign.id);
    equal([scopedLaunch.queued, scopedLaunch.totalAudience, (await recipientsOf(scopedCampaign.id)).map((recipient) => recipient.leadId)], [1, 1, [ownLead.id]], "a campaign reaches only the leads its launcher may see");
    const hiddenLead = await lead("Padma Private", nikhil.id);
    const hiddenList = await list("One private", [hiddenLead]);
    const hiddenCampaign = await save(masked, draft("Hidden numbers", callback.id, hiddenList, { throttlePerMinute: 600 }));
    await approve(masked, hiddenCampaign.id);
    equal((await launch(masked, hiddenCampaign.id)).queued, 1, "someone who can't see phone numbers can still launch");
    await sendDueMessages();
    const hiddenSent = sent.find((item) => item.to === hiddenLead.phone)!;
    ok(hiddenSent && hiddenSent.template.name === "callback" && hiddenSent.template.components[0].parameters[1].text.replace(/\D/g, "").endsWith(hiddenLead.phone.slice(3)), "the hidden number is still sent to, and still fills the template");
    const hiddenPage = await page(masked, hiddenCampaign.id, "ALL");
    equal([hiddenPage.recipients[0].phone, hiddenPage.recipients[0].phoneHidden, hiddenPage.recipients[0].name], [null, true, "Padma Private"], "but it is never shown to them");
    ok((await page(admin, hiddenCampaign.id, "ALL")).recipients[0].phone, "an admin who may see numbers does");

    // ---- Whatever Meta answers, a campaign never goes on failing message after message ---------------------------------------------
    const many: SmokeLead[] = [];
    for (let i = 0; i < 24; i++) many.push(await lead(`Bulk ${String.fromCharCode(65 + i)}`, nikhil.id));
    const manyList = await list("Twenty-four", many);
    const failing = await save(admin, draft("Refused by Meta", offer.id, manyList, { throttlePerMinute: 20 }));
    await approve(admin, failing.id);
    equal((await launch(admin, failing.id)).queued, 20, "twenty of twenty-four are queued in the first minute");
    await makeDue(failing.id);
    answer = "BROKEN";
    await sendDueMessages();
    answer = "OK";
    equal((await messagesOf(failing.id)).filter((message) => message.status === "FAILED" && message.errorCode === "REFUSED").length, 20, "Meta refuses them all, with a code the CRM has no name for");
    await tick();
    row = await campaignRow(failing.id);
    equal([row.status, row.state.hold.reason, (await messagesOf(failing.id)).length], ["PAUSED", "MANY_FAILURES", 20], "the campaign stops instead of sending the rest into the same refusal");
    await setStatus(admin, failing.id, "RUNNING");
    await tick();
    row = await campaignRow(failing.id);
    equal([row.status, row.state.failuresSeen, (await messagesOf(failing.id)).length], ["RUNNING", true, 24], "once someone has looked and resumed, it carries on with the rest");

    // ---- After the review: Pause and Stop reach what the sender already holds; Resume keeps the rules; one message a phone ----------
    const strict = [await lead("Rhea Pause", nikhil.id), await lead("Sahil Pause", nikhil.id), await lead("Tara Pause", nikhil.id)];
    const strictCampaign = await save(admin, draft("Paused mid-send", offer.id, await list("Three for a pause", strict), { throttlePerMinute: 3 }));
    await approve(admin, strictCampaign.id);
    equal((await launch(admin, strictCampaign.id)).queued, 3, "three are queued for the pause check");
    await makeDue(strictCampaign.id);
    // The pause as the sender meets it when it had already read its list: the campaign is paused, the messages still have their send time.
    await q(`update "MarketingCampaign" set status = 'PAUSED' where id = $1`, [strictCampaign.id]);
    let mark = sent.length;
    await sendDueMessages();
    messages = await messagesOf(strictCampaign.id);
    equal([sent.slice(mark).filter((item) => strict.some((one) => one.phone === item.to)).length, messages.every((message) => message.status === "QUEUED" && message.nextAttemptAt === null)], [0, true],
      "a message the sender already had is held, not sent, once its campaign is paused");
    await q(`update "MarketingCampaign" set status = 'RUNNING' where id = $1`, [strictCampaign.id]);
    await tick();
    await makeDue(strictCampaign.id);
    await q(`update "MarketingCampaign" set status = 'CANCELLED' where id = $1`, [strictCampaign.id]);
    mark = sent.length;
    await sendDueMessages();
    messages = await messagesOf(strictCampaign.id);
    equal([sent.slice(mark).filter((item) => strict.some((one) => one.phone === item.to)).length, messages.map((message) => `${message.status}:${message.errorCode}`)], [0, Array(3).fill("FAILED:CAMPAIGN_STOPPED")],
      "and closed, not sent, once it is stopped");

    const nightLeads = [await lead("Uma Night", nikhil.id), await lead("Vir Night", nikhil.id)];
    const night = await save(admin, draft("Resumed at night", offer.id, await list("Two at night", nightLeads), { throttlePerMinute: 2 }));
    await approve(admin, night.id);
    await launch(admin, night.id);
    await setStatus(admin, night.id, "PAUSED");
    await q(`update "MarketingCampaign" set "quietHours" = $2::jsonb where id = $1`, [night.id, JSON.stringify({ enabled: true, start: clock(-3), end: clock(3) })]);
    await setStatus(admin, night.id, "RUNNING");
    await tick();
    row = await campaignRow(night.id);
    mark = sent.length;
    await sendDueMessages();
    equal([row.state.waiting?.reason, (await messagesOf(night.id)).every((message) => message.status === "QUEUED" && message.nextAttemptAt === null), sent.slice(mark).filter((item) => nightLeads.some((one) => one.phone === item.to)).length], ["QUIET_HOURS", true, 0],
      "resumed inside quiet hours: the held messages keep waiting and nothing is sent");
    await q(`update "MarketingCampaign" set "quietHours" = '{"enabled": false}' where id = $1`, [night.id]);
    await tick();
    ok((await messagesOf(night.id)).every((message) => message.status === "QUEUED" && message.nextAttemptAt !== null), "and they go when the quiet hours are over");

    const pair = [await lead("Yash Pair", nikhil.id), await lead("Zoya Pair", nikhil.id)];
    const mergeCampaign = await save(admin, draft("A merge meanwhile", offer.id, await list("Two who become one", pair), { throttlePerMinute: 1 }));
    await approve(admin, mergeCampaign.id);
    equal((await launch(admin, mergeCampaign.id)).queued, 1, "one of the two is queued in the first minute");
    await makeDue(mergeCampaign.id);
    await sendDueMessages();
    const firstOfPair = (await messagesOf(mergeCampaign.id))[0].leadId;
    const gone = pair.find((one) => one.id === firstOfPair)!, kept = pair.find((one) => one.id !== gone.id)!;
    // What a merge does: the chat and the number now belong to the lead that stays, and the other is gone.
    await q(`update "WhatsAppConversation" set "leadId" = $2 where "tenantId" = $1 and "leadId" = $3`, [tenantId, kept.id, gone.id]);
    await q(`update "Lead" set "deletedAt" = now() where id = $1`, [gone.id]);
    await q(`update "Lead" set phone = $2, "phoneNational" = $3 where id = $1`, [kept.id, gone.phone, gone.phone.slice(3)]);
    await tick();
    equal([(await messagesOf(mergeCampaign.id)).length, (await recipientsOf(mergeCampaign.id)).find((one) => one.leadId === kept.id)?.reason], [1, "SAME_NUMBER"],
      "a lead merged into another one of the audience meanwhile: the number doesn't get the campaign a second time");

    const downLeads: SmokeLead[] = [];
    for (let i = 0; i < 6; i++) downLeads.push(await lead(`Down ${String.fromCharCode(65 + i)}`, nikhil.id));
    const down = await save(admin, draft("WhatsApp is down", offer.id, await list("Six", downLeads), { throttlePerMinute: 6 }));
    await approve(admin, down.id);
    equal((await launch(admin, down.id)).queued, 6, "six are queued before the outage");
    await makeDue(down.id);
    answer = "DOWN";
    await sendDueMessages();
    answer = "OK";
    equal((await messagesOf(down.id)).filter((message) => message.status === "FAILED" && message.errorCode === "UNAVAILABLE").length, 6, "WhatsApp is down: it takes none of them");
    await tick();
    row = await campaignRow(down.id);
    equal([row.status, row.state.hold.reason], ["PAUSED", "ACCOUNT_FAILURES"], "the campaign stops and says the problem is with WhatsApp, not with the leads");
    await setStatus(admin, down.id, "RUNNING");
    await tick();
    row = await campaignRow(down.id);
    messages = await messagesOf(down.id);
    equal([row.status, row.state.hold ?? null, messages.filter((message) => message.status === "QUEUED" && message.nextAttemptAt !== null && message.attempts === 0).length], ["RUNNING", null, 6],
      "Resume: nobody lost the campaign, the six are queued again");
    await makeDue(down.id);
    await sendDueMessages();
    equal((await messagesOf(down.id)).map((message) => message.status), Array(6).fill("ACCEPTED"), "and all six are with WhatsApp");

    // ---- The older route, and the other workspace -------------------------------------------------------------------------------------------
    const waBefore = (await q(`select count(*)::int as c from "WhatsAppMessage" where "tenantId" = $1`, [tenantId]))[0].c, sentTotal = sent.length;
    const older = await save(admin, { name: "Through a provider", channel: "WHATSAPP", audienceType: "LEAD_LIST", audienceConfig: { leadListId: moreList }, body: "Hi {{name}}, a new batch starts soon." });
    equal([older.fallbackConfig, older.body], [{}, "Hi {{name}}, a new batch starts soon."], "a WhatsApp campaign without the account route is saved as before");
    await approve(admin, older.id);
    const olderLaunch = await launch(admin, older.id);
    const outbox = await q(`select channel, status, body from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2`, [tenantId, older.id]);
    equal([olderLaunch.queued, olderLaunch.inProgress, outbox.length, outbox.every((item) => item.channel === "WHATSAPP" && /^Hi (Hari|Indu|Jaya) /.test(item.body)), (await campaignRow(older.id)).status], [3, false, 3, true, "COMPLETED"],
      "and goes out through the provider queue as before");
    equal([(await q(`select count(*)::int as c from "WhatsAppMessage" where "tenantId" = $1`, [tenantId]))[0].c, sent.length], [waBefore, sentTotal], "without touching the WhatsApp account");
    ok(((await as(admin, () => getMarketingCampaignForTenant(admin, older.id))) as any).whatsapp === undefined, "its page keeps the older figures");

    // ---- One frequency limit per lead across both WhatsApp routes (owner's answer 12) ---------------------------------------------------
    // Hari, Indu and Jaya each have one message of the older route today (just above). One of them also got
    // the "Stopped early" campaign through the WhatsApp account; the other two's messages of that campaign were
    // closed unsent. With two marketing messages a day allowed, only the first is at the limit, and only
    // because the older route now counts what went out through the account.
    const viaAccount = (await messagesOf(stopping.id)).find((message) => message.status === "ACCEPTED")!.leadId as string;
    const [typedTo, plainLead] = more.filter((one) => one.id !== viaAccount);
    // A person's own message through the account is an answer, not marketing: it must not count.
    const typedChat = await chatOf(typedTo.id);
    await as(nikhil, () => sendChatMessage(nikhil, typedChat, { kind: "TEMPLATE", templateId: offer.id, values: {}, idempotencyKey: randomUUID() }));
    equal((await q(`select m.source, m.status from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where c."leadId" = $1 order by m."occurredAt" desc limit 1`, [typedTo.id]))[0], { source: "USER", status: "ACCEPTED" }, "a counsellor sends one of the leads a template by hand");
    await q(`insert into "MarketingFatigueSettings" ("tenantId", "dailyCapPerContact", "channelCaps", "exclusionWindows") values ($1, 2, '{}', '[]')`, [tenantId]);
    const olderAgain = await save(admin, { name: "Through a provider again", channel: "WHATSAPP", audienceType: "LEAD_LIST", audienceConfig: { leadListId: moreList }, body: "Hi {{name}}, last seats." });
    await approve(admin, olderAgain.id);
    await launch(admin, olderAgain.id);
    const secondOutbox = new Map((await q(`select "entityId", status from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2`, [tenantId, olderAgain.id])).map((item) => [item.entityId, item.status]));
    equal([secondOutbox.size, secondOutbox.get(viaAccount), secondOutbox.get(typedTo.id) !== "SUPPRESSED", secondOutbox.get(plainLead.id) !== "SUPPRESSED"], [3, "SUPPRESSED", true, true],
      "the older route leaves out the lead who is at the limit through a message of the WhatsApp account, and nobody else");
    equal((await q(`select e."providerPayload" ->> 'reason' as reason from "CommunicationDeliveryEvent" e join "CommunicationOutbox" o on o.id = e."outboxId" where o."tenantId" = $1 and o."sourceId" = $2 and o."entityId" = $3`, [tenantId, olderAgain.id, viaAccount]))[0]?.reason, "DAILY_CAP", "with the limit as the reason");
    // The other way round was already so: a campaign through the account counts the older route's messages.
    const bothWays = (await preview(admin, { ...draft("Both ways", offer.id, moreList), id: undefined })).whatsapp.check;
    equal([bothWays.willGet, bothWays.leftOut.map((item: any) => [item.reason, item.count])], [0, [["FREQUENCY_LIMIT", 3]]], "and the account route counts both too: all three are now at two a day");
    await q(`delete from "MarketingFatigueSettings" where "tenantId" = $1`, [tenantId]);

    equal(await as(otherAdmin, () => getMarketingCampaignForTenant(otherAdmin, main.id)), null, "another workspace can't open the campaign");
    equal((await as(otherAdmin, () => listWhatsAppCampaignRecipients(otherAdmin, main.id, { filter: "ALL", page: 1, pageSize: 25 }))).total, 0, "nor read its recipients");
    await refused(() => setStatus(otherAdmin, main.id, "CANCELLED"), "MARKETING_CAMPAIGN_NOT_FOUND", "nor stop it");
    const others = await q(`select (select count(*) from "WhatsAppMessage" where "tenantId" = $1)::int as messages, (select count(*) from "MarketingCampaign" where "tenantId" = $1)::int as campaigns,
      (select count(*) from "MarketingCampaignRecipient" where "tenantId" = $1)::int as recipients, (select count(*) from "Notification" where "tenantId" = $1)::int as bells, (select count(*) from "Activity" where "tenantId" = $1)::int as activities`, [otherTenantId]);
    equal(others[0], { messages: 0, campaigns: 0, recipients: 0, bells: 0, activities: 0 }, "the other workspace is untouched");

    console.log(`WhatsApp campaign smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    await removeWorkspaces(q, [tenantId, otherTenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
