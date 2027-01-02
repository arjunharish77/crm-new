/**
 * Local-only real-database check of WhatsApp (docs/crm/WHATSAPP_DESIGN.md): connecting, templates,
 * receiving, sending, the 24-hour rule, access, unread counts and notifications, the lead timeline,
 * STOP, unknown numbers, merge and erasure. Meta is a stand-in: no real provider is called.
 *
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 *   tsx scripts/whatsapp-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { runPrivacyDeleteForLead, runPrivacyExportForLead } from "../src/lib/repositories/privacy-postgres";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { checkConnection, createMetaConnection, getWhatsAppSettings, updateConnection, updateWhatsAppSettings } from "../src/lib/server/whatsapp/connections";
import { inTenant } from "../src/lib/server/whatsapp/access";
import { chatButton, getChat, linkChat, listChats, markChatRead, openLeadChat, unreadChats } from "../src/lib/server/whatsapp/conversations";
import { listTemplatesForAutomations } from "../src/lib/server/whatsapp/automation";
import { createAutomationForTenant, processDueAutomationJobsForTenant, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { processWebhookEvents, receiveWebhook, verifyWebhook } from "../src/lib/server/whatsapp/inbound";
import { fetchReceivedFiles, readChatFile } from "../src/lib/server/whatsapp/files";
import { dispatchMessage, sendChatFile, sendChatMessage, sendDueMessages } from "../src/lib/server/whatsapp/messages";
import { createTemplate, listTemplatesForAdmin, listTemplatesForChat, syncTemplates, updateTemplate } from "../src/lib/server/whatsapp/templates";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { forgetWorkspaceSetup } from "../src/lib/server/workspace-setup-cache";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const TOKEN = "stand-in access token for the smoke".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the smoke".replace(/ /g, "-");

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
  const WABA = `11${n}`, PHONE_ID = `22${n}`, SECOND_ID = `33${n}`;

  // ---- Meta's stand-in ------------------------------------------------------------------------------
  type Sent = { to?: string; recipient?: string; type: string; text?: any; template?: any; context?: any; biz_opaque_callback_data: string };
  const sent: Sent[] = [];
  const uploads: Array<{ type: string; name: string; size: number }> = [];
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  let answer: "OK" | "LOST" | "RATE" | "REFUSED" | "NO_DNS" | "TOKEN" | "SLOW" = "OK";
  let templates: any[] = [];
  const createdTemplates: any[] = [];
  let counter = 0;
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const target = new URL(url);
    assert.equal(`${target.protocol}//${target.host}`, "https://graph.facebook.com");
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(!url.includes(TOKEN) && !url.includes(APP_SECRET), "no secret in the address");
    if (target.searchParams.get("appsecret_proof") !== createHmac("sha256", APP_SECRET).update(TOKEN).digest("hex")) return reply(400, { error: { code: 100, message: "Invalid appsecret_proof provided in the API argument" } });
    const path = target.pathname.replace("/v26.0/", "");
    if (path.endsWith("/phone_numbers")) return path.startsWith("99") ? reply(400, { error: { code: 100, message: "Unsupported get request" } }) : reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 28040", verified_name: "Smoke School", quality_rating: "GREEN" }, { id: SECOND_ID, display_phone_number: "+91 80311 28041", verified_name: "Smoke School 2" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates") && init.method === "POST") {
      // A template written in the CRM: Meta takes it for review, or refuses a name it already has.
      const made = JSON.parse(String(init.body));
      createdTemplates.push(made);
      return made.name === "taken_name" ? reply(400, { error: { code: 100, message: "Invalid parameter", error_user_title: "Name already used", error_user_msg: "Pick another name." } }) : reply(200, { id: `9${createdTemplates.length}`, status: "PENDING", category: made.category });
    }
    if (path.endsWith("/message_templates")) {
      // Two pages, to prove paging.
      const after = target.searchParams.get("after");
      return reply(200, after ? { data: templates.slice(1) } : { data: templates.slice(0, 1), paging: { cursors: { after: "next" }, next: "https://graph.facebook.com/next" } });
    }
    if (path.endsWith("/media") && init.method === "POST") {
      const form = init.body as FormData;
      uploads.push({ type: String(form.get("type")), name: (form.get("file") as File).name, size: (form.get("file") as File).size });
      return answer === "REFUSED" ? reply(400, { error: { code: 131053 } }) : reply(200, { id: `media-${++counter}` });
    }
    if (path.startsWith("media-in-")) return path.endsWith("gone") ? reply(400, { error: { code: 100 } }) : reply(200, { url: path.endsWith("elsewhere") ? "https://files.example.com/x" : `https://lookaside.fbsbx.com/${path}`, mime_type: path.includes("voice") ? "audio/ogg; codecs=opus" : path.includes("page") ? "text/html" : "image/png" });
    if (path.endsWith("/messages")) {
      if (answer === "NO_DNS") throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
      const body = JSON.parse(init.body as string);
      sent.push(body);
      if (answer === "LOST") throw new Error("socket closed");
      if (answer === "RATE") return reply(429, { error: { code: 130429 } });
      if (answer === "REFUSED") return reply(400, { error: { code: 131026 } });
      if (answer === "TOKEN") return reply(401, { error: { code: 190 } });
      if (answer === "SLOW") await new Promise((resolve) => setTimeout(resolve, 300));
      return reply(200, { messages: [{ id: `wamid.${n}.${++counter}` }], contacts: [{ input: body.to ?? body.recipient }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  }, async (url, init, _options, consume) => {
    assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
    const bytes = url.includes("voice") ? Buffer.from("OggS then sound") : url.includes("page") || url.includes("posing") ? Buffer.from("<script>alert(1)</script>") : PNG;
    return consume({ status: 200, ok: true, body: new Response(new Uint8Array(bytes)).body });
  });

  try {
    // ---- Workspaces, people, leads ------------------------------------------------------------------
    const objects: Record<string, string> = {};
    for (const [id, name] of [[tenantId, "WhatsApp smoke"], [otherTenantId, "WhatsApp smoke other"]]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      for (const object of ["lead", "opportunity", "activity"]) {
        const objectId = randomUUID();
        if (id === tenantId) objects[object] = objectId;
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectId, id, object]);
      }
    }
    const role = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, name, permissions]);
      return { id, permissions };
    };
    let order = 0;
    const person = async (tenant: string, name: string, of: { id: string; permissions: any }, admin = false) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now() - make_interval(mins => $6), now())`,
        [id, tenant, `wa.${id.slice(0, 8)}@smoke.invalid`, name, of.id, 100 - ++order]);
      return { id, tenantId: tenant, isTenantAdmin: admin, isPlatformAdmin: false, role: { permissions: of.permissions } } as any;
    };
    const adminRole = await role(tenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const agentRole = await role(tenantId, "Agent", { recordAccess: "OWN", modules: { leads: "write" } });
    const maskedRole = await role(tenantId, "Masked", { recordAccess: "OWN", modules: { leads: "write" }, fieldPermissions: { leads: { phone: "hidden" } } });
    const readerRole = await role(tenantId, "Reader", { recordAccess: "ALL", modules: { leads: "read", opportunities: "read", automations: "read" } });
    const closedRole = await role(tenantId, "Closed", { recordAccess: "ALL", modules: { leads: "none", opportunities: "none" } });
    const admin = await person(tenantId, "Asha Admin", adminRole, true);
    const nikhil = await person(tenantId, "Nikhil Owner", agentRole);
    const ravi = await person(tenantId, "Ravi Other", agentRole);
    const masked = await person(tenantId, "Mina Masked", maskedRole);
    const reader = await person(tenantId, "Reena Reader", readerRole);
    const closed = await person(tenantId, "Chetan Closed", closedRole);
    const otherAdmin = await person(otherTenantId, "Omar Other", await role(otherTenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } }), true);
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, run);

    // Far apart for neighbouring process ids, so side-by-side runs never share a customer.
    let national = 7000000000 + ((process.pid % 8999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string | null, extra: { phone?: string; dnw?: boolean } = {}) => {
      const id = randomUUID();
      const phone = extra.phone ?? `+91${++national}`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "doNotWhatsapp", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, $8, now())`,
        [id, tenantId, objects.lead, name, phone, phone.slice(3), ownerId, extra.dnw === true]);
      return { id, phone };
    };
    const priya = await lead("Priya Sharma", nikhil.id);
    const minaLead = await lead("Kiran Rao", masked.id);
    const nobody = await lead("Ownerless Lead", null);

    // ---- Off by default ---------------------------------------------------------------------------
    const details = { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET };
    await refused(() => as(admin, () => createMetaConnection(admin, details)), "WHATSAPP_OFF", "off until a Super Admin turns it on");
    await refused(() => as(nikhil, () => unreadChats(nikhil)), "WHATSAPP_OFF", "no chat button data while off");
    const switches = async () => ((await getCurrentUserById(admin.id)) as any).moduleEntitlements;
    equal((await switches()).COMMUNICATIONS_WHATSAPP, "DISABLED", "a workspace nobody switched on is told WhatsApp is off");
    for (const id of [tenantId, otherTenantId]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), id]);
    equal((await switches()).COMMUNICATIONS_WHATSAPP, "ENABLED", "and that it is on once switched on");

    // ---- Connecting -------------------------------------------------------------------------------
    await refused(() => as(nikhil, () => createMetaConnection(nikhil, details)), "NOT_ALLOWED", "only admins connect");
    await refused(() => as(admin, () => createMetaConnection(admin, { ...details, appSecret: "some-other-app-secret" })), "APP_SECRET_INVALID", "a wrong app secret is found while connecting");
    await refused(() => as(admin, () => createMetaConnection(admin, { ...details, accountId: `99${n}` })), "ACCOUNT_NOT_FOUND", "a wrong account is found while connecting");
    const connection = await as(admin, () => createMetaConnection(admin, details));
    ok(connection.webhookPath.endsWith(connection.id) && connection.verifyToken.length >= 32, "webhook address and verify token are given");
    const stored = JSON.stringify(await q(`select * from "WhatsAppConnection" where id = $1`, [connection.id]));
    ok(!stored.includes(TOKEN) && !stored.includes(APP_SECRET) && !stored.includes(connection.verifyToken), "secrets are sealed in the database");
    const audits = JSON.stringify(await q(`select * from "AuditLog" where "tenantId" = $1`, [tenantId]));
    ok(audits.includes("WHATSAPP_CONNECTION") && !audits.includes(TOKEN) && !audits.includes(APP_SECRET), "connecting is audited without secrets");
    let settings = await as(admin, () => getWhatsAppSettings(admin));
    ok(!JSON.stringify(settings).includes(TOKEN) && !JSON.stringify(settings).includes(connection.verifyToken), "settings never return secrets");
    equal([settings.unknownNumbers, settings.connections.length, settings.connections[0].numbers.length], ["LIST", 1, 2], "one connection, two numbers, unknown numbers listed");
    const [first, second] = settings.connections[0].numbers as any[];
    equal([first.isDefault, second.isDefault], [true, false], "one default number");
    await refused(() => as(otherAdmin, () => createMetaConnection(otherAdmin, { ...details })), "ACCOUNT_IN_USE", "another workspace can't connect the same account");
    await refused(() => as(otherAdmin, () => checkConnection(otherAdmin, connection.id)), "NOT_FOUND", "another workspace can't reach the connection");
    await as(admin, () => checkConnection(admin, connection.id));

    // ---- Webhook address and signature --------------------------------------------------------------
    const params = (token: string) => new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "12345" });
    equal([await verifyWebhook(connection.id, params(connection.verifyToken)), await verifyWebhook(connection.id, params("wrong")), await verifyWebhook(randomUUID(), params(connection.verifyToken))], ["12345", null, null], "Meta's address check");
    const sign = (raw: Buffer, secret = APP_SECRET) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    const deliver = async (value: Record<string, unknown>, options: { field?: string; account?: string; process?: boolean } = {}) => {
      const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: options.account ?? WABA, changes: [{ field: options.field ?? "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PHONE_ID }, ...value } }] }] }));
      const received = await receiveWebhook(connection.id, raw, sign(raw));
      if (received.result === "STORED" && options.process !== false) {
        await processWebhookEvents({ eventId: received.eventId });
        // Another run on this database may have picked the event up first, as a second worker would.
        let state = "PENDING";
        for (let i = 0; i < 100 && state === "PENDING"; i++) {
          state = (await q(`select state from "WhatsAppWebhookEvent" where id = $1`, [received.eventId]))[0].state;
          if (state === "PENDING") await new Promise((resolve) => setTimeout(resolve, 50));
        }
        equal(state, "PROCESSED", "event processed");
      }
      return received;
    };
    let messageNumber = 0;
    const inbound = (from: { phone?: string; userId?: string; name?: string }, text: string, more: Record<string, unknown> = {}) => {
      const waId = from.phone?.replace("+", "");
      return {
        contacts: [{ profile: { name: from.name ?? "Customer" }, ...(waId ? { wa_id: waId } : {}), ...(from.userId ? { user_id: from.userId } : {}) }],
        messages: [{ id: `wamid.in.${n}.${++messageNumber}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text }, ...(waId ? { from: waId } : {}), ...(from.userId ? { from_user_id: from.userId } : {}), ...more }],
      };
    };
    const raw = Buffer.from("{}");
    equal([(await receiveWebhook(connection.id, raw, sign(raw, "forged-secret"))).result, (await receiveWebhook(connection.id, raw, null)).result, (await receiveWebhook(randomUUID(), raw, sign(raw))).result], ["REFUSED", "REFUSED", "REFUSED"], "forged, unsigned and unknown are refused");
    equal((await q(`select count(*)::int as c from "WhatsAppWebhookEvent" where "connectionId" = $1`, [connection.id]))[0].c, 0, "nothing refused is stored");

    // ---- Receiving ----------------------------------------------------------------------------------
    const hello = inbound({ phone: priya.phone, name: "Priya" }, "Hi, is admission open?");
    await deliver(hello);
    equal((await deliver(hello)).result, "IGNORED", "the same body again is ignored");
    await deliver({ ...hello, extra: 1 });
    const chats = await as(nikhil, () => listChats(nikhil, { view: "MINE" }));
    equal(chats.chats.map((chat) => [chat.name, chat.unread, chat.window.open, chat.preview.text]), [["Priya Sharma", true, true, "Hi, is admission open?"]], "the lead's owner sees one chat, one message");
    const chatId = chats.chats[0].id;
    equal((await q(`select count(*)::int as c from "WhatsAppMessage" where "conversationId" = $1`, [chatId]))[0].c, 1, "a repeated message is stored once");
    equal((await as(nikhil, () => unreadChats(nikhil))).unread, 1, "the owner's bubble shows 1");
    equal((await as(admin, () => unreadChats(admin))).unread, 0, "the admin's bubble doesn't count someone else's lead");
    const bell = async (userId: string) => q(`select title, message, data from "Notification" where "userId" = $1 and data ->> 'type' = 'WHATSAPP_MESSAGE' and "isRead" = false`, [userId]);
    equal((await bell(nikhil.id)).map((row) => row.message), ["From Priya Sharma"], "the owner is notified, without the message text");
    await deliver(inbound({ phone: priya.phone }, "Hello?"));
    equal([(await bell(nikhil.id)).length, (await bell(admin.id)).length], [1, 0], "a second message doesn't ring again");
    const events = await q(`select state, payload from "WhatsAppWebhookEvent" where "connectionId" = $1`, [connection.id]);
    ok(events.length >= 3 && events.every((row) => row.state === "PROCESSED" && row.payload === null), "processed events keep no content");

    // WhatsApp's times are whole seconds: a second message in the same second must still count.
    const sameTime = String(Math.floor(Date.now() / 1000));
    for (const text of ["One", "Two"]) {
      await deliver(inbound({ phone: priya.phone }, text, { timestamp: sameTime }));
      equal((await as(nikhil, () => unreadChats(nikhil))).unread, 1, `"${text}" is unread, whatever its time`);
      await as(nikhil, () => markChatRead(nikhil, chatId));
      equal([(await as(nikhil, () => unreadChats(nikhil))).unread, (await bell(nikhil.id)).length], [0, 0], "reading clears the count and the notification");
    }
    await deliver(inbound({ phone: priya.phone }, "Three"));

    // ---- Who can open it ------------------------------------------------------------------------------
    await refused(() => as(ravi, () => getChat(ravi, chatId)), "CHAT_NOT_FOUND", "another agent can't open the chat");
    equal((await as(ravi, () => listChats(ravi, {}))).chats.length, 0, "nor see it in a list");
    await refused(() => as(otherAdmin, () => getChat(otherAdmin, chatId)), "CHAT_NOT_FOUND", "nor another workspace");
    await refused(() => as(closed, () => listChats(closed, {})), "NOT_ALLOWED", "neither Leads nor Opportunities: no chats");
    equal((await as(reader, () => listChats(reader, {}))).chats.length, 1, "a read-only role can read");
    await refused(() => as(reader, () => sendChatMessage(reader, chatId, { kind: "TEXT", body: "x", idempotencyKey: "reader-key-1" })), "NOT_ALLOWED", "but not send");
    await deliver(inbound({ phone: minaLead.phone, name: minaLead.phone }, "Call me"));
    const minaChat = (await q(`select id from "WhatsAppConversation" where "leadId" = $1`, [minaLead.id]))[0].id;
    const hidden = JSON.stringify([await as(masked, () => listChats(masked, {})), await as(masked, () => getChat(masked, minaChat))]);
    ok(!hidden.includes(minaLead.phone.slice(3)) && hidden.includes('"phoneHidden":true'), "a masked user never gets the phone number");

    // ---- Older messages: 120 of one millisecond, by their microseconds, none left out and none twice ----
    const burst: string[] = Array.from({ length: 120 }, () => randomUUID());
    for (const [index, id] of burst.entries()) await q(`insert into "WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, status, source, "occurredAt") values ($1, $2, $3, 'IN', 'TEXT', 'Burst', 'RECEIVED', 'CUSTOMER', timestamptz '2020-01-01 10:00:00.123' + $4 * interval '1 microsecond')`, [id, tenantId, minaChat, index * 7]);
    const paged: string[] = [];
    let place: { at: string; id: string } | null = null;
    for (let page = 0; page < 5; page++) {
      const part: Awaited<ReturnType<typeof getChat>> = await as(admin, () => getChat(admin, minaChat, place));
      paged.unshift(...part.messages.map((message) => message.id));
      // As the browser gives the place back: whole milliseconds.
      place = { at: new Date(part.messages[0].at).toISOString(), id: part.messages[0].id };
      if (!part.hasMore) break;
    }
    equal(paged.filter((id) => burst.includes(id)), burst, "paging back shows every message once, in order");
    equal(new Set(paged).size, paged.length, "and repeats none");
    await q(`delete from "WhatsAppMessage" where id = any($1::text[])`, [burst]);
    equal((await as(masked, () => listChats(masked, { search: minaLead.phone.slice(-6) }))).chats.length, 0, "nor finds it by searching for the number");
    // Short pieces too (27 Dec 2026): the WhatsApp name here is the number itself, then an email address.
    const found = async (user: any, search: string) => (await as(user, () => listChats(user, { search }))).chats.length;
    equal([await found(masked, minaLead.phone.slice(-3)), await found(masked, minaLead.phone.slice(-1)), await found(admin, minaLead.phone.slice(-3))], [0, 0, 1], "nor by one to three of its digits, which find it for an admin");
    await q(`update "WhatsAppConversation" set "contactName" = 'kiran.hidden@example.test' where id = $1`, [minaChat]);
    const noEmail = { ...masked, role: { permissions: { ...maskedRole.permissions, fieldPermissions: { leads: { email: "hidden" } } } } } as any;
    equal([await found(noEmail, "kiran.hid"), await found(noEmail, "example"), await found(noEmail, "n@e"), await found(masked, "kiran.hid")], [0, 0, 0, 1], "a hidden email address isn't found by a part of it");
    equal([await found(noEmail, "kiran r"), await found(masked, "kiran r")], [1, 1], "the name still finds the chat");
    const noName = { ...masked, role: { permissions: { ...maskedRole.permissions, fieldPermissions: { leads: { name: "hidden" } } } } } as any;
    equal([await found(noName, "kiran"), await found(noName, minaLead.phone.slice(-6))], [0, 1], "a hidden name isn't found, the number they may see is");
    await q(`update "WhatsAppConversation" set "contactName" = $2 where id = $1`, [minaChat, minaLead.phone]);
    equal((await as(admin, () => listChats(admin, { search: priya.phone.slice(-6) }))).chats.length, 1, "an admin finds a chat by number");
    equal([(await as(admin, () => unreadChats(admin))).isAdmin, (await as(nikhil, () => unreadChats(nikhil))).isAdmin, (await as(admin, () => listChats(admin, { view: "ALL" }))).chats.length], [true, false, 2], "an admin's list has every owner's chats");

    // ---- Free text -------------------------------------------------------------------------------------
    const send = (user: any, id: string, body: string, key: string = randomUUID()) => as(user, () => sendChatMessage(user, id, { kind: "TEXT", body, idempotencyKey: key }));
    const status = async (id: string) => (await q(`select status, "errorCode" from "WhatsAppMessage" where id = $1`, [id]))[0];
    const key = randomUUID();
    const one = await send(nikhil, chatId, "Yes, it is.", key);
    equal([(await send(nikhil, chatId, "Yes, it is.", key)).messageId, sent.length], [one.messageId, 1], "the same request twice sends once");
    equal([sent[0].to, sent[0].type, sent[0].text.body, sent[0].biz_opaque_callback_data], [priya.phone, "text", "Yes, it is.", one.messageId], "what Meta gets");
    equal(await status(one.messageId), { status: "ACCEPTED", errorCode: null }, "accepted by Meta");
    const providerId = (await q(`select "providerMessageId" as p from "WhatsAppMessage" where id = $1`, [one.messageId]))[0].p;
    const update = (state: string, more: Record<string, unknown> = {}) => ({ statuses: [{ id: providerId, status: state, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: priya.phone.replace("+", ""), biz_opaque_callback_data: one.messageId, ...more }] });
    await deliver(update("read", { pricing: { billable: false, category: "service" } }));
    await deliver(update("delivered"));
    await deliver(update("sent"));
    equal((await status(one.messageId)).status, "READ", "late updates never move a message back");
    await refused(() => send(nikhil, chatId, "   "), "TEXT_REQUIRED", "an empty message");
    await refused(() => send(nikhil, chatId, "x".repeat(4097)), "TEXT_TOO_LONG", "a message over Meta's limit");

    // ---- When Meta doesn't answer, or refuses ------------------------------------------------------------
    answer = "LOST";
    const lost = await send(nikhil, chatId, "Lost answer");
    equal(await status(lost.messageId), { status: "UNKNOWN", errorCode: "NO_ANSWER" }, "no answer: not confirmed");
    answer = "OK";
    const before = sent.length;
    await q(`update "WhatsAppMessage" set "nextAttemptAt" = now() - interval '1 hour' where id = $1`, [lost.messageId]);
    await sendDueMessages();
    equal(sent.length, before, "and it is never sent again by itself");
    await deliver({ statuses: [{ id: "wamid.late", status: "delivered", timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: lost.messageId }] });
    equal((await status(lost.messageId)).status, "DELIVERED", "Meta's later update settles it");
    answer = "RATE";
    const busy = await send(nikhil, chatId, "Too many");
    equal(await status(busy.messageId), { status: "QUEUED", errorCode: "RATE_LIMITED" }, "a rate limit waits");
    answer = "OK";
    await q(`update "WhatsAppMessage" set "nextAttemptAt" = now() where id = $1`, [busy.messageId]);
    await sendDueMessages();
    equal((await status(busy.messageId)).status, "ACCEPTED", "and the worker sends it later");
    answer = "NO_DNS";
    const offline = await send(nikhil, chatId, "Never left");
    equal((await status(offline.messageId)).status, "QUEUED", "a message that never left is tried again");
    answer = "REFUSED";
    const refusedMessage = await send(nikhil, chatId, "Not on WhatsApp");
    equal(await status(refusedMessage.messageId), { status: "FAILED", errorCode: "NOT_REACHABLE" }, "a refusal fails with its reason");
    ok((await as(nikhil, () => getChat(nikhil, chatId))).messages.some((message) => message.error?.includes("may not be on WhatsApp")), "shown in plain words");
    answer = "SLOW";
    const race = (await q(`insert into "WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, status, source, "nextAttemptAt", "occurredAt") values ($1, $2, $3, 'OUT', 'TEXT', 'Race', 'QUEUED', 'USER', now(), now()) returning id`, [randomUUID(), tenantId, chatId]))[0].id;
    const raceStart = sent.length;
    await Promise.all([1, 2, 3, 4].map(() => dispatchMessage(tenantId, race)));
    equal(sent.length - raceStart, 1, "four senders at once send once");
    answer = "OK";
    await q(`update "WhatsAppMessage" set status = 'SENDING', "claimId" = 'x', "leaseExpiresAt" = now() - interval '1 second', "providerMessageId" = null where id = $1`, [race]);
    await sendDueMessages();
    equal((await status(race)).status, "UNKNOWN", "a sender that died leaves the message not confirmed");
    answer = "TOKEN";
    await send(nikhil, chatId, "Signed out");
    settings = await as(admin, () => getWhatsAppSettings(admin));
    equal([settings.connections[0].health, settings.connections[0].healthCode], ["ERROR", "TOKEN_INVALID"], "an expired token shows on the connection");
    answer = "OK";
    await as(admin, () => updateConnection(admin, connection.id, { accessToken: TOKEN }));
    equal((await as(admin, () => getWhatsAppSettings(admin))).connections[0].health, "OK", "a new token clears it");

    // ---- Templates ----------------------------------------------------------------------------------------
    templates = [
      { id: "1", name: "welcome", language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "Hello {{1}}, this is {{2}}." }, { type: "FOOTER", text: "Smoke School" }] },
      { id: "2", name: "offer", language: "en_US", category: "MARKETING", status: "APPROVED", components: [{ type: "BODY", text: "New batch starts soon." }] },
      { id: "3", name: "waiting", language: "en", category: "UTILITY", status: "PENDING", components: [{ type: "BODY", text: "Not yet" }] },
      { id: "4", name: "Bad Name!", language: "en", category: "UTILITY", status: "APPROVED", components: [] },
    ];
    equal(await as(admin, () => syncTemplates(admin, connection.id)), { synced: 3, skipped: 1 }, "templates come over two pages");
    const all = await as(admin, () => listTemplatesForAdmin(admin));
    const welcome = all.find((row) => row.name === "welcome")!, offer = all.find((row) => row.name === "offer")!;
    await refused(() => as(admin, () => updateTemplate(admin, welcome.id, { variables: { "body.9": { source: "lead.name" } } })), "TEMPLATE_VARIABLES_INVALID", "only real blanks can be mapped");
    await as(admin, () => updateTemplate(admin, welcome.id, { variables: { "body.1": { source: "lead.firstName" }, "body.2": { source: "owner.name" } } }));
    await as(admin, () => syncTemplates(admin, connection.id));
    const usable = await as(nikhil, () => listTemplatesForChat(nikhil, { numberId: first.id, leadId: priya.id }));
    equal(usable.map((row) => [row.name, row.values]), [["offer", {}], ["welcome", { "body.1": "Priya", "body.2": "Nikhil Owner" }]], "approved ones, filled for the lead; a sync keeps the mapping");
    // Written in the CRM and sent to Meta for review (owner, 23 Dec 2026).
    const draft = { name: "fee_reminder", language: "en", category: "UTILITY", header: "Fees for {{1}}", body: "Hi {{1}}, your fee is due on Friday.", footer: "Smoke School", buttons: [{ type: "QUICK_REPLY", text: "Call me" }], examples: { "header.1": "MBA", "body.1": "Asha" }, variables: { "body.1": { source: "lead.firstName" } } };
    await refused(() => as(nikhil, () => createTemplate(nikhil, connection.id, draft)), "NOT_ALLOWED", "only an admin writes a template");
    await refused(() => as(admin, () => createTemplate(admin, connection.id, { ...draft, body: "{{1}} hello" })), "TEMPLATE_DRAFT_INVALID", "a draft Meta would refuse isn't sent");
    await refused(() => as(admin, () => createTemplate(admin, connection.id, { ...draft, variables: { "body.7": { source: "lead.name" } } })), "TEMPLATE_VARIABLES_INVALID", "only the draft's own blanks can be mapped");
    equal(createdTemplates.length, 0, "nothing reached Meta so far");
    const written = await as(admin, () => createTemplate(admin, connection.id, draft));
    ok(written.created && written.template.status === "PENDING" && written.template.variables["body.1"]?.source === "lead.firstName" && written.template.blockedReason, "kept like a synced template, waiting for Meta, with its mapping");
    equal([createdTemplates[0].name, createdTemplates[0].components[0].example, createdTemplates[0].components[1].example], ["fee_reminder", { header_text: ["MBA"] }, { body_text: [["Asha"]] }], "Meta gets the examples");
    equal(await as(admin, () => createTemplate(admin, connection.id, { ...draft, name: "taken_name" })), { created: false, reason: "Name already used: Pick another name." }, "Meta's refusal comes back in its own words");
    equal((await q(`select count(*)::int as n from "WhatsAppTemplate" where "tenantId" = $1 and name in ('fee_reminder', 'taken_name')`, [tenantId]))[0].n, 1, "a refused template isn't kept");
    equal((await q(`select count(*)::int as n from "AuditLog" where "entityType" = 'WHATSAPP_TEMPLATE' and action = 'CREATE'`))[0].n, 1, "writing a template is in the audit log");
    const template = (user: any, id: string, templateId: string, values: Record<string, string>) => as(user, () => sendChatMessage(user, id, { kind: "TEMPLATE", templateId, values, idempotencyKey: randomUUID() }));
    await refused(() => template(nikhil, chatId, welcome.id, { "body.1": "Priya" }), "FIELDS_REQUIRED", "every blank must be filled");
    const templated = await template(nikhil, chatId, welcome.id, { "body.1": "Priya", "body.2": "Nikhil" });
    equal([sent.at(-1)!.template.name, sent.at(-1)!.template.language.code, sent.at(-1)!.template.components], ["welcome", "en", [{ type: "body", parameters: [{ type: "text", text: "Priya" }, { type: "text", text: "Nikhil" }] }]], "the template Meta gets");
    equal((await q(`select body from "WhatsAppMessage" where id = $1`, [templated.messageId]))[0].body, "Hello Priya, this is Nikhil.\n\nSmoke School", "the chat keeps the words that were sent");
    await deliver({ event: "PAUSED", message_template_name: "offer", message_template_language: "en_US" }, { field: "message_template_status_update" });
    await refused(() => template(nikhil, chatId, offer.id, {}), "TEMPLATE_UNAVAILABLE", "a template Meta paused can't be sent");
    await deliver({ event: "APPROVED", message_template_name: "offer", message_template_language: "en_US" }, { field: "message_template_status_update" });

    // ---- 24 hours, Do not WhatsApp, STOP ------------------------------------------------------------------
    await q(`update "WhatsAppConversation" set "lastInboundAt" = now() - interval '24 hours 1 minute' where id = $1`, [chatId]);
    await refused(() => send(nikhil, chatId, "Too late"), "WINDOW_CLOSED", "free text stops after 24 hours");
    const closedChat = await as(nikhil, () => getChat(nikhil, chatId));
    equal([closedChat.canText, closedChat.canTemplate], [false, true], "a template is still offered");
    await template(nikhil, chatId, offer.id, {});
    await deliver(inbound({ phone: priya.phone }, "STOP"));
    equal((await as(nikhil, () => getChat(nikhil, chatId))).canText, true, "STOP is a message: answers are open again");
    await send(nikhil, chatId, "Understood, no more updates.");
    await refused(() => template(nikhil, chatId, offer.id, {}), "OPTED_OUT", "after STOP, no templates");
    await deliver(inbound({ phone: priya.phone }, "start"));
    await template(nikhil, chatId, offer.id, {});
    // What a privacy deletion kept is lifted by START too; a block an admin added isn't.
    const blockedBy = async (reason: string) => { await q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") select gen_random_uuid()::text, "tenantId", 'WHATSAPP', "contactPhone", $2, now() from "WhatsAppConversation" where id = $1`, [chatId, reason]); };
    await blockedBy("Manual suppression");
    await deliver(inbound({ phone: priya.phone }, "start"));
    await refused(() => template(nikhil, chatId, offer.id, {}), "OPTED_OUT", "START doesn't lift an admin's block");
    await q(`delete from "CommunicationSuppression" where channel = 'WHATSAPP' and address = (select "contactPhone" from "WhatsAppConversation" where id = $1)`, [chatId]);
    await blockedBy("Privacy request");
    await refused(() => template(nikhil, chatId, offer.id, {}), "OPTED_OUT", "what a privacy deletion kept stops templates");
    await deliver(inbound({ phone: priya.phone }, "start"));
    await template(nikhil, chatId, offer.id, {});
    // The same from a tapped button: "Stop" under a marketing template arrives as a button answer, not as text.
    await deliver(inbound({ phone: priya.phone }, "", { type: "button", button: { text: "Stop", payload: "stop" } }));
    await refused(() => template(nikhil, chatId, offer.id, {}), "OPTED_OUT", "a tapped Stop button stops templates too");
    await deliver(inbound({ phone: priya.phone }, "", { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "1", title: "Start" } } }));
    await template(nikhil, chatId, offer.id, {});
    await q(`update "Lead" set "doNotWhatsapp" = true where id = $1`, [priya.id]);
    await refused(() => send(nikhil, chatId, "x"), "DO_NOT_WHATSAPP", "Do not WhatsApp stops answers too");
    await q(`update "Lead" set "doNotWhatsapp" = false where id = $1`, [priya.id]);

    // ---- Read marks and the timeline ------------------------------------------------------------------------
    await as(nikhil, () => markChatRead(nikhil, chatId));
    equal([(await as(nikhil, () => unreadChats(nikhil))).unread, (await bell(nikhil.id)).length], [0, 0], "opening a chat clears its bubble and notification");
    const timeline = await q(`select a.id, a.outcome, a.notes, a."createdAt", a."createdBy", m.status, m.direction, m."occurredAt", m."sentBy" from "Activity" a join "WhatsAppMessage" m on m."activityId" = a.id where a."leadId" = $1`, [priya.id]);
    const chatMessages = await q(`select id, "occurredAt" from "WhatsAppMessage" where "conversationId" = $1`, [chatId]);
    const chatMessagesAt = new Map<string, Date>(chatMessages.map((message: any) => [message.id, message.occurredAt]));
    equal([timeline.length, new Set(timeline.map((entry: any) => entry.id)).size, (await q(`select count(*)::int as c from "Activity" where "leadId" = $1`, [priya.id]))[0].c], [chatMessages.length, chatMessages.length, chatMessages.length],
      "each message, sent or received, has its own entry on the lead's timeline");
    const word: Record<string, string> = { RECEIVED: "Received", ACCEPTED: "Sent", SENT: "Sent", DELIVERED: "Delivered", READ: "Read", FAILED: "Not delivered", UNKNOWN: "Not confirmed", QUEUED: "Waiting to send", SENDING: "Sending" };
    ok(timeline.every((entry: any) => entry.outcome === word[entry.status] && new Date(entry.createdAt).getTime() === new Date(entry.occurredAt).getTime()), `each says how far its message got, at the message's own time: ${JSON.stringify(timeline.filter((entry: any) => entry.outcome !== word[entry.status] || new Date(entry.createdAt).getTime() !== new Date(entry.occurredAt).getTime()).map((entry: any) => [entry.status, entry.outcome, entry.direction, entry.createdAt, entry.occurredAt]))}`);
    ok(["Read", "Not delivered", "Received"].every((outcome) => timeline.some((entry: any) => entry.outcome === outcome)), "among them one read, one not delivered and one received");
    ok(timeline.every((entry: any) => entry.notes === null) && !JSON.stringify(timeline).includes("admission"), "and no message text is copied into the entry");
    ok(timeline.filter((entry: any) => entry.sentBy).every((entry: any) => entry.createdBy === entry.sentBy), "a message a person sent is theirs on the timeline");
    // The lead's Activity tab: one line for each message, with its latest status and what was said.
    const feed = (await as(admin, () => getRecordFeedForUser(admin, "LEAD", priya.id, { limit: 50 }))).items.filter((entry: any) => entry.title === "WhatsApp");
    const line = (match: (entry: any) => boolean) => feed.find(match) as any;
    const readLine = line((entry) => entry.outcome?.label === "Read");
    equal([feed.length, feed.every((entry: any) => !!entry.whatsapp && entry.history.length === 0)], [chatMessages.length, true], "the Activity tab has a line for each message, with the message behind it");
    equal([readLine.excerpt, readLine.addedBy.text, readLine.details.filter((detail: any) => ["Sent", "Delivered", "Read"].includes(detail.label)).map((detail: any) => [detail.label, detail.type, !!detail.value])],
      ["Yes, it is.", nikhil.name ?? readLine.addedBy.text, [["Sent", "DATETIME", true], ["Delivered", "DATETIME", true], ["Read", "DATETIME", true]]], "a read message says so, with its text and the time of each step");
    const failedLine = line((entry) => entry.outcome?.label === "Not delivered");
    ok(failedLine.details.some((detail: any) => detail.label === "Not delivered" && String(detail.value).length > 10) && failedLine.outcome.tone === "danger", "one that failed says why");
    const receivedLine = line((entry) => entry.outcome?.label === "Received");
    equal([receivedLine.addedBy.text, receivedLine.details.some((detail: any) => detail.label === "Received" && detail.type === "DATETIME"), typeof receivedLine.excerpt], ["From the lead", true, "string"], "a received one says when it came");
    const templateLine = line((entry) => entry.excerpt === "Template: Welcome");
    equal([templateLine.excerpt, templateLine.whatsapp.message.body.includes("Hello Priya")], ["Template: Welcome", true], "a template's line names the template; its words are in the message");
    ok(feed.every((entry: any) => new Date(entry.at).getTime() === new Date(chatMessagesAt.get(entry.whatsapp.message.id)!).getTime()), "each line stands at its message's own time");

    // Entries made before 25 Dec 2026: one a day with counts. They are split up at the next message.
    const [dayEntry, ...rest] = timeline.sort((a: any, b: any) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime() || String(a.id).localeCompare(String(b.id)));
    await q(`update "WhatsAppMessage" set "activityId" = $2 where "conversationId" = $1`, [chatId, dayEntry.id]);
    await q(`delete from "Activity" where id = any($1::text[])`, [rest.map((entry: any) => entry.id)]);
    await q(`update "Activity" set outcome = '3 received, 2 sent' where id = $1`, [dayEntry.id]);
    await deliver(inbound({ phone: priya.phone, name: "Priya" }, "One more question"));
    const split = await q(`select a.id, a.outcome, m.status from "Activity" a join "WhatsAppMessage" m on m."activityId" = a.id where a."leadId" = $1`, [priya.id]);
    equal([split.length, new Set(split.map((entry: any) => entry.id)).size, split.every((entry: any) => entry.outcome === word[entry.status]), split.some((entry: any) => entry.id === dayEntry.id)], [chatMessages.length + 1, chatMessages.length + 1, true, true],
      "a day's old entry is split into one for each message, and keeps its place as the first one's");
    await as(nikhil, () => markChatRead(nikhil, chatId));

    // ---- A chat we start -------------------------------------------------------------------------------------
    const started = await lead("Fresh Lead", nikhil.id);
    const open = await as(nikhil, () => openLeadChat(nikhil, { leadId: started.id, numberId: second.id }));
    equal((await as(nikhil, () => openLeadChat(nikhil, { leadId: started.id }))).conversationId, open.conversationId, "opening again finds the same chat");
    equal((await as(nikhil, () => listChats(nikhil, {}))).chats.some((chat) => chat.id === open.conversationId), false, "an empty chat isn't listed");
    await refused(() => send(nikhil, open.conversationId, "Hi"), "WINDOW_CLOSED", "a first message must be a template");
    await template(nikhil, open.conversationId, offer.id, {});
    await refused(() => as(ravi, () => openLeadChat(ravi, { leadId: started.id })), "LEAD_NOT_FOUND", "not for someone else's lead");
    // The lead's number is corrected: its WhatsApp button must not reopen the chat with the old number.
    const corrected = `+91${++national}`;
    await q(`update "Lead" set phone = $2, "phoneNational" = $3 where id = $1`, [started.id, corrected, corrected.slice(3)]);
    const reopened = await as(nikhil, () => openLeadChat(nikhil, { leadId: started.id }));
    equal([reopened.conversationId !== open.conversationId, (await q(`select "contactPhone" from "WhatsAppConversation" where id = $1`, [reopened.conversationId]))[0].contactPhone], [true, corrected], "after a lead's number changes, its WhatsApp button opens a chat with the new number");
    equal((await as(nikhil, () => openLeadChat(nikhil, { leadId: started.id }))).conversationId, reopened.conversationId, "and finds that chat again");
    const noPhone = await lead("No Phone", nikhil.id);
    await q(`update "Lead" set phone = null, "phoneCountryCode" = null, "phoneNational" = null where id = $1`, [noPhone.id]);
    await refused(() => as(nikhil, () => openLeadChat(nikhil, { leadId: noPhone.id })), "LEAD_HAS_NO_PHONE", "a lead without a number");

    // ---- A customer without a phone number (WhatsApp usernames) ------------------------------------------------
    const userId = `IN.${n}.anita`;
    await deliver(inbound({ userId, name: "Anita" }, "Hello from my username"));
    const unknown = (await as(admin, () => listChats(admin, { view: "UNKNOWN" }))).chats;
    equal(unknown.map((chat) => [chat.name, chat.phone, chat.unread]), [["Anita", null, true]], "listed under unknown numbers");
    equal([(await as(admin, () => unreadChats(admin))).unread, (await bell(admin.id)).map((row) => row.message)], [1, ["From Anita"]], "admins get it when there is no lead");
    equal((await as(nikhil, () => listChats(nikhil, { view: "UNKNOWN" }))).chats.length, 0, "agents who see only their own leads don't");
    await send(admin, unknown[0].id, "Hello Anita");
    equal([sent.at(-1)!.recipient, sent.at(-1)!.to], [userId, undefined], "answered by WhatsApp id");
    await deliver(inbound({ userId }, "STOP"));
    await refused(() => template(admin, unknown[0].id, offer.id, {}), "OPTED_OUT", "STOP works without a phone number");
    const anita = await lead("Anita Desai", nikhil.id);
    // We had written to the same person by number; then they answer and Meta shows both.
    const byNumber = await as(nikhil, () => openLeadChat(nikhil, { leadId: anita.id, numberId: first.id }));
    await template(nikhil, byNumber.conversationId, offer.id, {});
    await deliver(inbound({ userId, phone: anita.phone, name: "Anita" }, "It's me"));
    const joined = await q(`select id, "leadId", "contactPhone", "contactUserId", (select count(*)::int from "WhatsAppMessage" m where m."conversationId" = c.id) as messages from "WhatsAppConversation" c where c."tenantId" = $1 and (c."contactUserId" = $2 or c."contactPhone" = $3)`, [tenantId, userId, anita.phone]);
    equal(joined.map((row) => [row.leadId, row.contactPhone, row.contactUserId, row.messages]), [[anita.id, anita.phone, userId, 5]], "both chats become one, on the lead");
    const stranger = `IN.${n}.stranger`;
    await deliver(inbound({ userId: stranger, phone: anita.phone, name: "New owner" }, "I have this number now"));
    equal((await q(`select "contactPhone" from "WhatsAppConversation" where "tenantId" = $2 and "contactUserId" = $1`, [userId, tenantId]))[0].contactPhone, null, "a number that passed to someone else starts a new chat");
    await deliver({ messages: [{ id: `wamid.sys.${n}`, type: "system", timestamp: "1", from_user_id: stranger, system: { type: "user_changed_user_id", previous_user_id: stranger, user_id: `${stranger}.2` } }] });
    equal((await q(`select count(*)::int as c from "WhatsAppConversation" where "tenantId" = $2 and "contactUserId" = $1`, [`${stranger}.2`, tenantId]))[0].c, 1, "a changed WhatsApp id keeps its chat");

    // ---- Files ------------------------------------------------------------------------------------------------
    {
    const media = async (id: string) => (await q(`select kind, body, status, media, "errorCode" from "WhatsAppMessage" where id = $1`, [id]))[0];
    const upload = (name: string, bytes: Buffer, caption = "", idempotencyKey: string = randomUUID(), voice = false) => { const form = new FormData(); if (voice) form.set("voice", "true"); form.set("file", new File([new Uint8Array(bytes)], name)); form.set("caption", caption); form.set("idempotencyKey", idempotencyKey); return as(nikhil, () => sendChatFile(nikhil, chatId, form)); };
    await deliver(inbound({ phone: priya.phone, name: "Priya" }, "Send me the fee sheet"));
    const chatId = (await q(`select id from "WhatsAppConversation" where "tenantId" = $1 and "contactPhone" = $2 order by "lastMessageAt" desc limit 1`, [tenantId, priya.phone]))[0].id;
    const fileKey = randomUUID();
    const pdf = await upload("Fee sheet ../2026.pdf", Buffer.from("%PDF-1.7 fees"), "Here it is", fileKey);
    const last = () => sent.at(-1) as any;
    equal([uploads.at(-1)?.type, last().type, last().document.caption, last().document.filename.endsWith(".pdf"), (await media(pdf.messageId)).status], ["application/pdf", "document", "Here it is", true, "ACCEPTED"], "a document goes to Meta, then to the customer");
    const sentBefore = sent.length;
    equal([(await upload("Fee sheet ../2026.pdf", Buffer.from("%PDF-1.7 fees"), "Here it is", fileKey)).messageId, sent.length], [pdf.messageId, sentBefore], "the same request twice sends one file");
    const opened = async (messageId: string, range?: { start: number; end: number }) => {
      const file = await as(nikhil, () => readChatFile(nikhil, chatId, messageId));
      return { size: file.size, bytes: Buffer.from(await new Response(await file.open(range)).arrayBuffer()) };
    };
    const openedPdf = await opened(pdf.messageId);
    equal([openedPdf.bytes.toString(), openedPdf.size, (await opened(pdf.messageId, { start: 1, end: 3 })).bytes.toString()], ["%PDF-1.7 fees", 13, "PDF"], "the file can be opened from the chat, whole or a part of it");
    await refused(() => as(ravi, () => readChatFile(ravi, chatId, pdf.messageId)), "CHAT_NOT_FOUND", "not by someone who can't open the lead");
    await refused(() => as(otherAdmin, () => readChatFile(otherAdmin, chatId, pdf.messageId)), "CHAT_NOT_FOUND", "not from another workspace");
    const opus = (channels: number) => Buffer.concat([Buffer.from("OggS"), Buffer.alloc(22), Buffer.from([1, 19]), Buffer.from("OpusHead"), Buffer.from([1, channels]), Buffer.alloc(40)]);
    await upload("Voice message.ogg", opus(1), "", randomUUID(), true);
    equal([uploads.at(-1)?.type, last().type, last().audio.voice, "caption" in last().audio], ["audio/ogg", "audio", true, false], "a recording goes out as a voice message");
    await upload("song.ogg", opus(1));
    equal([last().type, last().audio.voice], ["audio", undefined], "an attached audio file doesn't");
    await upload("Voice message.ogg", opus(2), "", randomUUID(), true);
    equal(last().audio.voice, undefined, "nor does one WhatsApp wouldn't take as a voice message");
    await refused(() => upload("photo.png", Buffer.from("<html>")), "FILE_CONTENT", "a file posing as a photo is refused");
    await refused(() => upload("setup.exe", Buffer.from("MZ")), "FILE_TYPE", "a program is refused");
    await refused(() => upload("photo.png", PNG, "x".repeat(1025)), "CAPTION_TOO_LONG", "a caption has a limit");
    answer = "REFUSED";
    const sentSoFar = sent.length;
    equal([(await media((await upload("photo.png", PNG)).messageId)).errorCode, sent.length], ["FILE_REFUSED", sentSoFar], "a file Meta refuses is never sent as a message");
    answer = "OK";
    const receive = async (type: string, id: string) => { await deliver({ contacts: [{ wa_id: priya.phone.slice(1), profile: { name: "Priya" } }], messages: [{ id: `wamid.file.${n}.${id}`, from: priya.phone.slice(1), timestamp: String(Math.floor(Date.now() / 1000)), type, [type]: { id: `media-in-${id}`, mime_type: "image/png", caption: type === "image" ? "My marksheet" : undefined } }] }); return (await q(`select id from "WhatsAppMessage" where "tenantId" = $1 and "providerMessageId" = $2`, [tenantId, `wamid.file.${n}.${id}`]))[0].id; };
    const ids = { photo: await receive("image", "photo"), voice: await receive("audio", "voice"), posing: await receive("image", "posing"), page: await receive("document", "page"), gone: await receive("image", "gone"), elsewhere: await receive("image", "elsewhere") };
    equal((await media(ids.photo)).media.state, "PENDING", "a received file is on its way at first");
    await fetchReceivedFiles({ tenantId, limit: 20 });
    const got = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([key, id]) => { const row = (await media(id)).media; return [key, [row.state, row.mimeType ?? null]]; })));
    equal(got, { photo: ["READY", "image/png"], voice: ["READY", "audio/ogg"], posing: ["READY", null], page: ["READY", null], gone: ["PENDING", "image/png"], elsewhere: ["PENDING", "image/png"] }, "copied from Meta; only real photos and sound may show in the page; the token never goes to another address");
    equal((await opened(ids.photo)).bytes.equals(PNG), true, "a received photo opens");
    await q(`update "WhatsAppMessage" set media = media || '{"attempts": 7, "nextAt": "2020-01-01T00:00:00Z"}' where id = $1`, [ids.gone]);
    await fetchReceivedFiles({ tenantId, limit: 20 });
    equal((await media(ids.gone)).media.state, "FAILED", "after eight tries the chat says the file couldn't be fetched");
    equal(Number((await q(`select count(*)::int as c from "FileObject" where "tenantId" = $1 and "entityType" = 'WHATSAPP_MESSAGE'`, [tenantId]))[0].c) >= 5, true, "files count towards the workspace's storage");
    // A chat that sent more in a day than anyone does: the message is kept, the file isn't copied.
    await q(`update "WhatsAppMessage" set media = media || '{"size": 400000000}' where id = $1`, [ids.photo]);
    const capped = await receive("image", "capped");
    await fetchReceivedFiles({ tenantId, limit: 20 });
    equal([(await media(capped)).media.state, (await media(capped)).media.reason], ["NOT_DOWNLOADED", "DAILY_LIMIT"], "past the day's limit a received file is not downloaded");
    ok((await as(nikhil, () => getChat(nikhil, chatId))).messages.find((message) => message.id === capped)?.file?.reason?.includes("Not downloaded"), "and the chat says why");
    await fetchReceivedFiles({ tenantId, limit: 20 });
    equal((await media(capped)).media.state, "NOT_DOWNLOADED", "nor is it tried again");
    await q(`update "WhatsAppMessage" set media = media || '{"size": 72}' where id = $1`, [ids.photo]);

    }

    // ---- Automations --------------------------------------------------------------------------------------------
    {
      const offered = await as(admin, () => listTemplatesForAutomations(admin));
      equal([offered.templates.map((row) => row.name).includes(welcome.name), offered.numbers.length], [true, 2], "the builder offers sendable templates and both numbers");
      await refused(() => as(reader, () => listTemplatesForAutomations(reader)), "NOT_ALLOWED", "not to someone who can't edit automations");
      const step = (data: Record<string, unknown>, listId: string) => ({ name: `WhatsApp ${randomUUID()}`, trigger: { type: listId }, workflow: { nodes: [{ id: "t", data: { type: "trigger", label: "Trigger" } }, { id: "w", data: { type: "send_whatsapp_template", label: "Send", ...data } }, { id: "tag", data: { type: "tag_lead", label: "Tag", value: "after-whatsapp" } }], edges: [{ id: "1", source: "t", target: "w" }, { id: "2", source: "w", target: "tag" }] } });
      const make = (data: Record<string, unknown>, trigger = "LEAD_CREATED") => as(admin, () => createAutomationForTenant(admin, step(data, trigger)));
      const variables = { "body.1": { source: "lead.firstName" }, "body.2": { source: "owner.name" } };
      const invalid = async (data: Record<string, unknown>, problem: string, label: string) => refused(() => make(data), `AUTOMATION_WHATSAPP_STEP_INVALID:${problem}`, label);
      await invalid({}, "TEMPLATE_REQUIRED", "can't go live without a template");
      await invalid({ templateId: randomUUID() }, "TEMPLATE_UNAVAILABLE", "nor with a template that isn't there");
      await invalid({ templateId: welcome.id, variables: { "body.1": variables["body.1"], "body.2": { source: "text", value: " " } } }, "BLANKS_REQUIRED", "nor with an empty blank");
      await invalid({ templateId: welcome.id, variables, numberId: randomUUID() }, "NUMBER_UNAVAILABLE", "nor from a number that isn't there");

      const automation = await make({ templateId: welcome.id, variables, anyTime: true });
      const run = async (target: { id: string }) => {
        await as(admin, () => runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", target.id, { id: target.id, name: "Old copy" }));
        const execution = (await q(`select status, error, "executionLog" as log from "AutomationExecution" where "automationId" = $1 and "entityId" = $2 order by "startedAt" desc limit 1`, [automation.id, target.id]))[0];
        return { status: execution?.status, error: execution?.error, result: execution?.log?.steps?.find((item: any) => item.node === "w")?.result };
      };
      const messages = (leadId: string) => q(`select m.id, m.status, m.source, m."sentBy", m.body from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where c."leadId" = $1`, [leadId]);
      // Another run's worker on this database may be the one that sends it.
      const settled = async (id: string) => { for (let i = 0; i < 100; i++) { await sendDueMessages(); const state = (await status(id)).status; if (state !== "QUEUED" && state !== "SENDING") return state; await new Promise((resolve) => setTimeout(resolve, 50)); } return "STILL WAITING"; };
      const sana = await lead("Sana Khan", nikhil.id);
      equal(await run(sana), { status: "COMPLETED", error: null, result: `Template queued: ${welcome.name}` }, "the step queues the template");
      const queued = await messages(sana.id);
      equal([queued.length, queued[0].source, queued[0].sentBy, queued[0].body.includes("Sana") && queued[0].body.includes("Nikhil Owner")], [1, "AUTOMATION", null, true], "one message, filled from the lead as it is now");
      equal(await settled(queued[0].id), "ACCEPTED", "the worker sends it");
      equal((await q(`select a.outcome from "Activity" a where a."leadId" = $1`, [sana.id])).map((entry: any) => entry.outcome), ["Sent"], "and it's on the lead's timeline, as sent");
      const marked = await lead("Marked Lead", nikhil.id, { dnw: true });
      equal(await run(marked), { status: "COMPLETED", error: null, result: "Not sent: This lead is marked Do not WhatsApp." }, "Do not WhatsApp is respected and the run carries on");
      equal([(await messages(marked.id)).length, (await q(`select 1 from "WhatsAppConversation" where "leadId" = $1`, [marked.id])).length], [0, 0], "nothing is left behind");
      equal((await q(`select tags from "Lead" where id = $1`, [marked.id]))[0].tags, ["after-whatsapp"], "the next step ran");
      const ownerless = await lead("No Owner", null);
      equal((await run(ownerless)).result, "Not sent: A blank of the template has no value on this lead.", "an empty blank is never sent");
      await q(`update "AutomationV2" set "isActive" = false where id = $1`, [automation.id]);

      // At night the run waits, then sends once.
      const zone = (hour: number) => { const offset = ((hour - new Date().getUTCHours() + 36) % 24) - 12; return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`; };
      const clock = (hour: number) => q(`update "TenantConfig" set "featureFlags" = jsonb_set("featureFlags", '{generalSettings,timezone}', to_jsonb($2::text)) where "tenantId" = $1`, [tenantId, zone(hour)]).finally(() => forgetWorkspaceSetup(tenantId));
      await clock(2);
      const nightly = await make({ templateId: welcome.id, variables });
      const late = await lead("Late Lead", nikhil.id);
      await as(admin, () => runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", late.id, { id: late.id }));
      const waitingRun = await q(`select id, "runAt" from "AutomationQueue" where "automationId" = $1 and status = 'PENDING'`, [nightly.id]);
      equal([waitingRun.length, (await messages(late.id)).length], [1, 0], "at 2 am nothing is sent; the step waits");
      equal(Math.round((new Date(waitingRun[0].runAt).getTime() - Date.now()) / 3_600_000) >= 6, true, "until 9 am");
      await clock(12);
      await q(`update "AutomationQueue" set "runAt" = now() - interval '1 minute' where id = $1`, [waitingRun[0].id]);
      await as(admin, () => processDueAutomationJobsForTenant(admin));
      await as(admin, () => processDueAutomationJobsForTenant(admin));
      equal((await messages(late.id)).length, 1, "in the morning it goes out once");
      await clock(12);
      await q(`update "TenantConfig" set "featureFlags" = jsonb_set("featureFlags", '{generalSettings,timezone}', '"Asia/Kolkata"') where "tenantId" = $1`, [tenantId]);
      forgetWorkspaceSetup(tenantId);
      await q(`update "AutomationV2" set "isActive" = false where id = $1`, [nightly.id]);

      const old = (await messages(late.id))[0].id;
      await q(`update "WhatsAppMessage" set status = 'QUEUED', "claimId" = null, "leaseExpiresAt" = null, "occurredAt" = now() - interval '25 hours', "nextAttemptAt" = now() where id = $1`, [old]);
      equal([await settled(old), (await status(old)).errorCode], ["FAILED", "TOO_LATE"], "a message held for over a day is closed, not sent");
    }

    // ---- Unknown numbers ------------------------------------------------------------------------------------------
    const unknownPhone = `+91${++national}`;
    await deliver(inbound({ phone: unknownPhone, name: "Walk in" }, "Fees?"));
    const walkIn = (await as(admin, () => listChats(admin, { view: "UNKNOWN", search: "Walk in" }))).chats[0];
    await as(admin, () => linkChat(admin, walkIn.id, { leadId: nobody.id }));
    equal((await q(`select count(*)::int as c from "Activity" where "leadId" = $1`, [nobody.id]))[0].c, 1, "linking puts the chat on the lead's timeline");
    await refused(() => as(admin, () => linkChat(admin, walkIn.id, { leadId: priya.id })), "CHAT_LINKED", "a linked chat stays");
    await as(admin, () => updateWhatsAppSettings(admin, { unknownNumbers: "CREATE_LEAD", defaultNumberId: second.id }));
    const newPhone = `+91${++national}`;
    await deliver(inbound({ phone: newPhone, name: "Sunil New" }, "Interested"));
    await deliver(inbound({ phone: newPhone, name: "Sunil New" }, "Anyone?"));
    const made = await q(`select id, name, source from "Lead" where "tenantId" = $1 and phone = $2`, [tenantId, newPhone]);
    equal(made.map((row) => [row.name, row.source]), [["Sunil New", "WhatsApp"]], "one lead from an unknown number when the workspace chose that");
    equal((await q(`select "leadId" from "WhatsAppConversation" where "tenantId" = $2 and "contactPhone" = $1`, [newPhone, tenantId]))[0].leadId, made[0].id, "and the chat is on it");
    const twinPhone = `+91${++national}`;
    await lead("Twin one", nikhil.id, { phone: twinPhone }); await lead("Twin two", ravi.id, { phone: twinPhone });
    await as(admin, () => updateWhatsAppSettings(admin, { unknownNumbers: "LIST" }));
    await deliver(inbound({ phone: twinPhone, name: "Twin" }, "Which one am I?"));
    equal((await q(`select "leadId" from "WhatsAppConversation" where "tenantId" = $2 and "contactPhone" = $1`, [twinPhone, tenantId]))[0].leadId, null, "a number two leads share is never guessed");
    await as(admin, () => updateWhatsAppSettings(admin, { unknownNumbers: "CREATE_LEAD" }));
    await deliver(inbound({ phone: twinPhone, name: "Twin" }, "Still me"));
    equal((await q(`select count(*)::int as c from "Lead" where "tenantId" = $1 and phone = $2`, [tenantId, twinPhone]))[0].c, 2, "nor does it become a third lead when unknown numbers become leads");
    await as(admin, () => updateWhatsAppSettings(admin, { unknownNumbers: "LIST" }));

    // ---- Partner logins: off unless the workspace turns them on (owner, 24 Dec 2026) --------------------------------
    const partnerRole = await role(tenantId, "Partner", { isPartnerRole: true, recordAccess: "OWN", modules: { leads: "write" } });
    const pooja = { ...(await person(tenantId, "Pooja Partner", partnerRole)), isPartner: true };
    const partnerPhone = `+91${++national}`;
    const partnerLead = await lead("Partner Lead", pooja.id, { phone: partnerPhone });
    await deliver(inbound({ phone: partnerPhone, name: "Partner Lead" }, "Hello partner"));
    equal((await as(admin, () => getWhatsAppSettings(admin))).partnerAccess, false, "partner logins start without WhatsApp");
    await refused(() => as(pooja, () => listChats(pooja, {})), "NOT_ALLOWED", "a partner login can't read chats while it is off");
    await refused(() => as(pooja, () => openLeadChat(pooja, { leadId: partnerLead.id })), "NOT_ALLOWED", "nor open its own lead's chat");
    equal(await as(pooja, () => chatButton(pooja)), { enabled: false }, "and gets no chat button, without an error");
    const turnedOn = await as(admin, () => updateWhatsAppSettings(admin, { partnerAccess: true }));
    equal([turnedOn.partnerAccess, turnedOn.unknownNumbers], [true, "LIST"], "an admin turns it on; the other choice keeps its value");
    const partnerChats = (await as(pooja, () => listChats(pooja, {}))).chats;
    equal(partnerChats.map((chat) => chat.leadId), [partnerLead.id], "then the partner sees the chat of its own lead and no other");
    equal((await as(pooja, () => listChats(pooja, { view: "UNKNOWN" }))).chats.length, 0, "never the chats from unknown numbers");
    await refused(() => as(pooja, () => getChat(pooja, chatId)), "CHAT_NOT_FOUND", "nor another person's lead's chat");
    ok((await send(pooja, partnerChats[0].id, "Hello from your partner")).messageId, "and can reply inside the 24 hours");
    await refused(() => as(pooja, () => getWhatsAppSettings(pooja)), "NOT_ALLOWED", "the settings stay with admins");
    await refused(() => as(pooja, () => updateWhatsAppSettings(pooja, { partnerAccess: true })), "NOT_ALLOWED", "a partner can't turn it on for itself");
    equal((await as(admin, () => updateWhatsAppSettings(admin, { unknownNumbers: "LIST" }))).partnerAccess, true, "saving the other choice leaves it on");
    await as(admin, () => updateWhatsAppSettings(admin, { partnerAccess: false }));
    await refused(() => as(pooja, () => listChats(pooja, {})), "NOT_ALLOWED", "and off again closes it at once");

    // ---- Unread follows the lead to its new owner (owner, 24 Dec 2026: "A") ------------------------------------------
    {
      const oldOwner = await person(tenantId, "Omkar Old", agentRole), newOwner = await person(tenantId, "Neha New", agentRole);
      const unreadLeads = async (user: any) => (await as(user, () => listChats(user, { view: "UNREAD" }))).chats.map((chat) => chat.leadId);
      // The owner changes the way the app changes it: inside the workspace's own transaction.
      const giveTo = (leadId: string, ownerId: string | null) => inTenant(admin, (tx) => tx.query(`update "Lead" set "ownerId" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, leadId, ownerId]));
      const chatWith = async (name: string, ownerId: string | null) => {
        const phone = `+91${++national}`; const made = await lead(name, ownerId, { phone });
        await deliver(inbound({ phone, name }, `Hello from ${name}`));
        return { leadId: made.id as string, phone, chatId: (await q(`select id from "WhatsAppConversation" where "leadId" = $1`, [made.id]))[0].id as string };
      };
      const answered = await chatWith("Answered Lead", oldOwner.id), waiting = await chatWith("Waiting Lead", oldOwner.id), peeked = await chatWith("Peeked Lead", oldOwner.id);
      await as(oldOwner, () => markChatRead(oldOwner, answered.chatId));
      await as(admin, () => markChatRead(admin, peeked.chatId));
      for (const chat of [answered, waiting, peeked]) await giveTo(chat.leadId, newOwner.id);
      equal((await unreadLeads(newOwner)).sort(), [waiting.leadId, peeked.leadId].sort(), "a chat the old owner had read is read for the new owner; one they had not read is unread, even when an admin looked at it");
      equal((await as(newOwner, () => unreadChats(newOwner))).unread, 2, "and the new owner's bubble counts only those");
      equal(await unreadLeads(oldOwner), [], "nothing stays with the old owner");
      await deliver(inbound({ phone: answered.phone, name: "Answered Lead" }, "One more thing"));
      equal((await unreadLeads(newOwner)).includes(answered.leadId), true, "a message after the handover is unread for the new owner");
      await as(newOwner, () => markChatRead(newOwner, answered.chatId));
      await giveTo(answered.leadId, oldOwner.id);
      equal((await unreadLeads(oldOwner)).includes(answered.leadId), false, "handed back, the first owner is as far as the second had read, not where they stopped");
      await q(`update "WhatsAppConversationRead" set "lastReadAt" = "lastReadAt" - interval '1 day' where "conversationId" = $1 and "userId" = $2`, [answered.chatId, oldOwner.id]);
      await giveTo(answered.leadId, newOwner.id);
      equal((await unreadLeads(newOwner)).includes(answered.leadId), false, "and an older mark never moves a newer one back");
      // No owner, or an owner who has left: the admins answered, so their reading counts.
      const unowned = await chatWith("Unowned Lead", null), left = await chatWith("Left Lead", oldOwner.id), leftUnread = await chatWith("Left Unread Lead", oldOwner.id);
      await as(admin, () => markChatRead(admin, unowned.chatId));
      await q(`update "User" set status = 'INACTIVE' where id = $1`, [oldOwner.id]);
      const leftRead = await chatWith("Left Read Lead", oldOwner.id);
      await as(oldOwner, () => markChatRead(oldOwner, leftRead.chatId));
      const adminUnread = await unreadLeads(admin);
      equal([leftRead.leadId, leftUnread.leadId].map((id) => adminUnread.includes(id)), [false, true], "a chat of someone who left counts as unread for an admin only when they had not read it");
      await deliver(inbound({ phone: leftRead.phone, name: "Left Read Lead" }, "Anyone there?"));
      equal((await unreadLeads(admin)).includes(leftRead.leadId), true, "and their customer's next message is unread");
      await as(admin, () => markChatRead(admin, left.chatId));
      for (const chat of [unowned, left, leftUnread]) await giveTo(chat.leadId, ravi.id);
      const raviUnread = await unreadLeads(ravi);
      equal([unowned.leadId, left.leadId, leftUnread.leadId].map((id) => raviUnread.includes(id)), [false, false, true], "what an admin read for a lead with no working owner is read; what nobody read is unread");
      await giveTo(leftUnread.leadId, null);
      equal((await q(`select count(*)::int as c from "WhatsAppConversationRead" where "conversationId" = $1`, [leftUnread.chatId]))[0].c, 0, "taking the owner away writes nothing");
      await q(`update "User" set status = 'ACTIVE' where id = $1`, [oldOwner.id]);
    }

    // ---- A chat whose lead was deleted --------------------------------------------------------------------------------
    const gonePhone = `+91${++national}`;
    const gone = await lead("Deleted Lead", nikhil.id, { phone: gonePhone });
    await deliver(inbound({ phone: gonePhone, name: "Gita" }, "Before"));
    const goneChat = (await q(`select id from "WhatsAppConversation" where "leadId" = $1`, [gone.id]))[0].id;
    await q(`update "Lead" set "deletedAt" = now() where id = $1`, [gone.id]);
    const afterDelete = (await as(admin, () => listChats(admin, { view: "UNKNOWN" }))).chats.find((chat) => chat.id === goneChat);
    equal([afterDelete?.leadId, afterDelete?.name], [null, "Gita"], "a deleted lead's chat is with the unknown numbers, for admins");
    await refused(() => as(nikhil, () => getChat(nikhil, goneChat)), "CHAT_NOT_FOUND", "not for its former owner");
    const adminBells = (await bell(admin.id)).length;
    await deliver(inbound({ phone: gonePhone, name: "Gita" }, "After"));
    equal([(await q(`select "leadId" from "WhatsAppConversation" where id = $1`, [goneChat]))[0].leadId, (await bell(admin.id)).length], [null, adminBells + 1], "the customer's next message unlinks it and rings the admins");
    equal((await as(admin, () => getChat(admin, goneChat))).messages.length, 2, "and both messages can be read");

    // ---- One Meta app, two accounts: the second account's events arrive at the first one's address ------------------
    {
      const settle = async (eventId: string) => {
        await processWebhookEvents({ eventId });
        for (let i = 0; i < 100 && (await q(`select state from "WhatsAppWebhookEvent" where id = $1`, [eventId]))[0].state === "PENDING"; i++) await new Promise((resolve) => setTimeout(resolve, 50));
        return (await q(`select state, "errorCode", payload from "WhatsAppWebhookEvent" where id = $1`, [eventId]))[0];
      };
      const account = async (tenant: string, waba: string, phoneId: string) => {
        const ids = { connection: randomUUID(), number: randomUUID() };
        await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, name, "accountId") values ($1, $2, 'META', 'Second account', $3)`, [ids.connection, tenant, waba]);
        await q(`insert into "WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone") values ($1, $2, $3, $4, '+91 80311 28042')`, [ids.number, tenant, ids.connection, phoneId]);
        return ids;
      };
      const sibling = await account(tenantId, `44${n}`, `55${n}`), foreign = await account(otherTenantId, `66${n}`, `77${n}`);
      const chatsOn = async (numberId: string) => (await q(`select count(*)::int as c from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where c."numberId" = $1`, [numberId]))[0].c;
      await deliver({ ...inbound({ phone: `+91${++national}`, name: "Second account customer" }, "Hello second account"), metadata: { phone_number_id: `55${n}` } }, { account: `44${n}` });
      equal(await chatsOn(sibling.number), 1, "an event for the workspace's other account, arriving at this address, reaches that account's chat");
      const notOurs = await deliver({ ...inbound({ phone: `+91${++national}` }, "Another workspace's"), metadata: { phone_number_id: `77${n}` } }, { account: `66${n}` });
      const skipped = notOurs.result === "STORED" ? (await q(`select state, "errorCode", payload from "WhatsAppWebhookEvent" where id = $1`, [notOurs.eventId]))[0] : null;
      equal([await chatsOn(foreign.number), skipped], [0, { state: "PROCESSED", errorCode: "ACCOUNT_NOT_CONNECTED", payload: null }], "another workspace's account is never reached, and the event is recorded as skipped");

      // Bodies the database can't hold as they are, and bodies that aren't JSON: answered and recorded, never a loop of repeats.
      const signed = (text: string) => { const body = Buffer.from(text); return receiveWebhook(connection.id, body, sign(body)); };
      const oddValue = inbound({ phone: priya.phone }, "HALF NUL BACKSLASH");
      const oddId = `wamid.in.${n}.${messageNumber}`;
      const odd = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PHONE_ID }, ...oddValue } }] }] })
        .replace("HALF", "half \\ud83d").replace("NUL", "\\u0000").replace("BACKSLASH", "\\\\u0000");
      const oddStored = await signed(odd);
      equal([oddStored.result, oddStored.result === "STORED" ? (await settle(oddStored.eventId)).state : null], ["STORED", "PROCESSED"], "a body with half a character and a zero character is stored and worked on");
      equal((await q(`select body from "WhatsAppMessage" where "tenantId" = $1 and "providerMessageId" = $2`, [tenantId, oddId]))[0]?.body, "half \uFFFD  \\u0000", "and the customer's own backslash stays");
      equal([(await signed("this is not JSON")).result, (await signed("this is not JSON")).result, await q(`select state, "errorCode", payload from "WhatsAppWebhookEvent" where "connectionId" = $1 and "errorCode" = 'UNREADABLE'`, [connection.id])],
        ["UNREADABLE", "UNREADABLE", [{ state: "FAILED", errorCode: "UNREADABLE", payload: null }]], "a signed body that isn't JSON is answered and recorded once, without content");
      const health = (await as(admin, () => getWhatsAppSettings(admin))).connections.find((row: any) => row.id === connection.id) as any;
      ok(health.eventProblems.failed >= 1 && health.eventProblems.skipped >= 1 && /couldn't be read or worked on/.test(health.healthMessage) && /isn't connected in this workspace/.test(health.healthMessage), "the connection's health line says how many events were unreadable or someone else's");
      // The stand-in accounts go again, with their chats.
      await q(`delete from "WhatsAppConnection" where id = any($1::text[])`, [[sibling.connection, foreign.connection]]);
    }

    // ---- Not ours, broken, late --------------------------------------------------------------------------------------
    const counts = async () => (await q(`select count(*)::int as c from "WhatsAppMessage" where "tenantId" = $1`, [tenantId]))[0].c;
    const start = await counts();
    await deliver(inbound({ phone: priya.phone }, "Wrong account"), { account: "1" });
    await deliver({ ...inbound({ phone: priya.phone }, "Wrong number"), metadata: { phone_number_id: "1" } });
    await deliver({ messages: "nonsense", statuses: [null, 5] });
    equal(await counts(), start, "another account's or number's events, and junk, change nothing");
    const waiting = await deliver(inbound({ phone: priya.phone }, "From the worker"), { process: false });
    ok(waiting.result === "STORED", "stored before it's processed");
    await Promise.all([processWebhookEvents(), processWebhookEvents(), processWebhookEvents()]);
    // Another run on this database may hold the event for a moment.
    for (let i = 0; i < 100 && (await q(`select 1 from "WhatsAppWebhookEvent" where "connectionId" = $1 and state = 'PENDING'`, [connection.id])).length; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    equal(await counts(), start + 1, "three workers at once process it once");

    // ---- Paused, switched off, disconnected ----------------------------------------------------------------------------
    await q(`update "TenantModuleEntitlement" set status = 'SUSPENDED' where "tenantId" = $1`, [tenantId]);
    await refused(() => send(nikhil, chatId, "x"), "WHATSAPP_OFF", "switched off: no sending");
    const bells = (await bell(nikhil.id)).length;
    await deliver(inbound({ phone: priya.phone }, "While off"));
    equal([await counts(), (await bell(nikhil.id)).length], [start + 2, bells], "messages are still kept, quietly");
    await q(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1`, [tenantId]);
    await as(admin, () => updateConnection(admin, connection.id, { status: "DISABLED" }));
    await refused(() => send(nikhil, chatId, "x"), "CONNECTION_OFF", "a disconnected account can't send");
    equal((await deliver(inbound({ phone: priya.phone }, "x"))).result, "IGNORED", "nor receive");
    await as(admin, () => updateConnection(admin, connection.id, { status: "ACTIVE" }));
    await send(nikhil, chatId, "Back again");

    // ---- Privacy ----------------------------------------------------------------------------------------------------------
    const exported = await as(admin, () => runPrivacyExportForLead(admin, priya.id));
    equal(exported.status, "COMPLETED", "a lead's export includes its chats");
    const erased = await as(admin, () => runPrivacyDeleteForLead(admin, priya.id));
    equal([erased.status, erased.deletedCounts.whatsappChats, (await q(`select count(*)::int as c from "WhatsAppMessage" where "conversationId" = $1`, [chatId]))[0].c], ["COMPLETED", 1, 0], "erasing a lead erases its chat");

    console.log(`WhatsApp smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    await removeWorkspaces(q, [tenantId, otherTenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
