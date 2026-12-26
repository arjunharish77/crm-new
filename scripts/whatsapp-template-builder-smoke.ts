/**
 * Local-only real-database check of "New template" with a picture, a video or a file on top (owner decision,
 * 26 Dec 2026; docs/crm/WHATSAPP_DESIGN.md): the App ID on a WhatsApp connection, kept beside its sealed keys,
 * shown back to admins and to nobody else; an edit that keeps everything it doesn't mention; the sample file
 * uploaded to Meta under that id and the template created with the handle Meta returns; the sample kept as the
 * template's default file when the admin chose that; every refusal, with nothing left behind; a second
 * workspace left untouched. Meta is a stand-in: no real provider is called.
 *
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 *   tsx scripts/whatsapp-template-builder-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { WhatsAppError } from "../src/lib/server/whatsapp/access";
import { createMetaConnection, getWhatsAppSettings, openConnectionSecrets, updateConnection } from "../src/lib/server/whatsapp/connections";
import { openLeadChat } from "../src/lib/server/whatsapp/conversations";
import { verifyWebhook } from "../src/lib/server/whatsapp/inbound";
import { sendChatMessage } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { readTemplateFile } from "../src/lib/server/whatsapp/template-files";
import { chatTemplateForm, createTemplate, createTemplateFromForm, listTemplatesForAdmin, saveTemplateFile, syncTemplates } from "../src/lib/server/whatsapp/templates";
import { storageRoot } from "../src/lib/storage/file-storage";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
// Built here, never written out as one value.
const TOKEN = "stand-in access token for the template builder smoke".replace(/ /g, "-");
const NEW_TOKEN = "stand-in second access token for the builder smoke".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the template builder smoke".replace(/ /g, "-");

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
  /** Every refusal's words are looked at for a key as well. */
  const refused = async (run: () => Promise<unknown>, code: string, label: string) => {
    const error = await run().then(() => null, (caught) => caught);
    assert.ok(!hasKey(`${error?.message} ${error?.userMessage}`), "a refusal never carries a key");
    equal(error?.code ?? error?.message ?? "NO ERROR", code, label);
  };
  const hasKey = (text: string) => [TOKEN, NEW_TOKEN, APP_SECRET].some((key) => text.includes(key));

  const tenantId = randomUUID(), otherTenantId = randomUUID();
  // The private files of the temporary workspace, on this machine's disk.
  const folder = join(storageRoot(), "whatsapp", tenantId);
  const onDisk = () => (existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length : 0);
  // Digits only, unique per run: two modes can run side by side on one database.
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  const WABA = `41${n}`, PHONE_ID = `51${n}`, APP_ID = `61${n}`, NEW_APP_ID = `71${n}`, WRONG_APP_ID = `81${n}`;

  // ---- Files of each kind, by their first bytes ---------------------------------------------------------
  const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(300, 3)]);
  const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(150, 4)]);
  const DOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.alloc(100, 5)]);

  // ---- Meta's stand-in ------------------------------------------------------------------------------
  type Upload = { app: string; name: string | null; length: string | null; type: string | null; bytes: Buffer | null; handle: string | null };
  const samples: Upload[] = [];
  const created: any[] = [];
  const calls: string[] = [];
  const sent: any[] = [];
  let token = TOKEN, counter = 0;
  let problem: "NONE" | "PERMISSION" | "TOKEN" | "FILE" | "DOWN" | "TEMPLATE" | "TEMPLATE_LOST" = "NONE";
  let review: any[] = [];
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const target = new URL(url);
    assert.equal(`${target.protocol}//${target.host}`, "https://graph.facebook.com");
    assert.ok(!hasKey(decodeURIComponent(url)), "no key in an address");
    assert.equal(target.searchParams.get("appsecret_proof"), createHmac("sha256", APP_SECRET).update(token).digest("hex"), "every call carries the app's proof");
    const path = target.pathname.replace("/v26.0/", "");
    calls.push(`${init.method} ${path.replace(/^upload:.*/, "upload:…")}`);
    const upload = /^upload:session(\d+)$/.exec(path);
    // Meta's guide: the bytes go with "Authorization: OAuth <token>"; every other call here with "Bearer <token>".
    assert.equal(init.headers.Authorization, `${upload ? "OAuth" : "Bearer"} ${token}`);
    if (path.endsWith("/uploads") && init.method === "POST") {
      const app = path.split("/")[0];
      if (problem === "DOWN") return reply(503, {});
      if (app === WRONG_APP_ID) return reply(400, { error: { code: 100, error_subcode: 33, message: `Unsupported post request. Object with ID '${app}' does not exist` } });
      if (problem === "PERMISSION") return reply(403, { error: { code: 200, message: "Requires permission" } });
      if (problem === "TOKEN") return reply(401, { error: { code: 190, message: `Malformed access token ${token}` } });
      samples.push({ app, name: target.searchParams.get("file_name"), length: target.searchParams.get("file_length"), type: target.searchParams.get("file_type"), bytes: null, handle: null });
      return reply(200, { id: `upload:session${samples.length}?sig=ARZ${n}` });
    }
    if (upload && init.method === "POST") {
      assert.equal(target.searchParams.get("sig"), `ARZ${n}`, "the session is used as Meta named it");
      assert.equal(init.headers.file_offset, "0");
      const sample = samples[Number(upload[1]) - 1];
      sample.bytes = Buffer.from(init.body as Uint8Array);
      if (problem === "FILE") return reply(400, { error: { code: 100, message: "The file is not readable" } });
      sample.handle = `4::aW${n}${samples.length}`;
      return reply(200, { h: sample.handle });
    }
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 51040", verified_name: "Builder School" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates") && init.method === "POST") {
      if (problem === "TEMPLATE_LOST") throw new Error("socket closed");
      const made = JSON.parse(String(init.body));
      created.push(made);
      if (problem === "TEMPLATE") return reply(400, { error: { code: 100, message: "Invalid parameter", error_user_title: "Name already used", error_user_msg: "Pick another name." } });
      return reply(200, { id: `9${n}${created.length}`, status: "PENDING", category: made.category });
    }
    if (path.endsWith("/message_templates")) return reply(200, { data: review });
    if (path.endsWith("/media")) return reply(200, { id: `media-${++counter}` });
    if (path.endsWith("/messages")) { sent.push(JSON.parse(String(init.body))); return reply(200, { messages: [{ id: `wamid.tb.${n}.${++counter}` }], contacts: [{}] }); }
    throw new Error(`Unexpected call: ${path}`);
  });

  try {
    // ---- Workspaces and people --------------------------------------------------------------------------
    const objects: Record<string, string> = {};
    for (const [id, name] of [[tenantId, "Template builder smoke school"], [otherTenantId, "Template builder smoke other"]]) {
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
        [id, tenant, `wtb.${id.slice(0, 8)}@smoke.invalid`, name, roleId, 100 - ++order]);
      return (await getCurrentUserById(id)) as any;
    };
    const admin = await person(tenantId, "Asha Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const nikhil = await person(tenantId, "Nikhil Agent", { recordAccess: "ALL", modules: { leads: "write", opportunities: "write" } });
    const otherAdmin = await person(otherTenantId, "Omar Other", { recordAccess: "ALL", modules: { admin: "full" } });
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, run);

    // ---- The App ID on the connection ---------------------------------------------------------------------
    const details = { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET };
    await refused(() => as(admin, () => createMetaConnection(admin, { ...details, appId: "my-app" })), "REQUEST_INVALID", "an App ID is digits only");
    const connection = await as(admin, () => createMetaConnection(admin, details));
    const settings = async (user = admin) => (await as(user, () => getWhatsAppSettings(user))) as any;
    const edit = (change: Record<string, unknown>, user = admin) => as(user, () => updateConnection(user, connection.id, change));
    const rowOf = async () => (await q(`select * from "WhatsAppConnection" where id = $1`, [connection.id]))[0];
    const keys = async () => openConnectionSecrets(await rowOf());
    equal((await settings()).connections[0].appId, null, "an account connected without an App ID works, and says it has none");
    equal(await keys(), { accessToken: TOKEN, appSecret: APP_SECRET, verifyToken: connection.verifyToken }, "and holds what it held before there was such a box");

    // A connection from before the box, edited: nothing it holds is lost.
    await edit({ name: "Admissions" });
    equal([await keys(), (await rowOf()).name], [{ accessToken: TOKEN, appSecret: APP_SECRET, verifyToken: connection.verifyToken }, "Admissions"], "a new name keeps every key of a connection without an App ID");
    calls.length = 0;
    await edit({ appId: APP_ID });
    equal([await keys(), calls], [{ accessToken: TOKEN, appSecret: APP_SECRET, verifyToken: connection.verifyToken, appId: APP_ID }, []], "adding the App ID keeps the token, the app secret and the verify token");
    equal((await settings()).connections[0].appId, APP_ID, "it is shown back to an admin");
    equal(await verifyWebhook(connection.id, new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": connection.verifyToken, "hub.challenge": "321" })), "321", "Meta's check of the address still passes");
    token = NEW_TOKEN;
    await edit({ accessToken: NEW_TOKEN });
    equal(await keys(), { accessToken: NEW_TOKEN, appSecret: APP_SECRET, verifyToken: connection.verifyToken, appId: APP_ID }, "a new token keeps the App ID");
    await edit({ status: "DISABLED" });
    await edit({ status: "ACTIVE" });
    equal((await keys()).appId, APP_ID, "so does switching the account off and on");
    const renewed = await edit({ newVerifyToken: true });
    equal(await keys(), { accessToken: NEW_TOKEN, appSecret: APP_SECRET, verifyToken: renewed.verifyToken, appId: APP_ID }, "and a new verify token");
    await refused(() => edit({ appId: "12ab" }), "REQUEST_INVALID", "a mistyped App ID is refused");
    await edit({ appId: NEW_APP_ID });
    equal((await settings()).connections[0].appId, NEW_APP_ID, "it can be changed");
    await edit({ appId: "" });
    equal([(await settings()).connections[0].appId, "appId" in (await keys()), (await keys()).accessToken], [null, false, NEW_TOKEN], "and taken away, alone");

    await refused(() => settings(nikhil), "NOT_ALLOWED", "someone who isn't an admin can't read the settings");
    await refused(() => edit({ appId: APP_ID }, nikhil), "NOT_ALLOWED", "or set the App ID");
    await refused(() => edit({ appId: APP_ID }, otherAdmin), "NOT_FOUND", "another workspace's admin can't reach the connection");
    equal((await settings(otherAdmin)).connections, [], "or see it");

    // ---- Without an App ID ------------------------------------------------------------------------------------
    const draft = (name: string, headerMedia: string, more: Record<string, unknown> = {}) => ({ name, language: "en", category: "UTILITY", headerMedia, body: "Hi {{1}}, here it is.", examples: { "body.1": "Asha" },
      variables: { "body.1": { source: "lead.firstName", fallback: "there", editable: false }, "header.media": { source: "none", editable: false } }, ...more });
    type Given = { draft?: unknown; file?: { name: string; bytes: Buffer }; keep?: boolean; size?: number | null; user?: any; connectionId?: string };
    let reads = 0;
    const send = ({ draft: input, file, keep = true, size = null, user = admin, connectionId = connection.id }: Given) => {
      const form = new FormData();
      form.set("draft", JSON.stringify(input));
      if (file) form.set("sample", new File([new Uint8Array(file.bytes)], file.name));
      form.set("keepSample", String(keep));
      return as(user, () => createTemplateFromForm(user, connectionId, async () => { reads++; return form; }, size)) as Promise<any>;
    };
    const picture = { name: "open day.jpg", bytes: JPG };
    const files = async () => Number((await q(`select count(*)::int as c from "FileObject" where "tenantId" = $1`, [tenantId]))[0].c);
    const templates = async () => Number((await q(`select count(*)::int as c from "WhatsAppTemplate" where "tenantId" = $1`, [tenantId]))[0].c);
    calls.length = 0;
    await refused(() => send({ draft: draft("open_day", "IMAGE"), file: picture }), "APP_ID_MISSING", "a picture on top needs the App ID");
    equal([calls, await templates(), await files()], [[], 0, 0], "it is said before Meta is asked or a file is kept");
    const plain = (await as(admin, () => createTemplate(admin, connection.id, { name: "just_words", language: "en", category: "UTILITY", header: "Fees", body: "Your fee is due on Friday." }))) as any;
    equal([plain.created, created.at(-1).components[0]], [true, { type: "HEADER", format: "TEXT", text: "Fees" }], "a text template is still written without one");

    // ---- A picture, a video and a file ------------------------------------------------------------------------
    await edit({ appId: APP_ID });
    calls.length = 0;
    const open = await send({ draft: draft("open_day", "IMAGE"), file: picture });
    equal(calls, [`POST ${APP_ID}/uploads`, "POST upload:…", `POST ${WABA}/message_templates`], "the sample is uploaded under the App ID, then the template is created");
    equal({ ...samples[0], bytes: samples[0].bytes?.equals(JPG) }, { app: APP_ID, name: "open day.jpg", length: String(JPG.length), type: "image/jpeg", bytes: true, handle: `4::aW${n}1` }, "Meta gets the sample's name, length, type and every byte");
    equal(created.at(-1), { name: "open_day", language: "en", category: "UTILITY", components: [{ type: "HEADER", format: "IMAGE", example: { header_handle: [`4::aW${n}1`] } }, { type: "BODY", text: "Hi {{1}}, here it is.", example: { body_text: [["Asha"]] } }] }, "and the template with the handle Meta returned");
    equal([open.created, open.template.status, open.template.type, open.template.setup, open.template.variables["header.media"]], [true, "PENDING", "IMAGE", "READY", { source: "file", file: { mimeType: "image/jpeg", fileName: "open day.jpg", size: JPG.length }, editable: false }], "it waits for Meta, and the sample is already its default picture");
    ok(!JSON.stringify(open).includes("whatsapp/") && !hasKey(JSON.stringify(open)), "the answer never says where the file is kept, or a key");
    const shown = await as(admin, () => readTemplateFile(admin, open.template.id, "header.media"));
    equal([shown.fileName, shown.mimeType, shown.size], ["open day.jpg", "image/jpeg", JPG.length], "the default file can be opened");
    equal((await q(`select "byteSize"::int as size from "FileObject" where "tenantId" = $1 and "entityType" = 'WHATSAPP_TEMPLATE' and "entityId" = $2`, [tenantId, open.template.id])), [{ size: JPG.length }], "and counts towards the workspace's storage");
    ok(!(await q(`select components::text as c from "WhatsAppTemplate" where id = $1`, [open.template.id]))[0].c.includes("aW"), "Meta's handle isn't kept");

    const tour = await send({ draft: draft("campus_tour", "VIDEO"), file: { name: "tour.mp4", bytes: MP4 }, keep: false });
    equal([samples[1].type, samples[1].bytes?.equals(MP4), created.at(-1).components[0]], ["video/mp4", true, { type: "HEADER", format: "VIDEO", example: { header_handle: [`4::aW${n}2`] } }], "a video goes the same way");
    equal([tour.template.type, tour.template.setup, tour.template.variables["header.media"], await files()], ["VIDEO", "NEEDS_SETUP", { source: "none", editable: false }, 1], "not kept as the default, it needs set-up like any synced one, and nothing is stored");
    const plan = await send({ draft: draft("fee_plan", "DOCUMENT", { variables: { "body.1": { source: "lead.firstName", fallback: "there", editable: false }, "header.media": { source: "none", editable: true } } }), file: { name: "Fee plan.pdf", bytes: PDF } });
    equal([samples[2].type, samples[2].name, created.at(-1).components[0]], ["application/pdf", "Fee plan.pdf", { type: "HEADER", format: "DOCUMENT", example: { header_handle: [`4::aW${n}3`] } }], "and a PDF");
    equal([plan.template.type, plan.template.setup, plan.template.variables["header.media"].editable, plan.template.variables["header.media"].file.fileName], ["DOCUMENT", "READY", true, "Fee plan.pdf"], "with the switch \"users may change\" as the admin left it");

    // The admin can replace the sample as the default, and fill in what was left out.
    const replace = (id: string, name: string, bytes: Buffer) => { const form = new FormData(); form.set("key", "header.media"); form.set("file", new File([new Uint8Array(bytes)], name)); return as(admin, () => saveTemplateFile(admin, id, form)) as Promise<any>; };
    equal([(await replace(open.template.id, "new.jpg", JPG)).variables["header.media"].file.fileName, (await replace(tour.template.id, "tour.mp4", MP4)).setup], ["new.jpg", "READY"], "the default file can be replaced, or chosen later");

    // ---- Its state follows Meta, and it is sent like any other ------------------------------------------------
    review = created.filter((item) => ["open_day", "campus_tour", "fee_plan"].includes(item.name)).map((item, index) => ({ id: `7${n}${index}`, name: item.name, language: item.language, category: item.category, status: item.name === "campus_tour" ? "REJECTED" : "APPROVED", components: item.components.map((part: any) => (part.example?.header_handle ? { ...part, example: { header_handle: ["https://scontent.whatsapp.net/v/x"] } } : part)) }));
    await as(admin, () => syncTemplates(admin, connection.id));
    const all = Object.fromEntries((await as(admin, () => listTemplatesForAdmin(admin))).map((row) => [row.name, row])) as Record<string, any>;
    equal([all.open_day.id, all.open_day.status, all.campus_tour.status, all.open_day.variables["header.media"].file.fileName, all.open_day.setup], [open.template.id, "APPROVED", "REJECTED", "new.jpg", "READY"], "\"Update from Meta\" brings Meta's decision and keeps the set-up");
    const leadId = randomUUID(), phone = `+91${6300000000 + (Number(n) % 90_000_000)}`;
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, 'Priya Sharma', $4, '91', $5, $6, now())`, [leadId, tenantId, objects.lead, phone, phone.slice(3), nikhil.id]);
    const { conversationId } = await as(nikhil, () => openLeadChat(nikhil, { leadId }));
    await as(nikhil, () => sendChatMessage(nikhil, conversationId, { kind: "TEMPLATE", templateId: open.template.id, values: {}, idempotencyKey: randomUUID() }));
    equal([sent.length, sent[0]?.template.name, sent[0]?.template.components[0]], [1, "open_day", { type: "header", parameters: [{ type: "image", image: { id: "media-1" } }] }], "once approved it is sent from a chat with its picture");
    const numberId = (await settings()).connections[0].numbers[0].id;
    const form = await as(nikhil, () => chatTemplateForm(nikhil, { numberId, leadId })).then((value) => JSON.stringify(value));
    ok(form.includes("open_day") && !form.includes(APP_ID) && !hasKey(form), "what the chat gets has the template, never the App ID or a key");

    // ---- What is refused, and what is left behind ---------------------------------------------------------------
    const before = { templates: await templates(), files: await files(), onDisk: onDisk() };
    ok(before.onDisk > 0, "the kept files are where this check looks for them");
    const same = async (label: string) => equal({ templates: await templates(), files: await files(), onDisk: onDisk() }, before, label);
    calls.length = 0;
    await refused(() => send({ draft: draft("later", "IMAGE"), file: { name: "plan.pdf", bytes: PDF } }), "HEADER_FILE_TYPE", "a PDF isn't a picture");
    await refused(() => send({ draft: draft("later", "IMAGE"), file: { name: "fake.jpg", bytes: PDF } }), "FILE_CONTENT", "a file must be what its name says");
    await refused(() => send({ draft: draft("later", "DOCUMENT"), file: { name: "plan.doc", bytes: DOC } }), "SAMPLE_FILE_TYPE", "Meta takes no Word file as a sample");
    await refused(() => send({ draft: draft("later", "IMAGE"), file: { name: "empty.jpg", bytes: Buffer.alloc(0) } }), "FILE_EMPTY", "nor an empty one");
    await refused(() => send({ draft: draft("later", "IMAGE") }), "TEMPLATE_DRAFT_INVALID", "a picture on top needs its sample");
    await refused(() => as(admin, () => createTemplate(admin, connection.id, draft("later", "IMAGE"))), "TEMPLATE_DRAFT_INVALID", "also in a plain request");
    await refused(() => send({ draft: draft("later", "IMAGE", { headerMedia: undefined, variables: {} }), file: picture }), "REQUEST_INVALID", "a sample without such a heading");
    await refused(() => send({ draft: draft("later", "LOCATION"), file: picture }), "REQUEST_INVALID", "a heading the builder doesn't write");
    await refused(() => send({ draft: "nonsense", file: picture }), "REQUEST_INVALID", "a draft that isn't one");
    // Too large: the picture over 5 MB is refused by its size, before its bytes are copied or looked at (they aren't a JPG's).
    await refused(() => send({ draft: draft("later", "IMAGE"), file: { name: "huge.jpg", bytes: Buffer.alloc(5 * 1024 * 1024 + 1) } }), "FILE_TOO_LARGE", "a picture over 5 MB");
    reads = 0;
    await refused(() => send({ draft: draft("later", "IMAGE"), file: picture, size: 27 * 1024 * 1024 }), "FILE_TOO_LARGE", "a request that says it is larger than any sample may be");
    await refused(() => send({ draft: draft("later", "IMAGE"), file: picture, user: nikhil }), "NOT_ALLOWED", "someone who isn't an admin");
    equal(reads, 0, "are both refused before the file is read");
    await refused(() => send({ draft: draft("later", "IMAGE"), file: picture, user: otherAdmin }), "NOT_FOUND", "another workspace's admin");
    equal(calls, [], "none of them reached Meta");
    await same("and nothing was stored");

    for (const [is, code, label] of [["PERMISSION", "SAMPLE_UPLOAD_NOT_ALLOWED", "a token that may not upload"], ["TOKEN", "ACCESS_TOKEN_REFUSED", "a token Meta refuses"], ["FILE", "SAMPLE_FILE_REFUSED", "a file Meta refuses"], ["DOWN", "META_UNAVAILABLE", "Meta not answering"], ["TEMPLATE_LOST", "META_UNAVAILABLE", "Meta gone before the template was created"]] as const) {
      problem = is;
      await refused(() => send({ draft: draft("later", "IMAGE"), file: picture }), code, `${label} is said in its own words`);
    }
    problem = "TEMPLATE";
    equal(await send({ draft: draft("later", "IMAGE"), file: picture }), { created: false, reason: "Name already used: Pick another name." }, "Meta's refusal of the template comes back in its own words");
    problem = "NONE";
    await edit({ appId: WRONG_APP_ID });
    await refused(() => send({ draft: draft("later", "IMAGE"), file: picture }), "APP_ID_REFUSED", "an App ID that isn't the token's");
    await same("every sample kept for a template that wasn't created is gone again, and there is no half-made template");
    ok(/App ID/.test(new WhatsAppError("APP_ID_REFUSED").userMessage), "the message names the box to look at");
    await edit({ status: "DISABLED" });
    await refused(() => send({ draft: draft("later", "IMAGE"), file: picture }), "CONNECTION_OFF", "an account that is switched off");

    // ---- What is written down -------------------------------------------------------------------------------------
    const audits = (await q(`select to_jsonb(a)::text as line from "AuditLog" a where a."tenantId" = $1`, [tenantId])).map((row) => row.line).join("\n");
    ok(audits.includes("appIdReplaced") && audits.includes("keptAsDefault") && audits.includes("open day.jpg"), "the App ID's change and the sample are in the audit log");
    ok(!hasKey(audits) && ![APP_ID, NEW_APP_ID, WRONG_APP_ID].some((id) => audits.includes(id)), "without a key, and without the App ID itself");
    ok(!hasKey(JSON.stringify(await rowOf())) && !JSON.stringify(await rowOf()).includes(WRONG_APP_ID), "the connection's row holds the keys and the App ID sealed");
    ok(!hasKey(JSON.stringify(await settings())), "the settings never return a key");
    equal((await q(`select (select count(*) from "WhatsAppTemplate" where "tenantId" = $1)::int as t, (select count(*) from "WhatsAppConnection" where "tenantId" = $1)::int as c, (select count(*) from "FileObject" where "tenantId" = $1)::int as f`, [otherTenantId]))[0], { t: 0, c: 0, f: 0 }, "the other workspace has nothing of it");

    console.log(`WhatsApp template builder smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    await removeWorkspaces(q, [tenantId, otherTenantId]);
    rmSync(folder, { recursive: true, force: true });
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
