/**
 * Local-only real-database check of every WhatsApp template type (owner decision W15,
 * docs/crm/WHATSAPP_DESIGN.md): a picture, video, file or place on top, a coupon code, a limited-time
 * offer, a form button and cards to swipe, each read from Meta, set up, and sent from the chat, a campaign
 * and an automation; a heading's file uploaded to Meta once and used again; a login code sent only by an
 * automation and never kept in clear; catalogue templates never sendable; a template limited to one
 * number refused on another; a second workspace left untouched. Meta is a stand-in: no real provider is
 * called.
 *
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 *   tsx scripts/whatsapp-template-types-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createAutomationForTenant, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { launchMarketingCampaignForTenant, processDueCampaignLaunches, previewMarketingCampaignAudienceForTenant, updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant } from "../src/lib/server/marketing-communications";
import { whatsAppCampaignOptions } from "../src/lib/server/marketing-whatsapp";
import { inTenant } from "../src/lib/server/whatsapp/access";
import { listTemplatesForAutomations, sendTemplateStep } from "../src/lib/server/whatsapp/automation";
import { createMetaConnection, getWhatsAppSettings } from "../src/lib/server/whatsapp/connections";
import { getChat, openLeadChat } from "../src/lib/server/whatsapp/conversations";
import { readChatFile } from "../src/lib/server/whatsapp/files";
import { processWebhookEvents, receiveWebhook } from "../src/lib/server/whatsapp/inbound";
import { sendChatMessage, sendDueMessages } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { readTemplateFile } from "../src/lib/server/whatsapp/template-files";
import { chatTemplateForm, listTemplatesForAdmin, listTemplatesPage, saveTemplateFile, syncTemplates, updateTemplate } from "../src/lib/server/whatsapp/templates";
import { loadTimelineMessages, timelineEntry } from "../src/lib/server/whatsapp/timeline";
import { CATALOGUE_REASON, FLOW_DATA_REASON, LOGIN_CODE_REASON } from "../src/lib/whatsapp/templates";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
// Built here, never written out as one value.
const TOKEN = "stand-in access token for the template types smoke".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the template types smoke".replace(/ /g, "-");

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
  const WABA = `48${n}`, PHONE_ID = `58${n}`, SECOND_ID = `68${n}`;

  // ---- Files of each kind, by their first bytes ---------------------------------------------------------
  const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 2)]);
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(300, 3)]);
  const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(150, 4)]);
  const fileOf = (name: string, bytes: Buffer) => new File([new Uint8Array(bytes)], name);

  // ---- Meta's stand-in ------------------------------------------------------------------------------
  type Sent = { to?: string; type: string; template?: any; biz_opaque_callback_data: string };
  const sent: Sent[] = [];
  const uploads: Array<{ number: string; type: string; name: string; id: string }> = [];
  /** Ids the stand-in no longer takes, as Meta does with an upload it has dropped. */
  const dropped = new Set<string>();
  /** The next message gets an answer that isn't Meta's own (a server in between): Meta may have taken it. */
  let unclear = false;
  let counter = 0;
  const card = (text: string) => ({ components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Tell me more" }, { type: "URL", text: "See it", url: "https://example.com/c/{{1}}" }] }] });
  const base = { language: "en", status: "APPROVED" };
  const templates = [
    { id: "1", name: "picture_note", category: "MARKETING", ...base, components: [{ type: "HEADER", format: "IMAGE", example: { header_handle: ["https://scontent.whatsapp.net/v/x"] } }, { type: "BODY", text: "Hi {{1}}, our open day is on Saturday." }] },
    { id: "2", name: "video_note", category: "MARKETING", ...base, components: [{ type: "HEADER", format: "VIDEO" }, { type: "BODY", text: "A tour of the campus for you, {{1}}." }] },
    { id: "3", name: "file_note", category: "UTILITY", ...base, components: [{ type: "HEADER", format: "DOCUMENT" }, { type: "BODY", text: "Your fee receipt is attached." }] },
    { id: "4", name: "place_note", category: "UTILITY", ...base, components: [{ type: "HEADER", format: "LOCATION" }, { type: "BODY", text: "This is where your interview is." }] },
    { id: "5", name: "coupon_note", category: "MARKETING", ...base, components: [{ type: "BODY", text: "A gift for you, {{1}}." }, { type: "BUTTONS", buttons: [{ type: "COPY_CODE", example: "WINTER25" }, { type: "QUICK_REPLY", text: "Not now" }] }] },
    { id: "6", name: "offer_note", category: "MARKETING", ...base, components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Early fee offer for {{1}}." }, { type: "LIMITED_TIME_OFFER", limited_time_offer: { text: "Ends soon", has_expiration: true } },
      { type: "BUTTONS", buttons: [{ type: "COPY_CODE", example: "EARLY10" }, { type: "URL", text: "Pay now", url: "https://example.com/pay?ref={{1}}" }] }] },
    { id: "7", name: "form_note", category: "UTILITY", ...base, components: [{ type: "BODY", text: "Tell us about yourself." }, { type: "BUTTONS", buttons: [{ type: "FLOW", text: "Open the form", flow_id: "777", flow_action: "navigate", navigate_screen: "START" }] }] },
    { id: "8", name: "form_with_data", category: "UTILITY", ...base, components: [{ type: "BODY", text: "Book a slot." }, { type: "BUTTONS", buttons: [{ type: "FLOW", text: "Book", flow_id: "778", flow_action: "data_exchange" }] }] },
    { id: "9", name: "cards_note", category: "MARKETING", ...base, components: [{ type: "BODY", text: "Courses for you, {{1}}." }, { type: "CAROUSEL", cards: [card("MBA, starts {{1}}."), card("BBA, starts {{1}}.")] }] },
    { id: "10", name: "login_code", category: "AUTHENTICATION", ...base, components: [{ type: "BODY", text: "*{{1}}* is your verification code. For your security, do not share this code.", add_security_recommendation: true }, { type: "FOOTER", text: "This code expires in 5 minutes.", code_expiration_minutes: 5 },
      { type: "BUTTONS", buttons: [{ type: "URL", text: "Copy code", url: "https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp{{1}}" }] }] },
    { id: "11", name: "catalogue_note", category: "MARKETING", ...base, components: [{ type: "BODY", text: "See our books." }, { type: "BUTTONS", buttons: [{ type: "CATALOG", text: "View catalog" }] }] },
    { id: "12", name: "products_note", category: "MARKETING", ...base, components: [{ type: "HEADER", format: "TEXT", text: "Our picks" }, { type: "BODY", text: "Chosen for you." }, { type: "BUTTONS", buttons: [{ type: "MPM", text: "View items" }] }] },
    { id: "13", name: "something_new", category: "UTILITY", ...base, components: [{ type: "BODY", text: "A new kind." }, { type: "CALL_PERMISSION_REQUEST" }] },
  ];
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const target = new URL(url);
    assert.equal(`${target.protocol}//${target.host}`, "https://graph.facebook.com");
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    const path = target.pathname.replace("/v26.0/", "");
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 49040", verified_name: "Types School", quality_rating: "GREEN" }, { id: SECOND_ID, display_phone_number: "+91 80311 49041", verified_name: "Types School Sales" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates")) return reply(200, { data: templates });
    if (path.endsWith("/media") && init.method === "POST") {
      const form = init.body as FormData;
      const id = `media-${n}-${++counter}`;
      uploads.push({ number: path.split("/")[0], type: String(form.get("type")), name: (form.get("file") as File).name, id });
      return reply(200, { id });
    }
    if (path.endsWith("/messages")) {
      const body = JSON.parse(init.body as string);
      const text = JSON.stringify(body);
      assert.ok(!text.includes("crm-file:"), "a file is never sent to Meta by the CRM's own stand-in name");
      if ([...dropped].some((id) => text.includes(`"${id}"`))) return reply(400, { error: { code: 131053, message: "Media upload error" } });
      sent.push(body);
      if (unclear) { unclear = false; return { status: 408, ok: false, text: "<html>Request timeout</html>" }; }
      return reply(200, { messages: [{ id: `wamid.tt.${n}.${++counter}` }], contacts: [{ input: body.to }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  });

  try {
    // ---- Workspaces and people --------------------------------------------------------------------------
    const objects: Record<string, string> = {};
    for (const [id, name] of [[tenantId, "Template types smoke school"], [otherTenantId, "Template types smoke other"]]) {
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
        [id, tenant, `wtt.${id.slice(0, 8)}@smoke.invalid`, name, roleId, 100 - ++order]);
      return (await getCurrentUserById(id)) as any;
    };
    const writer = { recordAccess: "OWN", modules: { leads: "write", opportunities: "write" } };
    const admin = await person(tenantId, "Asha Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const nikhil = await person(tenantId, "Nikhil Owner", writer);
    const sara = await person(tenantId, "Sara Other", writer);
    const otherAdmin = await person(otherTenantId, "Omar Other", { recordAccess: "ALL", modules: { admin: "full" } });
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, run);

    const field = async (key: string, label: string) => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, 'TEXT', true, true, now())`, [id, tenantId, objects.lead, key, label]);
      return id;
    };
    const codeField = await field("login_code", "Login code"), couponField = await field("coupon", "Coupon");
    const custom = (fieldId: string, recordId: string, value: string) =>
      q(`insert into "CustomFieldValue" (id, "tenantId", "objectType", "fieldDefinitionId", "recordId", "valueString", "updatedAt") values ($1, $2, 'LEAD', $3, $4, $5, now())`, [randomUUID(), tenantId, fieldId, recordId, value]);
    let national = 6200000000 + ((process.pid % 8999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string, more: { code?: string; coupon?: string } = {}) => {
      const id = randomUUID(), phone = `+91${++national}`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`, [id, tenantId, objects.lead, name, phone, phone.slice(3), ownerId]);
      if (more.code) await custom(codeField, id, more.code);
      if (more.coupon) await custom(couponField, id, more.coupon);
      return { id, phone, name };
    };
    // A login code nobody would write by chance, so finding it anywhere is a finding.
    const CODE = `Q7${n.slice(-6)}Z`;
    const priya = await lead("Priya Sharma", nikhil.id, { code: CODE, coupon: "PRIYA10" });
    const ravi = await lead("Ravi Kumar", nikhil.id, { coupon: "RAVI10" });
    const gita = await lead("Gita Nair", nikhil.id, { coupon: "X".repeat(21) });
    const meena = await lead("Meena Iyer", nikhil.id, { code: "1234567890123456" });
    const tara = await lead("Tara Bose", nikhil.id);

    // ---- Reading every type from Meta: what Settings shows ---------------------------------------------------
    const connection = await as(admin, () => createMetaConnection(admin, { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET }));
    const [first, second] = ((await as(admin, () => getWhatsAppSettings(admin))) as any).connections[0].numbers as any[];
    equal(await as(admin, () => syncTemplates(admin, connection.id)), { synced: 13, skipped: 0 }, "a template of every type is read from Meta");
    const listAll = async () => Object.fromEntries((await as(admin, () => listTemplatesForAdmin(admin))).map((row) => [row.name, row])) as Record<string, any>;
    let all = await listAll();
    equal(Object.fromEntries(Object.values(all).map((row: any) => [row.name, row.type])), {
      picture_note: "IMAGE", video_note: "VIDEO", file_note: "DOCUMENT", place_note: "LOCATION", coupon_note: "COUPON", offer_note: "OFFER", form_note: "FLOW", form_with_data: "FLOW", cards_note: "CAROUSEL",
      login_code: "CODE", catalogue_note: "CATALOGUE", products_note: "CATALOGUE", something_new: "TEXT",
    }, "each has its type, for the list and its filter");
    equal([all.picture_note.blockedReason, all.cards_note.blockedReason, all.form_note.blockedReason, all.login_code.blockedReason, all.login_code.automationOnly, all.catalogue_note.blockedReason, all.products_note.blockedReason, all.form_with_data.blockedReason, /doesn't support yet/.test(all.something_new.blockedReason)],
      [null, null, null, LOGIN_CODE_REASON, true, CATALOGUE_REASON, CATALOGUE_REASON, FLOW_DATA_REASON, true], "what can be sent, and the plain reason for what can't");
    equal([all.picture_note.setup, all.place_note.setup, all.offer_note.setup, all.cards_note.setup, all.form_note.setup, all.login_code.setup, all.catalogue_note.setup, /without data/.test(all.form_note.note ?? "")],
      ["NEEDS_SETUP", "NEEDS_SETUP", "NEEDS_SETUP", "NEEDS_SETUP", "READY", "READY", "READY", true], "a heading without a default file or place needs set-up; a form button says it goes without data");
    equal(all.cards_note.fields.map((item: any) => [item.key, item.kind ?? "text", item.card ?? null]), [["body.1", "text", null], ["card.0.header.media", "file", 0], ["card.0.body.1", "text", 0], ["card.0.button.1", "text", 0], ["card.1.header.media", "file", 1], ["card.1.body.1", "text", 1], ["card.1.button.1", "text", 1]], "a carousel's blanks, card by card");
    const page = (input: Record<string, unknown>) => as(admin, () => listTemplatesPage(admin, { page: 1, ...input }));
    equal([(await page({ type: "CAROUSEL" })).templates.map((row) => row.name), (await page({ type: "CATALOGUE" })).total, (await page({ type: "CODE" })).total, (await page({})).facets.types.includes("COUPON")], [["cards_note"], 2, 1, true], "the settings list can be filtered by the new types");

    // ---- Setting up: a default file, place, coupon and offer end ---------------------------------------------
    const upload = (user: any, templateId: string, key: string, name: string, bytes: Buffer) => {
      const form = new FormData();
      form.set("key", key);
      form.set("file", fileOf(name, bytes));
      return as(user, () => saveTemplateFile(user, templateId, form)) as Promise<any>;
    };
    await refused(() => upload(nikhil, all.picture_note.id, "header.media", "open-day.jpg", JPG), "NOT_ALLOWED", "only an admin sets a template's file");
    await refused(() => upload(otherAdmin, all.picture_note.id, "header.media", "open-day.jpg", JPG), "TEMPLATE_UNAVAILABLE", "another workspace's admin can't");
    await refused(() => upload(admin, all.picture_note.id, "header.media", "receipt.pdf", PDF), "HEADER_FILE_TYPE", "a picture's place doesn't take a PDF");
    await refused(() => upload(admin, all.picture_note.id, "header.media", "fake.jpg", PDF), "FILE_CONTENT", "nor a file whose content isn't what its name says");
    await refused(() => upload(admin, all.picture_note.id, "body.1", "open-day.jpg", JPG), "TEMPLATE_NO_FILE_BLANK", "a text blank takes no file");
    await refused(() => upload(admin, all.video_note.id, "header.media", "open-day.jpg", JPG), "HEADER_FILE_TYPE", "a video's place doesn't take a picture");
    await refused(() => as(admin, () => updateTemplate(admin, all.picture_note.id, { variables: { "header.media": { source: "text", value: "x" } } })), "TEMPLATE_VARIABLES_INVALID", "a file blank can't be set to a text");
    await refused(() => as(admin, () => updateTemplate(admin, all.place_note.id, { variables: { "header.location": { source: "location", location: { latitude: "", longitude: "77.59" } } } })), "TEMPLATE_VARIABLES_INVALID", "a place needs its latitude and longitude");
    await refused(() => as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: { "offer.expiry": { source: "after", value: "0h" } } })), "TEMPLATE_VARIABLES_INVALID", "an offer's end has to be a time");
    await refused(() => as(admin, () => updateTemplate(admin, all.coupon_note.id, { variables: { "button.0": { source: "text", value: "X".repeat(21) } } })), "VALUE_TOO_LONG", "a fixed coupon code longer than Meta takes is refused when saved");

    const saved = await upload(admin, all.picture_note.id, "header.media", "open-day.jpg", JPG);
    equal([saved.variables["header.media"].source, saved.variables["header.media"].file, saved.variables["header.media"].editable, saved.setup], ["file", { mimeType: "image/jpeg", fileName: "open-day.jpg", size: JPG.length }, false, "NEEDS_SETUP"], "the file is saved at once and locked; the text blank still needs its default");
    ok(!JSON.stringify(saved).includes("whatsapp/"), "what the settings screen gets never says where the file is stored");
    const stored = async (templateId: string, key: string) => (await q(`select variables -> $2 as setting from "WhatsAppTemplate" where id = $1`, [templateId, key]))[0].setting;
    ok(/^whatsapp\/.+\/templates\//.test((await stored(all.picture_note.id, "header.media")).file.storageKey), "it is kept in the workspace's private storage");
    equal((await q(`select count(*)::int as c from "FileObject" where "tenantId" = $1 and "entityType" = 'WHATSAPP_TEMPLATE' and "entityId" = $2`, [tenantId, all.picture_note.id]))[0].c, 1, "and counts towards the workspace's storage");
    ok((await q(`select count(*)::int as c from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and "newValue"::text like '%open-day.jpg%'`, [tenantId, all.picture_note.id]).catch(() => [{ c: 1 }]))[0].c >= 1, "with an audit line");
    // The window's "Save changes" sends every blank back; the file stays the stored one, whatever the request says about it.
    const kept = await as(admin, () => updateTemplate(admin, all.picture_note.id, { variables: { "header.media": { source: "file", editable: false, file: { fileName: "forged.jpg", storageKey: "whatsapp/elsewhere/x.jpg" } }, "body.1": { source: "lead.firstName", fallback: "there", editable: false } } as any }));
    equal([kept.setup, kept.variables["header.media"].file?.fileName, (await stored(all.picture_note.id, "header.media")).file.fileName], ["READY", "open-day.jpg", "open-day.jpg"], "saving the other blanks keeps the stored file");
    equal(((await as(admin, () => updateTemplate(admin, all.picture_note.id, { variables: { "body.1": { source: "lead.firstName", fallback: "there", editable: false } } }))) as any).variables["header.media"].file.fileName, "open-day.jpg", "also when the request leaves the file blank out");
    const defaultFile = await as(nikhil, () => readTemplateFile(nikhil, all.picture_note.id, "header.media"));
    equal([defaultFile.fileName, defaultFile.mimeType, defaultFile.size], ["open-day.jpg", "image/jpeg", JPG.length], "someone who may send it can look at the default file");
    await refused(() => as(otherAdmin, () => readTemplateFile(otherAdmin, all.picture_note.id, "header.media")), "NOT_FOUND", "another workspace can't");

    await upload(admin, all.video_note.id, "header.media", "tour.mp4", MP4);
    await as(admin, () => updateTemplate(admin, all.video_note.id, { variables: { "header.media": { source: "file", editable: true }, "body.1": { source: "lead.firstName", editable: false } } }));
    await upload(admin, all.file_note.id, "header.media", "receipt.pdf", PDF);
    await as(admin, () => updateTemplate(admin, all.place_note.id, { variables: { "header.location": { source: "location", location: { latitude: "12.9716", longitude: 77.5946, name: "City campus", address: "MG Road, Bengaluru" }, editable: false } } }));
    await as(admin, () => updateTemplate(admin, all.coupon_note.id, { variables: { "body.1": { source: "lead.firstName", editable: false }, "button.0": { source: "lead.coupon", editable: false } } }));
    await upload(admin, all.offer_note.id, "header.media", "offer.png", PNG);
    const offerBlanks = (ends: Record<string, unknown>) => ({ "header.media": { source: "file", editable: false }, "body.1": { source: "lead.firstName", editable: false }, "offer.expiry": ends, "button.0": { source: "text", value: "EARLY10", editable: false }, "button.1": { source: "text", value: "early", editable: false } });
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "after", value: "48h", editable: false }) }));
    await upload(admin, all.cards_note.id, "card.0.header.media", "mba.jpg", JPG);
    equal((await listAll()).cards_note.setup, "NEEDS_SETUP", "a carousel needs every card's file");
    await upload(admin, all.cards_note.id, "card.1.header.media", "bba.png", PNG);
    await as(admin, () => updateTemplate(admin, all.cards_note.id, { variables: {
      "body.1": { source: "lead.firstName", editable: false }, "card.0.header.media": { source: "file", editable: false }, "card.0.body.1": { source: "text", value: "July", editable: false }, "card.0.button.1": { source: "text", value: "mba", editable: false },
      "card.1.header.media": { source: "file", editable: false }, "card.1.body.1": { source: "text", value: "August", editable: false }, "card.1.button.1": { source: "text", value: "bba", editable: false },
    } }));
    all = await listAll();
    equal(["picture_note", "video_note", "file_note", "place_note", "coupon_note", "offer_note", "cards_note"].map((name) => all[name].setup), Array(7).fill("READY"), "every type is set up");

    // ---- From the chat ---------------------------------------------------------------------------------------
    const chatOn = async (user: any, leadId: string, numberId?: string) => (await as(user, () => openLeadChat(user, { leadId, ...(numberId ? { numberId } : {}) }))).conversationId;
    const send = (user: any, chatId: string, templateId: string, values: Record<string, string> = {}, files: Record<string, File> = {}) =>
      as(user, () => sendChatMessage(user, chatId, { kind: "TEMPLATE", templateId, values, idempotencyKey: randomUUID() }, files));
    const row = async (id: string) => (await q(`select body, status, "errorCode", "templateSnapshot" as snapshot from "WhatsAppMessage" where id = $1`, [id]))[0];
    const got = (messageId: string) => sent.find((item) => item.biz_opaque_callback_data === messageId)?.template;
    const priyaChat = await chatOn(nikhil, priya.id), raviChat = await chatOn(nikhil, ravi.id);
    const form = await as(nikhil, () => chatTemplateForm(nikhil, { numberId: first.id, leadId: priya.id }));
    const offered = form.templates.map((item) => item.name);
    equal([offered.includes("picture_note"), offered.includes("cards_note"), offered.includes("form_note"), offered.includes("login_code"), offered.includes("catalogue_note"), offered.includes("products_note"), offered.includes("form_with_data"), offered.includes("something_new")],
      [true, true, true, false, false, false, false, false], "the chat offers the new types; never a login code, a catalogue template or one with an unknown part");
    const inForm = form.templates.find((item) => item.name === "picture_note") as any;
    equal([inForm.blanks[0], inForm.values["header.media"]], [{ key: "header.media", editable: false, masked: false, kind: "file", media: "IMAGE", file: { name: "open-day.jpg", type: "image/jpeg", size: JPG.length } }, "open-day.jpg"], "the form shows the fixed file by its name");
    ok(!JSON.stringify(form).includes("whatsapp/"), "and never where a file is stored");

    // A picture on top: the default file is uploaded to Meta once, then used again.
    const picture = await send(nikhil, priyaChat, all.picture_note.id);
    equal([uploads.length, uploads[0]?.number, uploads[0]?.type, uploads[0]?.name], [1, PHONE_ID, "image/jpeg", "open-day.jpg"], "the heading's file is given to Meta before the message");
    equal(got(picture.messageId), { name: "picture_note", language: { code: "en" }, components: [{ type: "header", parameters: [{ type: "image", image: { id: uploads[0].id } }] }, { type: "body", parameters: [{ type: "text", text: "Priya" }] }] }, "Meta gets the template with the file's id and the blank's value");
    const pictureRow = await row(picture.messageId);
    equal([pictureRow.status, pictureRow.body, pictureRow.snapshot.values, pictureRow.snapshot.sources, pictureRow.snapshot.files["header.media"].shared, pictureRow.snapshot.shown.media.name],
      ["ACCEPTED", "Hi Priya, our open day is on Saturday.", { "header.media": "open-day.jpg", "body.1": "Priya" }, { "header.media": "file", "body.1": "lead.firstName" }, true, "open-day.jpg"], "the message keeps what was sent, where each value came from, and what the bubble shows");
    const chat = await as(nikhil, () => getChat(nikhil, priyaChat));
    const bubble = chat.messages.find((item) => item.id === picture.messageId)!;
    equal(bubble.template?.media, { kind: "IMAGE", name: "open-day.jpg", key: "header.media", type: "image/jpeg", size: JPG.length }, "the chat's bubble shows the picture's part");
    ok(!JSON.stringify(chat).includes("storageKey") && !JSON.stringify(chat).includes("whatsapp/"), "and the chat's answer never holds a storage key");
    const part = await as(nikhil, () => readChatFile(nikhil, priyaChat, picture.messageId, "header.media"));
    equal([part.fileName, part.mimeType, part.size], ["open-day.jpg", "image/jpeg", JPG.length], "the picture is read from the message, behind the chat's permission check");
    await refused(() => as(sara, () => readChatFile(sara, priyaChat, picture.messageId, "header.media")), "CHAT_NOT_FOUND", "someone who can't open the lead can't read it");
    await refused(() => send(sara, priyaChat, all.picture_note.id), "CHAT_NOT_FOUND", "nor send in that chat: record access applies to every type");
    await refused(() => as(nikhil, () => readChatFile(nikhil, priyaChat, picture.messageId, "card.9.header.media")), "NOT_FOUND", "a part the message doesn't have is not found");
    const timeline = await as(nikhil, async () => {
      const activityId = (await q(`select "activityId" from "WhatsAppMessage" where id = $1`, [picture.messageId]))[0].activityId as string;
      const loaded = await loadTimelineMessages(nikhil, tenantId, { type: "LEAD", id: priya.id }, [activityId]);
      return timelineEntry(nikhil, loaded.byActivity.get(activityId)!, loaded.canRead);
    });
    equal([timeline.excerpt, (timeline.whatsapp?.message.template as any)?.media?.name], ["Template: Picture note", "open-day.jpg"], "the lead's Activity entry and its \"View message\" carry the same");

    await send(nikhil, raviChat, all.picture_note.id);
    equal(uploads.length, 1, "a second message with the same file uploads nothing: the earlier upload is used again");
    equal((await stored(all.picture_note.id, "header.media")).uploads[first.id].id, uploads[0].id, "the id Meta gave is kept beside the file, for that number");
    // Meta drops an upload after 30 days: an id older than 25 days isn't used.
    await q(`update "WhatsAppTemplate" set variables = jsonb_set(variables, array['header.media', 'uploads', $2::text, 'at'], to_jsonb((now() - interval '26 days')::text)) where id = $1`, [all.picture_note.id, first.id]);
    await send(nikhil, raviChat, all.picture_note.id);
    equal([uploads.length, got(sent.at(-1)!.biz_opaque_callback_data).components[0].parameters[0].image.id], [2, uploads[1].id], "after 25 days the file is uploaded again");
    // Meta refuses an id it has dropped early: forgotten, uploaded again, and the same message goes.
    dropped.add(uploads[1].id);
    const again = await send(nikhil, raviChat, all.picture_note.id);
    equal([uploads.length, (await row(again.messageId)).status, got(again.messageId).components[0].parameters[0].image.id, (await stored(all.picture_note.id, "header.media")).uploads[first.id].id], [3, "ACCEPTED", uploads[2].id, uploads[2].id], "an id Meta no longer takes is forgotten and the file uploaded again, without losing the message");

    // The person sending swaps the file only when the blank's switch is on.
    const filesBefore = async () => (await q(`select count(*)::int as c from "FileObject" where "tenantId" = $1`, [tenantId]))[0].c as number;
    const before = await filesBefore();
    await refused(() => send(nikhil, priyaChat, all.picture_note.id, {}, { "header.media": fileOf("mine.jpg", JPG) }), "BLANK_LOCKED", "a fixed file can't be swapped");
    await refused(() => send(nikhil, priyaChat, all.video_note.id, {}, { "header.media": fileOf("mine.jpg", JPG) }), "HEADER_FILE_TYPE", "a swapped file has to be the heading's kind");
    await refused(() => send(nikhil, priyaChat, all.picture_note.id, {}, { "body.1": fileOf("mine.jpg", JPG) }), "REQUEST_INVALID", "a file for a text blank is refused");
    equal(await filesBefore(), before, "a refused file is not kept");
    const usual = await send(nikhil, priyaChat, all.video_note.id);
    const swapped = await send(nikhil, priyaChat, all.video_note.id, {}, { "header.media": fileOf("my-tour.mp4", MP4) });
    const swappedRow = await row(swapped.messageId);
    equal([(await row(usual.messageId)).snapshot.sources["header.media"], swappedRow.snapshot.sources["header.media"], swappedRow.snapshot.files["header.media"].shared, swappedRow.snapshot.values["header.media"], uploads.slice(-2).map((item) => item.name), got(swapped.messageId).components[0].parameters[0].video.id],
      ["file", "upload", false, "my-tour.mp4", ["tour.mp4", "my-tour.mp4"], uploads.at(-1)!.id], "with the switch on the person's own file goes, uploaded for that message");
    equal((await q(`select count(*)::int as c from "FileObject" where "tenantId" = $1 and "entityType" = 'WHATSAPP_MESSAGE' and "entityId" = $2`, [tenantId, swapped.messageId]))[0].c, 1, "and is kept with the message");

    // A file, a place, a coupon, an offer, a form, cards.
    const receipt = await send(nikhil, priyaChat, all.file_note.id);
    equal(got(receipt.messageId).components, [{ type: "header", parameters: [{ type: "document", document: { id: uploads.at(-1)!.id, filename: "receipt.pdf" } }] }], "a file on top goes with its name");
    const place = await send(nikhil, priyaChat, all.place_note.id);
    equal(got(place.messageId).components, [{ type: "header", parameters: [{ type: "location", location: { latitude: "12.9716", longitude: "77.5946", name: "City campus", address: "MG Road, Bengaluru" } }] }], "a place on top goes as Meta's example writes it");
    equal([(await row(place.messageId)).snapshot.shown.location, (await row(place.messageId)).snapshot.sources], [{ name: "City campus", address: "MG Road, Bengaluru", point: "12.9716, 77.5946" }, { "header.location": "location" }], "and is kept for the bubble");
    await refused(() => send(nikhil, priyaChat, all.place_note.id, { "header.location": JSON.stringify({ latitude: 1, longitude: 2 }) }), "BLANK_LOCKED", "a fixed place can't be changed by the request");
    const coupon = await send(nikhil, priyaChat, all.coupon_note.id);
    equal(got(coupon.messageId).components, [{ type: "body", parameters: [{ type: "text", text: "Priya" }] }, { type: "button", sub_type: "copy_code", index: 0, parameters: [{ type: "coupon_code", coupon_code: "PRIYA10" }] }], "a coupon code is merged like any blank");
    const gitaChat = await chatOn(nikhil, gita.id);
    await refused(() => send(nikhil, gitaChat, all.coupon_note.id), "VALUE_TOO_LONG", "a coupon code longer than Meta takes is refused with that reason");
    const now = Date.now();
    const offer = await send(nikhil, priyaChat, all.offer_note.id);
    const offerSent = got(offer.messageId).components;
    const ends = offerSent[2].parameters[0].limited_time_offer.expiration_time_ms as number;
    equal([offerSent[2].type, typeof ends, Math.abs(ends - (now + 48 * 3600_000)) < 60_000, offerSent[3], offerSent[4]],
      ["limited_time_offer", "number", true, { type: "button", sub_type: "copy_code", index: 0, parameters: [{ type: "coupon_code", coupon_code: "EARLY10" }] }, { type: "button", sub_type: "url", index: 1, parameters: [{ type: "text", text: "early" }] }], "an offer ends 48 hours after it is sent, with its code and link");
    const formNote = await send(nikhil, priyaChat, all.form_note.id);
    equal(got(formNote.messageId).components, [{ type: "button", sub_type: "flow", index: "0", parameters: [{ type: "action", action: { flow_token: "unused" } }] }], "a form button is sent without data");
    await refused(() => send(nikhil, priyaChat, all.form_with_data.id), "TEMPLATE_UNAVAILABLE", "a form that needs data from a server is refused here, not at Meta");
    const uploadsBeforeCards = uploads.length;
    const cards = await send(nikhil, priyaChat, all.cards_note.id);
    const carousel = got(cards.messageId).components[1];
    equal([uploads.length - uploadsBeforeCards, got(cards.messageId).components[0], carousel.type, carousel.cards.map((item: any) => [item.card_index, item.components[0].parameters[0].image.id, item.components[1].parameters[0].text, item.components[2]])],
      [2, { type: "body", parameters: [{ type: "text", text: "Priya" }] }, "carousel", [[0, uploads.at(-2)!.id, "July", { type: "button", sub_type: "url", index: 1, parameters: [{ type: "text", text: "mba" }] }], [1, uploads.at(-1)!.id, "August", { type: "button", sub_type: "url", index: 1, parameters: [{ type: "text", text: "bba" }] }]]], "a carousel goes with every card's file and values");
    equal((await as(nikhil, () => getChat(nikhil, priyaChat))).messages.find((item) => item.id === cards.messageId)!.template?.cards?.map((item) => [item.media?.name, item.body, item.buttons]),
      [["mba.jpg", "MBA, starts July.", ["Tell me more", "See it"]], ["bba.png", "BBA, starts August.", ["Tell me more", "See it"]]], "and shows as a row of cards in the chat");
    await refused(() => send(nikhil, priyaChat, all.login_code.id, { code: "123456" }), "TEMPLATE_UNAVAILABLE", "a login-code template is never sent from a chat");
    await refused(() => send(nikhil, priyaChat, all.catalogue_note.id), "TEMPLATE_UNAVAILABLE", "nor a catalogue template");
    await refused(() => send(nikhil, priyaChat, all.products_note.id), "TEMPLATE_UNAVAILABLE", "nor a product template");
    // An offer with a date and time that has passed.
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "at", value: "2020-01-01T10:00", editable: false }) }));
    await refused(() => send(nikhil, priyaChat, all.offer_note.id), "OFFER_ENDED", "an offer whose end has passed is refused with that reason");

    // A template limited to one number is refused on another, whatever its type (W14).
    await as(admin, () => updateTemplate(admin, all.place_note.id, { numberIds: [first.id] }));
    const priyaSecond = await chatOn(nikhil, priya.id, second.id);
    await refused(() => send(nikhil, priyaSecond, all.place_note.id), "TEMPLATE_NOT_ON_NUMBER", "a template limited to the first number is refused on the second");
    const onSecond = await send(nikhil, priyaSecond, all.file_note.id);
    equal([uploads.at(-1)!.number, uploads.at(-1)!.name, (await row(onSecond.messageId)).status], [SECOND_ID, "receipt.pdf", "ACCEPTED"], "another number gets its own upload of the same file");

    // ---- A campaign: one upload for the heading's file, not one for each lead ---------------------------------
    const list = async (name: string, leads: Array<{ id: string }>) => {
      const id = randomUUID();
      await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, $3, 'STATIC', true, $4, now())`, [id, tenantId, name, admin.id]);
      await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") select gen_random_uuid(), $1, $2::uuid, id, $3, now() from unnest($4::text[]) as id`, [tenantId, id, admin.id, leads.map((item) => item.id)]);
      return id;
    };
    const draft = (name: string, templateId: string, listId: string) =>
      ({ name, channel: "WHATSAPP" as const, audienceType: "LEAD_LIST" as const, audienceConfig: { leadListId: listId }, fallbackConfig: { whatsapp: { numberId: second.id, templateId } }, quietHours: { enabled: false }, throttlePerMinute: 600 });
    const save = (input: Record<string, unknown>) => as(admin, () => upsertMarketingCampaignForTenant(admin, input as any)) as Promise<any>;
    const approve = (id: string) => as(admin, () => updateMarketingCampaignStatusForTenant(admin, id, "APPROVED"));
    const launch = (id: string) => as(admin, () => launchMarketingCampaignForTenant(admin, id)) as Promise<any>;
    const preview = (campaign: any) => as(admin, () => previewMarketingCampaignAudienceForTenant(admin, campaign)) as Promise<any>;
    const options = await as(admin, () => whatsAppCampaignOptions(admin));
    const optionNames = (options.templates as any[]).map((item) => item.name);
    equal([optionNames.includes("picture_note"), optionNames.includes("cards_note"), optionNames.includes("login_code"), optionNames.includes("catalogue_note"), (options.templates as any[]).find((item) => item.name === "picture_note").fields.map((item: any) => item.from)],
      [true, true, false, false, ["The file \"open-day.jpg\"", "Lead's first name, or \"there\" when that is empty"]], "the campaign form offers the new types, says which file fills the heading, and never offers a login code or a catalogue template");
    ok(!JSON.stringify(options).includes("whatsapp/"), "the campaign form never gets a storage key");
    const everyone = await list("Everyone", [priya, ravi, gita, tara]);
    await refused(() => save(draft("A login code", all.login_code.id, everyone)), "WHATSAPP_CAMPAIGN_TEMPLATE", "a campaign can't be saved with a login-code template");
    await refused(() => save(draft("A catalogue", all.catalogue_note.id, everyone)), "WHATSAPP_CAMPAIGN_TEMPLATE", "nor with a catalogue template");
    // The picture goes from the second number for the first time: one upload for the four leads.
    const drive = await save(draft("Open day", all.picture_note.id, everyone));
    const check = (await preview(drive)).whatsapp;
    equal([check.check.willGet, check.problems, check.preview?.text.media, /^Hi (Priya|Ravi|Gita|Tara), our open day is on Saturday\.$/.test(check.preview?.text.body)], [4, [], { kind: "IMAGE", name: "open-day.jpg" }, true], "the check before launch shows the message with its picture");
    await approve(drive.id);
    const uploadsBeforeCampaign = uploads.length, sentBeforeCampaign = sent.length;
    equal((await launch(drive.id)).queued, 4, "launched to four leads");
    await sendDueMessages();
    const campaignSent = sent.slice(sentBeforeCampaign).map((item) => item.template.components[0].parameters[0].image.id);
    equal([uploads.length - uploadsBeforeCampaign, campaignSent.length, new Set(campaignSent).size, campaignSent[0], uploads.at(-1)!.number], [1, 4, 1, uploads.at(-1)!.id, SECOND_ID], "the file is uploaded once and all four messages carry that one id");
    equal((await q(`select m."templateSnapshot" -> 'sources' as sources from "WhatsAppMessage" m where m."tenantId" = $1 and m."templateSnapshot" -> 'campaign' ->> 'id' = $2 limit 1`, [tenantId, drive.id]))[0].sources, { "header.media": "file", "body.1": "lead.firstName" }, "a campaign's message keeps where each value came from");
    // The coupon campaign leaves out the lead whose code is too long and the lead who has none.
    const gifts = await save(draft("Gifts", all.coupon_note.id, everyone));
    equal((await preview(gifts)).whatsapp.check.leftOut.map((item: any) => [item.reason, item.count]), [["EMPTY_BLANK", 2]], "a lead without a coupon, or with one longer than Meta takes, is left out");
    // An offer whose date and time has passed stops the launch with a plain reason.
    const late = await save(draft("Too late", all.offer_note.id, everyone));
    ok((await preview(late)).whatsapp.problems.some((problem: string) => /end time of this template's offer has passed/.test(problem)), "an offer that is over is a problem in the check before launch");
    await approve(late.id);
    await refused(() => launch(late.id), "WHATSAPP_CAMPAIGN_OFFER_ENDED", "and the campaign can't be launched");
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "after", value: "2d", editable: false }) }));
    equal((await preview(late)).whatsapp.problems, [], "with an end after sending it can go");
    // Paused with messages waiting; the picture is replaced and the offer's end moved: Resume sends them as the template is now.
    const status = (id: string, to: "PAUSED" | "RUNNING") => as(admin, () => updateMarketingCampaignStatusForTenant(admin, id, to));
    const round = async () => { await q(`update "MarketingCampaign" set "launchState" = "launchState" || '{"leaseUntil": null}'::jsonb where "tenantId" = $1 and "launchState" is not null`, [tenantId]); await processDueCampaignLaunches(50, 30_000); };
    const due = (id: string) => q(`update "WhatsAppMessage" set "nextAttemptAt" = now() - interval '1 minute' where "tenantId" = $1 and status = 'QUEUED' and "nextAttemptAt" is not null and "templateSnapshot" -> 'campaign' ->> 'id' = $2`, [tenantId, id]);
    const ofCampaign = (id: string) => q(`select id, status, "errorCode", "templateSnapshot" as snapshot from "WhatsAppMessage" where "tenantId" = $1 and "templateSnapshot" -> 'campaign' ->> 'id' = $2 order by id`, [tenantId, id]);
    const state = async (id: string) => (await q(`select status, "launchState" -> 'hold' ->> 'reason' as hold from "MarketingCampaign" where id = $1`, [id]))[0];
    equal((await launch(late.id)).queued, 4, "the offer campaign queues its four messages");
    await status(late.id, "PAUSED");
    await upload(admin, all.offer_note.id, "header.media", "new-offer.png", PNG);
    const local = (ms: number) => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 16);
    const newEnd = Math.floor((Date.now() + 3 * 86_400_000) / 60_000) * 60_000;
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "at", value: local(newEnd), editable: false }) }));
    await status(late.id, "RUNNING"); await round(); await due(late.id);
    const beforeOffer = sent.length;
    await sendDueMessages();
    const offers = sent.slice(beforeOffer).map((item) => item.template.components);
    equal([offers.length, offers.every((parts) => parts.find((part: any) => part.type === "limited_time_offer").parameters[0].limited_time_offer.expiration_time_ms === newEnd), new Set(offers.map((parts) => parts[0].parameters[0].image.id)).size, uploads.at(-1)!.name],
      [4, true, 1, "new-offer.png"], "after Resume the waiting messages go with the new picture and the new end");
    const shownNow = (await ofCampaign(late.id)).map((item) => [item.status, item.snapshot.files["header.media"].fileName, item.snapshot.shown.media.name, item.snapshot.shown.offer.endsAt, item.snapshot.values["header.media"]]);
    equal(shownNow, Array(4).fill(["ACCEPTED", "new-offer.png", "new-offer.png", new Date(newEnd).toISOString(), "new-offer.png"]), "and the chat shows what the customer got");
    // The offer ends while messages wait: the campaign stops and says so; with a later end they go after Resume.
    const ending = await save(draft("Ends meanwhile", all.offer_note.id, everyone));
    await approve(ending.id);
    equal((await launch(ending.id)).queued, 4, "four more are queued");
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "at", value: "2020-01-01T10:00", editable: false }) }));
    await due(ending.id); const beforeEnd = sent.length; await sendDueMessages(); await round();
    equal([sent.length - beforeEnd, (await ofCampaign(ending.id)).map((item) => item.errorCode), await state(ending.id)], [0, Array(4).fill("OFFER_ENDED"), { status: "PAUSED", hold: "OFFER_ENDED" }], "an offer that is over isn't sent, and the campaign stops with that reason");
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "after", value: "2d", editable: false }) }));
    await status(ending.id, "RUNNING"); await round(); await due(ending.id); await sendDueMessages();
    equal([sent.length - beforeEnd, (await ofCampaign(ending.id)).map((item) => item.status)], [4, Array(4).fill("ACCEPTED")], "with a later end and Resume, the same four people get it");
    // Everyone has it: the offer being over now stops nothing.
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "at", value: "2020-01-01T10:00", editable: false }) }));
    await q(`update "MarketingCampaign" set "launchState" = "launchState" || '{"lastFedAt": "2020-01-01T00:00:00Z"}'::jsonb where id = $1`, [ending.id]);
    await round(); await round();
    equal((await state(ending.id)).status, "COMPLETED", "a campaign everyone has got completes, although its offer has ended meanwhile");
    await as(admin, () => updateTemplate(admin, all.offer_note.id, { variables: offerBlanks({ source: "after", value: "2d", editable: false }) }));
    // An answer that isn't Meta's own, for a message with an earlier upload: never sent a second time.
    const beforeUnclear = sent.length, uploadsBeforeUnclear = uploads.length; unclear = true;
    const maybe = await send(nikhil, raviChat, all.picture_note.id);
    equal([sent.length - beforeUnclear, uploads.length - uploadsBeforeUnclear, (await row(maybe.messageId)).status], [1, 0, "FAILED"], "a refusal that doesn't come from Meta itself is not answered with a second send");
    // Meta takes a message and only then says it couldn't use the file: the kept upload is forgotten.
    const broken = await send(nikhil, raviChat, all.picture_note.id);
    ok((await stored(all.picture_note.id, "header.media")).uploads[first.id]?.id, "the upload is kept while it works");
    const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PHONE_ID }, statuses: [{ id: (await q(`select "providerMessageId" as p from "WhatsAppMessage" where id = $1`, [broken.messageId]))[0].p, status: "failed", timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: broken.messageId, errors: [{ code: 131052, title: "Media download error" }] }] } }] }] }));
    const received = await receiveWebhook(connection.id, raw, `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`);
    if (received.result === "STORED") await processWebhookEvents({ eventId: received.eventId });
    for (let i = 0; i < 100 && (await row(broken.messageId)).status !== "FAILED"; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    equal([(await row(broken.messageId)).errorCode, (await stored(all.picture_note.id, "header.media")).uploads[first.id] ?? null], ["FILE_REFUSED", null], "and forgotten once Meta reports it couldn't use it");
    // A heading without a default file: nobody would get it.
    await q(`update "WhatsAppTemplate" set variables = variables - 'header.media' where id = $1`, [all.file_note.id]);
    const bare = await save(draft("No file", all.file_note.id, everyone));
    ok((await preview(bare)).whatsapp.problems.some((problem: string) => /File on top: not set yet/.test(problem)), "a heading without a default file is a problem before launch");
    await approve(bare.id);
    await refused(() => launch(bare.id), "WHATSAPP_CAMPAIGN_BLANKS", "and stops the launch");

    // ---- An automation ---------------------------------------------------------------------------------------
    const stepSend = (leadId: string, data: Record<string, unknown>) => as(admin, () => inTenant(admin, (tx) => sendTemplateStep(tx, { tenantId, leadId, opportunityId: null, data, idempotencyKey: `step:${randomUUID()}` })));
    const forSteps = await as(admin, () => listTemplatesForAutomations(admin));
    const stepNames = forSteps.templates.map((item) => item.name);
    equal([stepNames.includes("login_code"), forSteps.templates.find((item) => item.name === "login_code")?.loginCode, stepNames.includes("catalogue_note"), stepNames.includes("form_with_data"), forSteps.templates.find((item) => item.name === "file_note")?.notSetUp],
      [true, true, false, false, ["File on top"]], "an automation is offered the login-code template, never a catalogue one, and is told which heading has no file yet");
    ok(!JSON.stringify(forSteps).includes("whatsapp/"), "the automation builder never gets a storage key");
    const uploadsBeforeStep = uploads.length;
    equal(await stepSend(tara.id, { templateId: all.picture_note.id, numberId: second.id, variables: { "body.1": { source: "text", value: "Tara" } }, anyTime: true }), { sent: true, template: "picture_note" }, "a step sends a template with a picture on top");
    await sendDueMessages();
    equal([uploads.length - uploadsBeforeStep, sent.at(-1)!.template.components], [0, [{ type: "header", parameters: [{ type: "image", image: { id: campaignSent[0] } }] }, { type: "body", parameters: [{ type: "text", text: "Tara" }] }]], "with the template's own file (already at Meta) and the step's words");
    const step = (data: Record<string, unknown>) => ({ name: `WhatsApp ${randomUUID()}`, trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "t", data: { type: "trigger", label: "Trigger" } }, { id: "w", data: { type: "send_whatsapp_template", label: "Send", ...data } }], edges: [{ id: "1", source: "t", target: "w" }] } });
    await refused(() => as(admin, () => createAutomationForTenant(admin, step({ templateId: all.file_note.id, variables: {} }))), "AUTOMATION_WHATSAPP_STEP_INVALID:TEMPLATE_NOT_SET_UP", "an automation can't go live while its template's file isn't set");
    await refused(() => as(admin, () => createAutomationForTenant(admin, step({ templateId: all.catalogue_note.id, variables: {} }))), "AUTOMATION_WHATSAPP_STEP_INVALID:TEMPLATE_UNAVAILABLE", "nor with a catalogue template");
    await refused(() => as(admin, () => createAutomationForTenant(admin, step({ templateId: all.login_code.id, variables: {} }))), "AUTOMATION_WHATSAPP_STEP_INVALID:BLANKS_REQUIRED", "a login-code step has to say where the code comes from");

    // A login code: only from an automation, and never kept in clear.
    const codeStep = { templateId: all.login_code.id, variables: { code: { source: "lead.login_code" } } };
    const sentBeforeCode = sent.length;
    equal(await stepSend(priya.id, codeStep), { sent: true, template: "login_code" }, "an automation's step sends the login code, at any hour");
    const waiting = (await q(`select m.id, m."conversationId", m.body, m.status, m."templateSnapshot" as snapshot, row_to_json(m)::text as whole from "WhatsAppMessage" m where m."tenantId" = $1 and m."templateSnapshot" ->> 'name' = 'login_code' order by m."createdAt" desc limit 1`, [tenantId]))[0];
    equal([waiting.status, waiting.body, waiting.snapshot.components, waiting.snapshot.values, waiting.snapshot.sources, waiting.snapshot.shown, !!waiting.snapshot.sealed, waiting.whole.includes(CODE)],
      ["QUEUED", "Login code sent", [], {}, { code: "lead.login_code" }, { loginCode: true }, true, false], "while it waits the message holds the code only sealed");
    await sendDueMessages();
    equal(sent.length - sentBeforeCode, 1, "it is sent once");
    equal(got(waiting.id), { name: "login_code", language: { code: "en" }, components: [{ type: "body", parameters: [{ type: "text", text: CODE }] }, { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: CODE }] }] }, "Meta gets the code in the text and in the button");
    const after = (await q(`select status, "templateSnapshot" as snapshot, row_to_json(m)::text as whole from "WhatsAppMessage" m where id = $1`, [waiting.id]))[0];
    equal([after.status, "sealed" in after.snapshot, after.whole.includes(CODE)], ["ACCEPTED", false, false], "once sent, the sealed part is removed");
    // Through a real automation run, and then everywhere a person could look.
    const live = (await as(admin, () => createAutomationForTenant(admin, step(codeStep)))) as any;
    const newcomer = await lead("New Comer", nikhil.id, { code: CODE });
    await as(admin, () => runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", newcomer.id, { id: newcomer.id }));
    await sendDueMessages();
    const run = (await q(`select status, "executionLog"::text as log from "AutomationExecution" where "automationId" = $1 and "entityId" = $2 order by "startedAt" desc limit 1`, [live.id, newcomer.id]))[0];
    equal([run?.status, run?.log.includes(CODE), sent.at(-1)!.template.components[0].parameters[0].text], ["COMPLETED", false, CODE], "an automation run sends it and its history doesn't hold the code");
    await q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    const holding = async (table: string) => (await q(`select count(*)::int as c from "${table}" t where t."tenantId"::text = $1 and row_to_json(t)::text like $2`, [tenantId, `%${CODE}%`]))[0].c as number;
    equal([await holding("WhatsAppMessage"), await holding("Activity"), await holding("Notification"), await holding("AuditLog"), await holding("AutomationExecution")], [0, 0, 0, 0, 0], "the code is in no message, Activity entry, notification, audit line or run history");
    const codeChat = await as(nikhil, () => getChat(nikhil, waiting.conversationId));
    const codeBubble = codeChat.messages.find((item) => item.id === waiting.id)!;
    equal([codeBubble.body, codeBubble.template?.loginCode, JSON.stringify(codeChat).includes(CODE)], ["Login code sent", true, false], "the chat says \"Login code sent\" and its answer doesn't hold the code");
    equal(await stepSend(meena.id, codeStep), { sent: false, reason: "A coupon code can have up to 20 characters (15 in a limited-time offer) and a login code up to 15. Shorten it." }, "a code longer than Meta takes isn't sent, and the reason doesn't repeat it");
    equal(await stepSend(tara.id, codeStep), { sent: false, reason: "This lead has no login code in the field the step reads." }, "a lead without a code gets nothing");
    await as(admin, () => updateTemplate(admin, all.login_code.id, { numberIds: [first.id] }));
    equal(await stepSend(priya.id, { ...codeStep, numberId: second.id }), { sent: false, reason: "This template may not be sent from this number. Choose another template, or ask a workspace admin." }, "a login-code template limited to one number isn't sent from another");

    // ---- The other workspace ------------------------------------------------------------------------------------
    equal((await as(otherAdmin, () => listTemplatesPage(otherAdmin, { page: 1 }))).total, 0, "another workspace sees none of these templates");
    await refused(() => upload(otherAdmin, all.cards_note.id, "card.0.header.media", "x.jpg", JPG), "TEMPLATE_UNAVAILABLE", "and can't set a card's file");
    const others = await q(`select (select count(*) from "WhatsAppMessage" where "tenantId" = $1)::int as messages, (select count(*) from "WhatsAppTemplate" where "tenantId" = $1)::int as templates, (select count(*) from "FileObject" where "tenantId" = $1)::int as files`, [otherTenantId]);
    equal(others[0], { messages: 0, templates: 0, files: 0 }, "the other workspace is untouched");

    console.log(`WhatsApp template types smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    await removeWorkspaces(q, [tenantId, otherTenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
