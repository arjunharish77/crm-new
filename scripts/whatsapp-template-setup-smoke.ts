/**
 * Local-only real-database check of WhatsApp template set-up (owner decisions W12, W13, W14 and W16,
 * docs/crm/WHATSAPP_DESIGN.md): a default and a lock for every blank, a hidden field never shown through
 * a locked blank, which opportunity a blank reads, templates limited to some numbers (chat, campaign,
 * automation), numbers limited to teams with a default number per team, and a second workspace left
 * untouched. Meta is a stand-in: no real provider is called.
 *
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 *   tsx scripts/whatsapp-template-setup-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createAutomationForTenant, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { launchMarketingCampaignForTenant, previewMarketingCampaignAudienceForTenant, processDueCampaignLaunches, updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant } from "../src/lib/server/marketing-communications";
import { whatsAppCampaignOptions } from "../src/lib/server/marketing-whatsapp";
import { inTenant } from "../src/lib/server/whatsapp/access";
import { listTemplatesForAutomations, sendTemplateStep } from "../src/lib/server/whatsapp/automation";
import { createMetaConnection, getWhatsAppSettings, updateWhatsAppSettings } from "../src/lib/server/whatsapp/connections";
import { getChat, openLeadChat, unreadChats } from "../src/lib/server/whatsapp/conversations";
import { processWebhookEvents, receiveWebhook } from "../src/lib/server/whatsapp/inbound";
import { inboxOptions } from "../src/lib/server/whatsapp/inbox";
import { sendChatMessage, sendDueMessages } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { numberTemplates, setNumberTemplates, updateNumber } from "../src/lib/server/whatsapp/numbers";
import { chatTemplateForm, listTemplatesForAdmin, listTemplatesForChat, listTemplatesPage, syncTemplates, templateMergeFields, updateTemplate } from "../src/lib/server/whatsapp/templates";
import { MASKED_VALUE } from "../src/lib/whatsapp/blanks";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const TOKEN = "stand-in access token for the template set-up smoke".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the template set-up smoke".replace(/ /g, "-");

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
  const WORKSPACE = "Template set-up smoke school";
  // Digits only, unique per run: two modes can run side by side on one database.
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  const WABA = `47${n}`, PHONE_ID = `57${n}`, SECOND_ID = `67${n}`;

  // ---- Meta's stand-in ------------------------------------------------------------------------------
  type Sent = { to?: string; type: string; template?: any; biz_opaque_callback_data: string };
  const sent: Sent[] = [];
  let counter = 0;
  const templates = [
    { id: "1", name: "fee_note", language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "HEADER", format: "TEXT", text: "{{1}}" }, { type: "BODY", text: "Hi {{1}}, your fee of {{2}} for {{3}} is due. Your counsellor is {{4}}. Sent by {{5}} of {{6}}. {{7}}" }] },
    { id: "2", name: "opp_note", language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "About {{1}}, batch {{2}}." }] },
    { id: "3", name: "plain_note", language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "Hello {{1}}, welcome." }] },
    { id: "4", name: "offer", language: "en", category: "MARKETING", status: "APPROVED", components: [{ type: "BODY", text: "New batch starts soon." }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Tell me more" }] }] },
    { id: "5", name: "old_note", language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "Hi {{1}}, this is {{2}}." }] },
    { id: "6", name: "poster", language: "en", category: "MARKETING", status: "APPROVED", components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Open day on Saturday." }] },
  ];
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const target = new URL(url);
    assert.equal(`${target.protocol}//${target.host}`, "https://graph.facebook.com");
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    const path = target.pathname.replace("/v26.0/", "");
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 48040", verified_name: "Smoke School", quality_rating: "GREEN" }, { id: SECOND_ID, display_phone_number: "+91 80311 48041", verified_name: "Smoke School Sales" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates")) return reply(200, { data: templates });
    if (path.endsWith("/messages")) {
      const body = JSON.parse(init.body as string);
      sent.push(body);
      return reply(200, { messages: [{ id: `wamid.ts.${n}.${++counter}` }], contacts: [{ input: body.to }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  });

  try {
    // ---- Workspaces, teams, people ------------------------------------------------------------------
    const objects: Record<string, string> = {};
    for (const [id, name] of [[tenantId, WORKSPACE], [otherTenantId, "Template set-up smoke other"]]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      for (const object of ["lead", "opportunity", "activity"]) {
        const objectId = randomUUID();
        if (id === tenantId) objects[object] = objectId;
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectId, id, object]);
      }
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), id]);
    }
    const team = async (tenant: string, name: string) => { const id = randomUUID(); await q(`insert into "Team" (id, "tenantId", name) values ($1::uuid, $2, $3)`, [id, tenant, name]); return id; };
    const sales = await team(tenantId, "Sales"), support = await team(tenantId, "Support"), otherTeam = await team(otherTenantId, "Elsewhere");
    let order = 0;
    const person = async (tenant: string, name: string, permissions: Record<string, unknown>, teamId: string | null = null) => {
      const roleId = randomUUID(), id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `${name} role`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "teamId", "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', $6::uuid, now() - make_interval(mins => $7), now())`,
        [id, tenant, `wts.${id.slice(0, 8)}@smoke.invalid`, name, roleId, teamId, 100 - ++order]);
      // As a request or the worker would load them.
      return (await getCurrentUserById(id)) as any;
    };
    const writer = { recordAccess: "OWN", modules: { leads: "write", opportunities: "write" } };
    const admin = await person(tenantId, "Asha Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const nikhil = await person(tenantId, "Nikhil Owner", writer, sales);
    const sara = await person(tenantId, "Sara Support", writer, support);
    const hema = await person(tenantId, "Hema Hidden", { ...writer, fieldPermissions: { leads: { fee_due: "hidden" } } }, support);
    const lona = await person(tenantId, "Lona Loner", writer);
    const builder = await person(tenantId, "Bina Builder", { recordAccess: "OWN", modules: { leads: "write", automations: "write" } }, support);
    const pooja = await person(tenantId, "Pooja Partner", { isPartnerRole: true, modules: { leads: "write" } });
    const nora = await person(tenantId, "Nora Leadsonly", { recordAccess: "ALL", modules: { leads: "write", opportunities: "none" } }, sales);
    const otherAdmin = await person(otherTenantId, "Omar Other", { recordAccess: "ALL", modules: { admin: "full" } });
    ok(admin.isTenantAdmin && !nikhil.isTenantAdmin && nikhil.teamId === sales && sara.teamId === support && !lona.teamId, "the people of the check, in their teams");
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, run);

    // ---- Custom fields, leads, opportunities --------------------------------------------------------
    const field = async (object: "lead" | "opportunity", key: string, label: string) => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, 'TEXT', true, true, now())`, [id, tenantId, objects[object], key, label]);
      return id;
    };
    const feeField = await field("lead", "fee_due", "Fee due"), batchField = await field("opportunity", "batch", "Batch");
    const custom = (object: "LEAD" | "OPPORTUNITY", fieldId: string, recordId: string, value: string) =>
      q(`insert into "CustomFieldValue" (id, "tenantId", "objectType", "fieldDefinitionId", "recordId", "valueString", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [randomUUID(), tenantId, object, fieldId, recordId, value]);
    let national = 6100000000 + ((process.pid % 8999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string | null, fee: string | null = null) => {
      const id = randomUUID(), phone = `+91${++national}`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`, [id, tenantId, objects.lead, name, phone, phone.slice(3), ownerId]);
      if (fee) await custom("LEAD", feeField, id, fee);
      return { id, phone, name };
    };
    const typeId = randomUUID(), openStage = randomUUID(), closedStage = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $3, $4, 'Applied', 1, false, now()), ($2, $3, $4, 'Closed', 2, true, now())`, [openStage, closedStage, tenantId, typeId]);
    const opportunity = async (leadId: string, title: string, ownerId: string, options: { closed?: boolean; minutesAgo?: number; batch?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(mins => $9))`,
        [id, tenantId, objects.opportunity, leadId, typeId, options.closed ? closedStage : openStage, title, ownerId, options.minutesAgo ?? 0]);
      if (options.batch) await custom("OPPORTUNITY", batchField, id, options.batch);
      return id;
    };
    const priya = await lead("Priya Sharma", nikhil.id, "45,000");
    const mba = await opportunity(priya.id, "MBA 2027", nikhil.id, { minutesAgo: 30 });
    const oldBba = await opportunity(priya.id, "Old BBA", nikhil.id, { closed: true });
    const ravi = await lead("Ravi Kumar", nikhil.id);
    const gita = await lead("Gita Nair", nikhil.id, "20,000");
    const meena = await lead("Meena Iyer", nikhil.id, "10,000");
    const msc = await opportunity(meena.id, "MSc Data", nikhil.id, { minutesAgo: 5, batch: "July" });
    const ma = await opportunity(meena.id, "MA English", nikhil.id, { minutesAgo: 600 });
    const tara = await lead("Tara Bose", nikhil.id, "5,000");
    const bcom = await opportunity(tara.id, "BCom", nikhil.id, { minutesAgo: 90 });
    const ba = await opportunity(tara.id, "BA History", admin.id, { minutesAgo: 10 });
    const hari = await lead("Hari Menon", hema.id, "30,000");
    const sunil = await lead("Sunil Das", sara.id, "8,000");
    const lalit = await lead("Lalit Rao", lona.id);
    const paru = await lead("Paru Shah", pooja.id);

    // ---- Connecting; templates that are new need set-up (W12) --------------------------------------------
    const connection = await as(admin, () => createMetaConnection(admin, { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET }));
    let settings = (await as(admin, () => getWhatsAppSettings(admin))) as any;
    const [first, second] = settings.connections[0].numbers as any[];
    equal([first.isDefault, first.teamIds, first.defaultForTeamIds, second.teamIds, settings.teams.map((item: any) => item.name)], [true, null, [], null, ["Sales", "Support"]], "both numbers start open to everyone; the settings list the workspace's teams");
    equal(await as(admin, () => syncTemplates(admin, connection.id)), { synced: 6, skipped: 0 }, "the templates are read from Meta");
    const byName = async () => Object.fromEntries((await as(admin, () => listTemplatesForAdmin(admin))).map((row) => [row.name, row])) as Record<string, any>;
    let all = await byName();
    equal([all.fee_note.setup, all.opp_note.setup, all.plain_note.setup, all.offer.setup, all.fee_note.numberIds, all.offer.type, all.poster.type, all.fee_note.type],
      ["NEEDS_SETUP", "NEEDS_SETUP", "NEEDS_SETUP", "READY", null, "BUTTONS", "IMAGE", "TEXT"], "a newly read template with blanks needs set-up; one without blanks is ready; each starts on every number");
    // One template as it was before this release: matched under the old rule, never saved since.
    await q(`update "WhatsAppTemplate" set "legacyBlanks" = true, variables = $3 where "tenantId" = $1 and id = $2`, [tenantId, all.old_note.id, { "body.1": { source: "lead.firstName" } }]);

    const fields = (await as(admin, () => templateMergeFields(admin))).fields;
    equal([fields.some((item) => item.source === "lead.fee_due" && item.label === "Fee due" && item.group === "Lead"), fields.some((item) => item.source === "opportunity.batch" && item.group === "Opportunity"),
      ["opportunity.title", "owner.name", "sender.name", "workspace.name"].every((source) => fields.some((item) => item.source === source))], [true, true, true], "an admin is offered lead and opportunity fields (custom ones too), the owner, the sender and the workspace");
    equal((await as(otherAdmin, () => templateMergeFields(otherAdmin))).fields.filter((item) => /fee_due|batch/.test(item.source)).length, 0, "another workspace is not offered this one's custom fields");

    equal((await as(hema, () => templateMergeFields(hema))).fields.some((item) => item.source === "lead.fee_due"), false, "someone who isn't an admin is not told about a field hidden from them");
    await refused(() => as(admin, () => updateTemplate(admin, all.fee_note.id, { variables: { "body.1": { source: "tenant.secret", editable: false } } })), "REQUEST_INVALID", "a blank can only read a source the CRM knows");
    await refused(() => as(nikhil, () => updateTemplate(nikhil, all.fee_note.id, { variables: {} })), "NOT_ALLOWED", "only an admin sets a template up");
    const feeSetup = {
      "header.1": { source: "text", value: "Fee reminder", editable: false }, "body.1": { source: "lead.firstName", fallback: "there", editable: false }, "body.2": { source: "lead.fee_due", editable: false },
      "body.3": { source: "opportunity.title", fallback: "your course", editable: false }, "body.4": { source: "owner.name", editable: false }, "body.5": { source: "sender.name", editable: false },
      "body.6": { source: "workspace.name", editable: false }, "body.7": { source: "none", editable: true },
    };
    equal((await as(admin, () => updateTemplate(admin, all.fee_note.id, { variables: feeSetup }))).setup, "READY", "defaults of every kind: typed text, a lead field with a fallback, a custom field, an opportunity field, the owner, the sender, the workspace, and one blank left to the sender");
    equal((await as(admin, () => updateTemplate(admin, all.opp_note.id, { variables: { "body.1": { source: "opportunity.title", editable: false }, "body.2": { source: "opportunity.batch", fallback: "soon", editable: false } } }))).setup, "READY", "a template that reads only the opportunity");

    // ---- The settings list: filters and pages (W14) ---------------------------------------------------------
    const page = (input: Record<string, unknown>) => as(admin, () => listTemplatesPage(admin, { page: 1, ...input }));
    const listed = await page({ pageSize: 4 });
    equal([listed.total, listed.templates.length, listed.facets.needsSetup, listed.facets.oldRule, listed.facets.types, listed.facets.providers], [6, 4, 2, 1, ["TEXT", "BUTTONS", "IMAGE"], ["META"]], "a page of four out of six, with what the filters can offer (W15: a picture on top without a default file needs set-up too)");
    equal((await page({ pageSize: 4, page: 2 })).templates.map((row) => row.name), ["plain_note", "poster"], "and the second page");
    equal([(await page({ setup: "NEEDS_SETUP" })).templates.map((row) => row.name), (await page({ setup: "OLD_RULE" })).templates.map((row) => row.name)], [["plain_note", "poster"], ["old_note"]], "\"Needs set-up\" and the old set-up can be filtered");
    equal([(await page({ type: "IMAGE" })).total, (await page({ category: "MARKETING" })).total, (await page({ status: "APPROVED", search: "fee" })).templates.map((row) => row.name), (await page({ connectionId: randomUUID() })).total, (await page({ provider: "ENGATI" })).total],
      [1, 2, ["fee_note"], 0, 0], "by type, category, status, name, account and connector");
    await refused(() => as(nikhil, () => listTemplatesPage(nikhil, { page: 1 })), "NOT_ALLOWED", "the settings list is for admins");
    await refused(() => page({ shape: "round" }), "REQUEST_INVALID", "an unknown filter is refused");

    // ---- A person sends: locked blanks are filled, the open one is theirs (W12) -------------------------------
    const form = (user: any, numberId: string, leadId: string, opportunityId?: string) => as(user, () => chatTemplateForm(user, { numberId, leadId, opportunityId }));
    const template = (user: any, chatId: string, templateId: string, values: Record<string, string>, opportunityId?: string) =>
      as(user, () => sendChatMessage(user, chatId, { kind: "TEMPLATE", templateId, values, ...(opportunityId ? { opportunityId } : {}), idempotencyKey: randomUUID() }));
    const message = async (id: string) => (await q(`select body, status, "templateSnapshot" as snapshot from "WhatsAppMessage" where id = $1`, [id]))[0];
    const chatOn = async (user: any, leadId: string, numberId?: string) => (await as(user, () => openLeadChat(user, { leadId, ...(numberId ? { numberId } : {}) }))).conversationId;
    const numberOf = async (chatId: string) => (await q(`select "numberId" from "WhatsAppConversation" where id = $1`, [chatId]))[0].numberId as string;
    const messageCount = async () => (await q(`select count(*)::int as c from "WhatsAppMessage" where "tenantId" = $1`, [tenantId]))[0].c as number;

    const priyaForm = await form(nikhil, first.id, priya.id);
    const fee = priyaForm.templates.find((row) => row.name === "fee_note")!;
    equal(fee.values, { "header.1": "Fee reminder", "body.1": "Priya", "body.2": "45,000", "body.3": "MBA 2027", "body.4": "Nikhil Owner", "body.5": "Nikhil Owner", "body.6": WORKSPACE, "body.7": "" }, "every locked blank is shown filled in; the open one is empty");
    equal([fee.blanks.filter((blank) => blank.editable).map((blank) => blank.key), fee.blanks.some((blank) => blank.masked), fee.setupNeeded, fee.usesOpportunity], [["body.7"], false, false, true], "only the blank whose switch is on can be changed");
    equal([priyaForm.templates.at(-1)!.name, priyaForm.templates.at(-1)!.setupNeeded, priyaForm.templates.some((row) => row.name === "poster")], ["poster", true, true], "a template that needs set-up comes last, marked; since W15 that includes one whose picture on top has no default file yet");
    ok(["lead.fee_due", "opportunity.title", "sender.name", "workspace.name"].every((source) => priyaForm.insertable.some((item) => item.source === source && item.value)) && !priyaForm.insertable.some((item) => !item.value), "the sender may insert the fields that hold something for this lead");
    equal((await as(nikhil, () => listTemplatesForChat(nikhil, { numberId: first.id, leadId: priya.id }))).map((row) => row.name), priyaForm.templates.map((row) => row.name), "the older call returns the same templates");

    const priyaChat = await chatOn(nikhil, priya.id);
    equal(await numberOf(priyaChat), first.id, "a new chat starts from the workspace's default number");
    const sentFee = await template(nikhil, priyaChat, all.fee_note.id, { "body.7": "Bring your ID." });
    const feeBody = "Fee reminder\n\nHi Priya, your fee of 45,000 for MBA 2027 is due. Your counsellor is Nikhil Owner. Sent by Nikhil Owner of " + WORKSPACE + ". Bring your ID.";
    equal([(await message(sentFee.messageId)).body, (await message(sentFee.messageId)).snapshot.opportunityId], [feeBody, mba], "the message goes out with the defaults and the sender's own words, and remembers its opportunity");
    equal([sent.at(-1)!.to, sent.at(-1)!.template.name, sent.at(-1)!.template.components[0].parameters.map((item: any) => item.text), sent.at(-1)!.template.components[1].parameters.map((item: any) => item.text)],
      [priya.phone, "fee_note", ["Fee reminder"], ["Priya", "45,000", "MBA 2027", "Nikhil Owner", "Nikhil Owner", WORKSPACE, "Bring your ID."]], "what Meta gets");
    // Sent back exactly as shown: accepted (a browser tab from before the release sends every value).
    await template(nikhil, priyaChat, all.fee_note.id, { ...fee.values, "body.7": "Second note" });
    const before = await messageCount();
    await refused(() => template(nikhil, priyaChat, all.fee_note.id, { "body.1": "Boss", "body.7": "x" }), "BLANK_LOCKED", "a forged value for a locked blank is refused");
    await refused(() => template(nikhil, priyaChat, all.fee_note.id, { "body.2": "1", "body.7": "x" }), "BLANK_LOCKED", "also for the fee");
    await refused(() => template(nikhil, priyaChat, all.fee_note.id, { "body.7": "  " }), "FIELDS_REQUIRED", "the open blank must be filled");
    await refused(() => template(nikhil, priyaChat, all.plain_note.id, { "body.1": "Priya" }), "TEMPLATE_NOT_SET_UP", "a template that needs set-up can't be sent, whatever the request carries");
    equal(await messageCount(), before, "and none of these left a message behind");
    const byAdmin = await template(admin, priyaChat, all.fee_note.id, { "body.7": "From the office." });
    ok((await message(byAdmin.messageId)).body.includes("Your counsellor is Nikhil Owner. Sent by Asha Admin of"), "the sender is whoever sends; the owner stays the lead's owner");

    // A lead with nothing in a locked field: the fallback, or no send when there is none.
    const gitaChat = await chatOn(nikhil, gita.id);
    const fallback = await template(nikhil, gitaChat, all.fee_note.id, { "body.7": "See you." });
    ok((await message(fallback.messageId)).body.includes("your fee of 20,000 for your course is due"), "an empty field is replaced by its fallback text");
    const raviChat = await chatOn(nikhil, ravi.id);
    equal((await form(nikhil, first.id, ravi.id)).templates.find((row) => row.name === "fee_note")!.values["body.2"], "", "no fee on this lead and no fallback: the blank shows empty");
    await refused(() => template(nikhil, raviChat, all.fee_note.id, { "body.7": "x" }), "BLANK_EMPTY", "and the template can't be sent to that lead");
    await refused(() => template(nikhil, raviChat, all.fee_note.id, { "body.2": "typed instead", "body.7": "x" }), "BLANK_LOCKED", "nor by typing into the locked blank");

    // ---- A hidden field is never shown through a locked blank ----------------------------------------------------
    const hariForm = await form(hema, first.id, hari.id);
    const hidden = hariForm.templates.find((row) => row.name === "fee_note")!;
    equal([hidden.values["body.2"], hidden.blanks.find((blank) => blank.key === "body.2"), hidden.values["body.1"]], [MASKED_VALUE, { key: "body.2", editable: false, masked: true }, "Hari"], "a locked blank from a field hidden from this person shows a placeholder");
    ok(!JSON.stringify(hariForm).includes("30,000") && !hariForm.insertable.some((item) => item.source === "lead.fee_due"), "the hidden value is nowhere in the answer, and can't be inserted either");
    const hariChat = await chatOn(hema, hari.id);
    await refused(() => template(hema, hariChat, all.fee_note.id, { "body.2": "30,000", "body.7": "x" }), "BLANK_LOCKED", "a right guess is refused like a wrong one, so nothing can be found by trying");
    await refused(() => template(hema, hariChat, all.fee_note.id, { "body.2": "31,000", "body.7": "x" }), "BLANK_LOCKED", "a wrong guess too");
    const masked = await template(hema, hariChat, all.fee_note.id, { "body.2": MASKED_VALUE, "body.7": "Thank you." });
    ok((await message(masked.messageId)).body.includes("your fee of 30,000 for"), "the customer still gets the real value");

    // ---- A template from before locks keeps working as it did, until an admin saves it ------------------------------
    const oldForm = (await form(nikhil, first.id, priya.id)).templates.find((row) => row.name === "old_note")!;
    equal([oldForm.values, oldForm.blanks.map((blank) => blank.editable), oldForm.setupNeeded], [{ "body.1": "Priya", "body.2": "" }, [true, true], false], "old set-up: the matched blank is filled and changeable, the other one is typed");
    const oldSent = await template(nikhil, priyaChat, all.old_note.id, { "body.1": "Priya ji", "body.2": "Nikhil" });
    equal((await message(oldSent.messageId)).body, "Hi Priya ji, this is Nikhil.", "and both go out as typed, as before the release");
    equal((await as(admin, () => updateTemplate(admin, all.old_note.id, { variables: { "body.1": { source: "lead.firstName", editable: false }, "body.2": { source: "sender.firstName", editable: false } } }))).setup, "READY", "saved in the new screen");
    await refused(() => template(nikhil, priyaChat, all.old_note.id, { "body.1": "Priya ji", "body.2": "Nikhil" }), "BLANK_LOCKED", "from then on its blanks are locked");
    equal((await message((await template(nikhil, priyaChat, all.old_note.id, {})).messageId)).body, "Hi Priya, this is Nikhil.", "and are filled by the CRM");

    // ---- Which opportunity (W13) ---------------------------------------------------------------------------------
    const opp = (result: Awaited<ReturnType<typeof form>>) => result.templates.find((row) => row.name === "opp_note")!;
    const one = await form(nikhil, first.id, priya.id);
    equal([opp(one).values, one.opportunities.map((item) => item.name), one.opportunityId, one.chooseOpportunity], [{ "body.1": "MBA 2027", "body.2": "soon" }, ["MBA 2027"], mba, false], "one open opportunity: it is used (a closed one doesn't count); its empty custom field takes the fallback");
    const none = await form(nikhil, first.id, ravi.id);
    equal([opp(none).values, none.opportunities, none.chooseOpportunity], [{ "body.1": "", "body.2": "soon" }, [], false], "no opportunity: the fallback text, or an empty blank");
    await refused(() => template(nikhil, raviChat, all.opp_note.id, {}), "BLANK_EMPTY", "which can't be sent");
    const several = await form(nikhil, first.id, meena.id);
    equal([opp(several).values["body.1"], several.opportunities.map((item) => item.name), several.opportunityId, several.chooseOpportunity], ["", ["MSc Data", "MA English"], null, true], "several open opportunities: the sender has to choose, the one changed last comes first");
    const meenaChat = await chatOn(nikhil, meena.id);
    await refused(() => template(nikhil, meenaChat, all.opp_note.id, {}), "OPPORTUNITY_REQUIRED", "nothing is sent before the choice");
    equal(opp(await form(nikhil, first.id, meena.id, msc)).values, { "body.1": "MSc Data", "body.2": "July" }, "the preview follows the choice, custom field included");
    const chosen = await template(nikhil, meenaChat, all.opp_note.id, {}, ma);
    equal([(await message(chosen.messageId)).body, (await message(chosen.messageId)).snapshot.opportunityId], ["About MA English, batch soon.", ma], "and the message is about the chosen one");
    await refused(() => template(nikhil, meenaChat, all.opp_note.id, {}, mba), "OPPORTUNITY_NOT_FOUND", "another lead's opportunity can't be chosen");
    equal(opp(await form(nikhil, first.id, priya.id, oldBba)).values["body.1"], "Old BBA", "opened from a closed opportunity's own page, that opportunity is used");
    // Record access: Nikhil sees one of Tara's two open opportunities; the admin sees both.
    const scoped = await form(nikhil, first.id, tara.id);
    equal([scoped.opportunities.map((item) => item.name), scoped.chooseOpportunity, opp(scoped).values["body.1"]], [["BCom"], false, "BCom"], "only opportunities the sender may open are offered or used");
    equal([(await form(admin, first.id, tara.id)).chooseOpportunity, (await form(admin, first.id, tara.id)).opportunities.length], [true, 2], "someone who may open both has to choose");
    const closedOff = await form(nora, first.id, priya.id);
    equal([closedOff.opportunities, opp(closedOff).values, closedOff.insertable.some((item) => item.source.startsWith("opportunity."))], [[], { "body.1": "", "body.2": "soon" }, false], "someone whose role doesn't reach opportunities gets none: the fallback text, and nothing to insert");
    await refused(() => form(nora, first.id, priya.id, mba), "OPPORTUNITY_NOT_FOUND", "also when the request names one");
    const taraChat = await chatOn(nikhil, tara.id);
    await refused(() => template(nikhil, taraChat, all.opp_note.id, {}, ba), "OPPORTUNITY_NOT_FOUND", "an opportunity the sender may not open can't be used by its id");

    // An automation: on an opportunity it uses that one; on a lead, the open one changed most recently.
    const stepData = { templateId: all.opp_note.id, variables: { "body.1": { source: "opportunity.title", fallback: "your course" }, "body.2": { source: "sender.name" } }, anyTime: true };
    const stepSend = (leadId: string, opportunityId: string | null, data: Record<string, unknown> = stepData) => as(admin, () => inTenant(admin, (tx) => sendTemplateStep(tx, { tenantId, leadId, opportunityId, data, idempotencyKey: `step:${randomUUID()}` })));
    const lastBody = async (leadId: string) => (await q(`select m.body from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where c."leadId" = $1 order by m."createdAt" desc, m.id desc limit 1`, [leadId]))[0]?.body;
    equal([await stepSend(meena.id, ma), await lastBody(meena.id)], [{ sent: true, template: "opp_note" }, "About MA English, batch Nikhil Owner."], "an automation on an opportunity reads that opportunity; with nobody sending, the sender is the lead's owner");
    equal([await stepSend(meena.id, null), await lastBody(meena.id)], [{ sent: true, template: "opp_note" }, "About MSc Data, batch Nikhil Owner."], "on a lead: the open opportunity changed most recently");
    equal([await stepSend(tara.id, null), await lastBody(tara.id)], [{ sent: true, template: "opp_note" }, "About BA History, batch Nikhil Owner."], "an automation is not held to one person's record access");
    equal([await stepSend(gita.id, null), await lastBody(gita.id)], [{ sent: true, template: "opp_note" }, "About your course, batch Nikhil Owner."], "no opportunity: the step's fallback text");

    // ---- A campaign uses the defaults (W12, W13) ------------------------------------------------------------------
    const list = async (name: string, leads: Array<{ id: string }>) => {
      const id = randomUUID();
      await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, $3, 'STATIC', true, $4, now())`, [id, tenantId, name, admin.id]);
      await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") select gen_random_uuid(), $1, $2::uuid, id, $3, now() from unnest($4::text[]) as id`, [tenantId, id, admin.id, leads.map((item) => item.id)]);
      return id;
    };
    const route = (templateId: string, numberId: string = first.id) => ({ whatsapp: { numberId, templateId } });
    const draft = (name: string, templateId: string, listId: string, numberId: string = first.id, more: Record<string, unknown> = {}) =>
      ({ name, channel: "WHATSAPP" as const, audienceType: "LEAD_LIST" as const, audienceConfig: { leadListId: listId }, fallbackConfig: route(templateId, numberId), quietHours: { enabled: false }, throttlePerMinute: 600, ...more });
    const save = (input: Record<string, unknown>) => as(admin, () => upsertMarketingCampaignForTenant(admin, input as any)) as Promise<any>;
    const approve = (id: string) => as(admin, () => updateMarketingCampaignStatusForTenant(admin, id, "APPROVED"));
    const launch = (id: string) => as(admin, () => launchMarketingCampaignForTenant(admin, id)) as Promise<any>;
    const preview = (campaign: any) => as(admin, () => previewMarketingCampaignAudienceForTenant(admin, campaign)) as Promise<any>;
    const campaignRow = async (id: string) => (await q(`select status, "launchState" as state from "MarketingCampaign" where id = $1`, [id]))[0];
    const campaignBodies = async (id: string) => Object.fromEntries((await q(`select c."leadId", m.body from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where m."tenantId" = $1 and m."templateSnapshot" -> 'campaign' ->> 'id' = $2`, [tenantId, id])).map((row) => [row.leadId, row.body]));
    const tick = async () => {
      await q(`update "MarketingCampaign" set "launchState" = "launchState" || '{"leaseUntil": null}'::jsonb where "tenantId" = $1 and "launchState" is not null`, [tenantId]);
      await processDueCampaignLaunches(50, 30_000);
    };
    const options = await as(admin, () => whatsAppCampaignOptions(admin));
    const optionOf = (name: string) => (options.templates as any[]).find((row) => row.name === name);
    equal([optionOf("fee_note").fields.map((item: any) => item.from).slice(1, 4), optionOf("fee_note").fields.at(-1).from, optionOf("opp_note").fields.map((item: any) => item.from), optionOf("opp_note").numberIds],
      [["Lead's first name, or \"there\" when that is empty", "Fee due", "Opportunity's name, or \"your course\" when that is empty"], null, ["Opportunity's name", "Batch, or \"soon\" when that is empty"], null], "the campaign form says what fills each blank, with its fallback; a blank left to the sender has no default");
    const audience = await list("Opportunity people", [priya, meena, ravi, tara]);
    await refused(() => save(draft("Fees", all.fee_note.id, audience)).then((saved) => approve(saved.id).then(() => launch(saved.id))), "WHATSAPP_CAMPAIGN_BLANKS", "a campaign can't use a template with a blank that has no default: nobody is there to type it");
    const drive = await save(draft("Admissions drive", all.opp_note.id, audience));
    const check = (await preview(drive)).whatsapp;
    equal([check.check.willGet, check.check.leftOut.map((item: any) => [item.reason, item.count]), check.problems], [3, [["EMPTY_BLANK", 1]], []], "the check before launch: three get it, the lead without an opportunity is left out");
    await approve(drive.id);
    equal((await launch(drive.id)).queued, 3, "launched");
    equal(await campaignBodies(drive.id), { [priya.id]: "About MBA 2027, batch soon.", [meena.id]: "About MSc Data, batch July.", [tara.id]: "About BA History, batch soon." }, "each lead's message reads its open opportunity changed most recently");
    await sendDueMessages();

    // ---- Templates per number (W14) -----------------------------------------------------------------------------
    // Saved while the template was still on every number: a campaign and an automation on the second number.
    const stale = await save(draft("Saved earlier", all.opp_note.id, audience, second.id));
    await approve(stale.id);
    const step = (data: Record<string, unknown>) => ({ name: `WhatsApp ${randomUUID()}`, trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "t", data: { type: "trigger", label: "Trigger" } }, { id: "w", data: { type: "send_whatsapp_template", label: "Send", ...data } }], edges: [{ id: "1", source: "t", target: "w" }] } });
    const earlier = await as(admin, () => createAutomationForTenant(admin, step({ ...stepData, numberId: second.id }))) as any;
    const slow = await save(draft("Slow one", all.opp_note.id, await list("Two more", [priya, meena]), first.id, { throttlePerMinute: 1, name: "Slow one" }));

    await refused(() => as(admin, () => updateTemplate(admin, all.opp_note.id, { numberIds: [randomUUID()] })), "NUMBERS_INVALID", "a template can only be limited to numbers of its own account");
    equal((await as(admin, () => updateTemplate(admin, all.opp_note.id, { numberIds: [first.id] }))).numberIds, [first.id], "\"Use on these numbers\": the first number only");
    equal([(await page({ numberId: second.id })).templates.map((row) => row.name).includes("opp_note"), (await page({ numberId: first.id })).templates.map((row) => row.name).includes("opp_note"), (await page({ numberId: second.id })).total], [false, true, 5], "the settings list can be filtered by number");
    equal([(await form(nikhil, second.id, priya.id)).templates.some((row) => row.name === "opp_note"), (await form(nikhil, first.id, priya.id)).templates.some((row) => row.name === "opp_note")], [false, true], "the chat offers it only on the first number");
    const priyaSecond = await chatOn(nikhil, priya.id, second.id);
    equal(await numberOf(priyaSecond), second.id, "a chat on the second number");
    await refused(() => template(nikhil, priyaSecond, all.opp_note.id, {}), "TEMPLATE_NOT_ON_NUMBER", "and the server refuses it on the second number");
    ok((await template(nikhil, priyaSecond, all.fee_note.id, { "body.7": "From the sales line." })).messageId, "another template still goes from there");
    ok((await template(nikhil, priyaChat, all.opp_note.id, {})).messageId, "and this one still goes from the first");

    equal(((await as(admin, () => whatsAppCampaignOptions(admin))).templates as any[]).find((row) => row.name === "opp_note").numberIds, [first.id], "the campaign form is told which numbers a template may use");
    await refused(() => save(draft("Wrong number", all.opp_note.id, audience, second.id)), "WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER", "a campaign can't be saved with a pair that isn't allowed");
    ok((await preview(stale)).whatsapp.problems.some((problem: string) => /may not be sent from this number/.test(problem)), "a campaign saved earlier with that pair says so in its check");
    await refused(() => launch(stale.id), "WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER", "and can't be launched");
    // A campaign that is already running when its template is taken off its number: it stops and says why.
    await approve(slow.id);
    equal((await launch(slow.id)).queued, 1, "a slow campaign is running, one message waiting");
    await as(admin, () => updateTemplate(admin, all.opp_note.id, { numberIds: [second.id] }));
    await tick();
    const held = await campaignRow(slow.id);
    equal([held.status, held.state?.hold?.reason], ["PAUSED", "TEMPLATE_NOT_ON_NUMBER"], "a running campaign whose template is taken off its number pauses with that reason");
    ok((await q(`select count(*)::int as c from "Notification" where "tenantId" = $1 and data ->> 'event' = 'WHATSAPP_CAMPAIGN_HELD' and data ->> 'reason' = 'TEMPLATE_NOT_ON_NUMBER'`, [tenantId]))[0].c >= 1, "and the admins are told");
    await as(admin, () => updateTemplate(admin, all.opp_note.id, { numberIds: [first.id] }));

    await refused(() => as(admin, () => createAutomationForTenant(admin, step({ ...stepData, numberId: second.id }))), "AUTOMATION_WHATSAPP_STEP_INVALID:TEMPLATE_NOT_ON_NUMBER", "an automation can't go live with a pair that isn't allowed");
    ok(((await as(admin, () => createAutomationForTenant(admin, step({ ...stepData, numberId: first.id })))) as any).id, "it can with an allowed number");
    const laterLead = await lead("Later Lead", nikhil.id);
    await as(admin, () => runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", laterLead.id, { id: laterLead.id }));
    const execution = (await q(`select status, "executionLog" as log from "AutomationExecution" where "automationId" = $1 and "entityId" = $2 order by "startedAt" desc limit 1`, [earlier.id, laterLead.id]))[0];
    equal([execution?.status, execution?.log?.steps?.find((item: any) => item.node === "w")?.result], ["COMPLETED", "Not sent: This template may not be sent from this number. Choose another template, or ask a workspace admin."], "an automation saved earlier with that pair says why it sent nothing, and the run carries on");
    equal(await stepSend(gita.id, null, { ...stepData, numberId: second.id }), { sent: false, reason: "This template may not be sent from this number. Choose another template, or ask a workspace admin." }, "the step's own answer");
    await q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);

    // From a number: several templates at once.
    const onSecond = async () => (await as(admin, () => numberTemplates(admin, second.id))).templates.filter((row) => row.onNumber).map((row) => row.name);
    equal(await onSecond(), ["fee_note", "offer", "old_note", "plain_note", "poster"], "the second number's templates: all but the limited one");
    equal(await as(admin, () => setNumberTemplates(admin, second.id, { templateIds: [all.fee_note.id, all.opp_note.id] })), { added: 1, removed: 4 }, "assigned and removed in one go");
    all = await byName();
    equal([await onSecond(), all.opp_note.numberIds, all.offer.numberIds, all.fee_note.numberIds], [["fee_note", "opp_note"], null, [first.id], null], "a template back on every number is \"every number\" again; a removed one keeps the others");
    equal((await form(nikhil, second.id, priya.id)).templates.map((row) => row.name), ["fee_note", "opp_note"], "and the chat on that number follows");
    await refused(() => as(admin, () => setNumberTemplates(admin, second.id, { templateIds: [randomUUID()] })), "TEMPLATE_UNAVAILABLE", "only templates of the number's account");
    await refused(() => as(nikhil, () => setNumberTemplates(nikhil, second.id, { templateIds: [] })), "NOT_ALLOWED", "only an admin assigns templates");

    // ---- Numbers per team (W16) ---------------------------------------------------------------------------------
    // Sunil wrote to the second number before it was limited: Sara's own lead has a chat there.
    const sign = (raw: Buffer) => `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;
    const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: SECOND_ID },
      contacts: [{ profile: { name: "Sunil" }, wa_id: sunil.phone.replace("+", "") }], messages: [{ id: `wamid.tsin.${n}.1`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Is the hostel open?" }, from: sunil.phone.replace("+", "") }] } }] }] }));
    const received = await receiveWebhook(connection.id, raw, sign(raw));
    assert.equal(received.result, "STORED");
    if (received.result === "STORED") await processWebhookEvents({ eventId: received.eventId });
    const sunilChat = (await q(`select id from "WhatsAppConversation" where "tenantId" = $1 and "leadId" = $2 and "numberId" = $3`, [tenantId, sunil.id, second.id]))[0]?.id as string;
    ok(sunilChat, "a customer's message opened a chat on the second number");

    await refused(() => as(admin, () => updateNumber(admin, second.id, { teamIds: [otherTeam] })), "TEAM_NOT_FOUND", "a number can't be limited to another workspace's team");
    await refused(() => as(nikhil, () => updateNumber(nikhil, second.id, { teamIds: [sales] })), "NOT_ALLOWED", "only an admin limits a number");
    await refused(() => as(admin, () => updateNumber(admin, second.id, { teamIds: [sales], defaultForTeamIds: [support] })), "TEAM_DEFAULT_NOT_ALLOWED", "a team's default number must be one the team may use");
    equal(await as(admin, () => updateNumber(admin, second.id, { teamIds: [sales] })), { id: second.id, teamIds: [sales], defaultForTeamIds: [] }, "the second number is limited to Sales");
    const numbersOf = async (user: any) => (await as(user, () => unreadChats(user))).numbers.map((number: any) => number.id);
    equal([await numbersOf(nikhil), await numbersOf(sara), await numbersOf(lona), await numbersOf(admin)], [[first.id, second.id], [first.id], [first.id], [first.id, second.id]], "the chat offers a limited number only to its teams and to admins");
    equal([(await as(sara, () => inboxOptions(sara))).sendFrom.map((number) => number.id), (await as(nikhil, () => inboxOptions(nikhil))).sendFrom.map((number) => number.id), (await as(sara, () => inboxOptions(sara))).numbers.length],
      [[first.id], [first.id, second.id], 2], "so does the inbox; its filter by number still lists both");
    equal([(await as(builder, () => listTemplatesForAutomations(builder))).numbers.map((number) => number.id), (await as(admin, () => listTemplatesForAutomations(admin))).numbers.length], [[first.id], 2], "and the automation step, for someone who isn't an admin");

    await refused(() => as(builder, () => createAutomationForTenant(builder, step({ ...stepData, numberId: second.id }))), "AUTOMATION_PUBLISH_FORBIDDEN", "and only an admin can put an automation live, so a number in a step is always an admin's choice when it runs");

    const saraLead = await lead("Sana Support", sara.id);
    await refused(() => chatOn(sara, saraLead.id, second.id), "NUMBER_NOT_FOR_TEAM", "another team's person can't start a chat from it, whatever the request names");
    await refused(() => chatOn(lona, lalit.id, second.id), "NUMBER_NOT_FOR_TEAM", "nor someone without a team");
    equal(await numberOf(await chatOn(sara, saraLead.id)), first.id, "she starts from the workspace's number instead");
    equal(await numberOf(await chatOn(admin, saraLead.id, second.id)), second.id, "an admin can start from any number");
    const nikhilLead = await lead("Nitin Sales", nikhil.id);
    equal(await numberOf(await chatOn(nikhil, nikhilLead.id, second.id)), second.id, "and so can the number's own team");
    // Reading and answering a chat that exists follows the lead, not the team.
    equal(await chatOn(sara, sunil.id, second.id), sunilChat, "her own lead's chat on that number still opens");
    const read = await as(sara, () => getChat(sara, sunilChat));
    equal([read.chat.number.id, read.messages.map((item) => item.body), read.canText, read.canTemplate], [second.id, ["Is the hostel open?"], true, true], "she reads it");
    ok((await as(sara, () => sendChatMessage(sara, sunilChat, { kind: "TEXT", body: "Yes, from Monday.", idempotencyKey: randomUUID() }))).messageId, "answers it");
    ok((await template(sara, sunilChat, all.fee_note.id, { "body.7": "See the fee note." })).messageId, "and sends a template in it");
    equal((await form(sara, second.id, sunil.id)).templates.map((row) => row.name), ["fee_note", "opp_note"], "with that number's templates");

    // Each team's default number for new chats.
    equal(await as(admin, () => updateNumber(admin, second.id, { defaultForTeamIds: [sales] })), { id: second.id, teamIds: [sales], defaultForTeamIds: [sales] }, "Sales starts new chats from the second number");
    const fresh = async (owner: any) => numberOf(await chatOn(owner, (await lead(`Fresh ${order++}`, owner.id)).id));
    equal([await fresh(nikhil), await fresh(sara), await fresh(lona), await fresh(admin)], [second.id, first.id, first.id, first.id], "a new chat starts from the team's default; without one, or without a team, from the workspace's");
    equal((await numbersOf(nikhil))[0], second.id, "and the team's default is the first choice in the chat");
    equal(await as(admin, () => updateNumber(admin, first.id, { defaultForTeamIds: [sales, support] })), { id: first.id, teamIds: null, defaultForTeamIds: [sales, support] }, "a team has one default: naming it on another number moves it");
    settings = await as(admin, () => getWhatsAppSettings(admin));
    equal(settings.connections[0].numbers.map((number: any) => [number.teamIds, number.defaultForTeamIds]), [[null, [sales, support]], [[sales], []]], "as the settings show");
    equal(await fresh(nikhil), first.id, "and Sales starts from the first number again");
    await as(admin, () => updateNumber(admin, second.id, { defaultForTeamIds: [sales] }));
    equal((await as(admin, () => updateNumber(admin, second.id, { teamIds: [support] }))).defaultForTeamIds, [], "a team that may no longer use a number stops having it as its default");
    await as(admin, () => updateNumber(admin, second.id, { teamIds: [sales], defaultForTeamIds: [sales] }));
    // The workspace's default limited to a team: the others start from the first number they may use.
    await as(admin, () => updateNumber(admin, first.id, { teamIds: [support], defaultForTeamIds: [] }));
    equal([await fresh(nikhil), await fresh(sara)], [second.id, first.id], "with the workspace's default limited to Support, Sales still has its own");
    await refused(() => fresh(lona), "NUMBER_NOT_FOR_TEAM", "and someone no number is open to is told so");
    await as(admin, () => updateNumber(admin, first.id, { teamIds: null }));
    // An automation's new chat starts from the workspace's default number: a team's default is for the chats
    // people start (owner, 26 Dec 2026). With a number chosen in the step, from that number.
    const autoLead = await lead("Auto Lead", nikhil.id);
    await opportunity(autoLead.id, "Diploma", nikhil.id);
    equal([await stepSend(autoLead.id, null), await numberOf((await q(`select id from "WhatsAppConversation" where "leadId" = $1`, [autoLead.id]))[0].id)], [{ sent: true, template: "opp_note" }, first.id], "an automation's first message goes from the workspace's default number, not the owner's team's");
    // A partner login keeps its own rule (W7): not held to teams.
    await as(admin, () => updateWhatsAppSettings(admin, { partnerAccess: true }));
    equal(await numberOf(await chatOn(pooja, paru.id, second.id)), second.id, "a partner login is not held to teams");
    ok((await q(`select count(*)::int as c from "AuditLog" where "tenantId" = $1 and "entityType" = 'WHATSAPP_NUMBER'`, [tenantId]))[0].c >= 8, "every change to a number is in the audit log");

    // ---- Another workspace -------------------------------------------------------------------------------------------
    await refused(() => as(otherAdmin, () => updateTemplate(otherAdmin, all.fee_note.id, { variables: {} })), "TEMPLATE_UNAVAILABLE", "another workspace can't change this one's template");
    await refused(() => as(otherAdmin, () => updateNumber(otherAdmin, second.id, { teamIds: null })), "NOT_FOUND", "nor its number");
    await refused(() => as(otherAdmin, () => setNumberTemplates(otherAdmin, second.id, { templateIds: [] })), "NOT_FOUND", "nor a number's templates");
    await refused(() => as(otherAdmin, () => numberTemplates(otherAdmin, second.id)), "NOT_FOUND", "nor read them");
    equal([(await as(otherAdmin, () => listTemplatesPage(otherAdmin, { page: 1 }))).total, (await as(otherAdmin, () => getWhatsAppSettings(otherAdmin))).teams.map((item: any) => item.name)], [0, ["Elsewhere"]], "it sees only its own templates and teams");
    const others = await q(`select (select count(*) from "WhatsAppMessage" where "tenantId" = $1)::int as messages, (select count(*) from "WhatsAppTemplate" where "tenantId" = $1)::int as templates,
      (select count(*) from "WhatsAppNumber" where "tenantId" = $1)::int as numbers, (select count(*) from "AuditLog" where "tenantId" = $1)::int as audits`, [otherTenantId]);
    equal(others[0], { messages: 0, templates: 0, numbers: 0, audits: 0 }, "the other workspace is untouched");

    console.log(`WhatsApp template set-up smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    await removeWorkspaces(q, [tenantId, otherTenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
