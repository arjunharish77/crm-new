// Record email composer (piece 2, 2026-12-16): end-to-end native check of "Send email" on a lead, on a
// DISPOSABLE PostgreSQL 16 cluster. Nothing reaches AWS, no dev database, no Redis (rate limits are
// route-level and not exercised here), no network beyond 127.0.0.1.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:<generated>@127.0.0.1:55920/postgres \
//   npx tsx scripts/comm-composer-email-e2e.ts
//
// Named *-e2e (not *-smoke) on purpose, like scripts/comm-wpj-send-intent-e2e.ts: it builds and migrates
// its own database and generated logins on an EMPTY disposable cluster and accepts only loopback ports
// 55920-55939 (or, on GitHub Actions only, the port CI_PG_PORT declares), so it can't run in CI's generic
// smoke loop against the CI database.
//
// 1. A generated database, the full migration chain as a generated superuser, then the CRM app login
//    (NOSUPERUSER, BYPASSRLS, + the comm reader grant) and the restricted tenant runtime login (NOBYPASSRLS).
// 2. In BOTH ENFORCE_TENANT_RLS modes (true: tenant work on the restricted runtime login), with fresh
//    workspaces each time, through the real server functions the routes call (manual-email.ts):
//    - SES workspace (TenantEmailRouting LEGACY -> SES_CANARY -> SES): composer context; simple template
//      filled from the record; a rich-text send -> one COMM_SERVICE outbox row, BUSINESS_COMMUNICATION,
//      INDIVIDUAL, credits reserved, the sealed snapshot holds sanitized HTML (no <script>, no handler)
//      and the plain-text part; the intent's own sanitizer on hostile composer HTML; a browser-HTML or
//      handler-carrying document refused; a sender the user may not use refused; another workspace's
//      template and sender refused; a marketing template refused; nothing half-written on refusals;
//    - a designed (blocks) business template sent by id (values filled, version marked used);
//    - LEGACY workspace (no routing row): plain text queued through queueCommunicationForTenant (source
//      MANUAL, dispatcher LEGACY, timeline activity), a chosen sender and a designed template refused;
//    - a Do not Email lead refused up front on both routes with nothing written;
//    - a non-admin with approval required -> a RICH_EMAIL request, nothing sent; a second admin approves
//      -> composed, sanitized and queued again as the requester (both routes).
// Everything generated is removed at the end and the leftover count is printed.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { seedSendableTenant, type SendableTenant } from "./lib/comm-tenant-send-fixture";
import { ciDisposablePortAllowed } from "./lib/ci-disposable-port";

const ROOT = resolve(__dirname, "..");
const hex = randomBytes(4).toString("hex");
const DB = `cmpe_${hex}`;
const names = { boot: `cmpe_${hex}_boot`, app: `cmpe_${hex}_app`, rt: `cmpe_${hex}_rt` };
const pw = { boot: randomBytes(18).toString("hex"), app: randomBytes(18).toString("hex"), rt: randomBytes(18).toString("hex") };
const TEST_ACCOUNT = "111122223333";
const APP_URL = "https://crm.example.test";
const MIGRATIONS_BEFORE = process.env.CMPE_MIGRATIONS_BEFORE || "9999";
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);

function adminUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55920 && port <= 55939) && !ciDisposablePortAllowed(port)) throw new Error("Only the disposable composer cluster ports 55920-55939.");
  url.pathname = "/postgres";
  return url;
}
function urlFor(user: string, password: string) {
  const url = adminUrl();
  url.username = user;
  url.password = password;
  url.pathname = `/${DB}`;
  return url.toString();
}
function assertGenerated(value: string, user: string) {
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "loopback");
  assert.equal(url.port, adminUrl().port, "the disposable cluster");
  assert.equal(url.pathname, `/${DB}`, "the generated database");
  assert.equal(decodeURIComponent(url.username), user, `login ${user}`);
}
function buildTree(scratch: string): string {
  const dir = mkdtempSync(join(scratch, "tree-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) if (file.endsWith(".sql") && file < MIGRATIONS_BEFORE) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "cmpe-"));
  const storage = join(scratch, "files");
  mkdirSync(storage);
  const admin = new Client({ connectionString: adminUrl().toString() });
  admin.on("error", () => undefined);
  await admin.connect();
  let db: Client | null = null;
  try {
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("admin must be a superuser");
    await admin.query(`create role "${names.boot}" login superuser password '${pw.boot}'`);
    await admin.query(`create role "${names.app}" login nosuperuser bypassrls nocreatedb nocreaterole password '${pw.app}'`);
    await admin.query(`create role "${names.rt}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.rt}'`);
    await admin.query(`create database "${DB}" owner "${names.boot}"`);
    const bootUrl = urlFor(names.boot, pw.boot);
    assertGenerated(bootUrl, names.boot);
    const tree = buildTree(scratch);
    const migration = spawnSync(process.execPath, [join(tree, "scripts/db-migrate-local.js")], {
      cwd: tree,
      env: { ...process.env, DATABASE_URL: bootUrl, DIRECT_DATABASE_URL: bootUrl, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(migration.status, 0, `migration failed: ${migration.stderr.slice(-3000)}`);
    assert.match(migration.stdout, /Applied 0195_communication_email_routing\.sql/);
    ok(`full chain migrated (base schema + migrations below ${MIGRATIONS_BEFORE}) on a generated database (asserted URL)`);

    db = new Client({ connectionString: bootUrl });
    db.on("error", () => undefined);
    await db.connect();
    for (const role of [names.app, names.rt]) {
      await db.query(`grant connect on database "${DB}" to "${role}"`);
      await db.query(`grant usage on schema public to "${role}"`);
      await db.query(`grant select, insert, update, delete on all tables in schema public to "${role}"`);
      await db.query(`grant usage, select, update on all sequences in schema public to "${role}"`);
    }
    await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
    const appUrl = urlFor(names.app, pw.app);
    const rtUrl = urlFor(names.rt, pw.rt);
    assertGenerated(appUrl, names.app);
    assertGenerated(rtUrl, names.rt);
    Object.assign(process.env, {
      DATABASE_URL: appUrl, DIRECT_DATABASE_URL: appUrl, TENANT_DATABASE_URL: rtUrl, DATABASE_POOL_MAX: "8", REDIS_URL: "",
      FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: storage, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL,
      JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"),
    });
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "cmpe", keys: { cmpe: randomBytes(32) } }));
    const pool = await import("../src/lib/db/pool");
    pool.getPool().on("error", () => undefined);
    pool.getRuntimePool().on("error", () => undefined);

    for (const mode of ["false", "true"] as const) await runMode(db, mode);

    await pool.closePool().catch(() => undefined);
    console.log(`PASS: record email composer end to end, ${step} checks, both ENFORCE_TENANT_RLS modes (true through the non-bypass runtime login). No AWS, no secret printed.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    await db?.end().catch(() => undefined);
    await admin.query(`drop database if exists "${DB}" with (force)`).catch(() => undefined);
    for (const role of Object.values(names)) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup ${role}: ${error.message}`));
    const left = await admin.query(`select (select count(*) from pg_database where datname like 'cmpe_%')::int as dbs, (select count(*) from pg_roles where rolname like 'cmpe_%')::int as roles`);
    console.log(`generated DB/role count after cleanup: ${left.rows[0].dbs}:${left.rows[0].roles}`);
    await admin.end();
  }
}

type SessionUser = {
  id: string; tenantId: string; roleId: string; teamId: null; isTenantAdmin: boolean; isPlatformAdmin: false; isPartner: false;
  role: { permissions: Record<string, unknown> }; permissionTemplates: never[];
};

async function runMode(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  const email = await import("../src/lib/server/manual-email");
  const intent = await import("../src/lib/server/comm-send-intent");
  const privileged = await import("../src/lib/server/privileged-actions");
  const snapshots = await import("../src/lib/server/comm-sent-snapshots");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const templates = await import("../src/lib/communication-templates/content");
  const fields = await import("../src/lib/communication-templates/fields");
  const pipeline = await import("../src/lib/communication-html/template-pipeline");
  const tag = (label: string) => `[RLS=${mode}] ${label}`;
  const suffix = `${mode === "true" ? "t" : "f"}${hex}`;

  // ---- Workspaces: A on route SES, B another SES workspace, L on the legacy route ----
  const A = await seedSendableTenant(db, { tenantId: `cmpa_${suffix}`, domain: `acme-${suffix}.example`, account: TEST_ACCOUNT });
  const B = await seedSendableTenant(db, { tenantId: `cmpb_${suffix}`, domain: `beta-${suffix}.example`, account: TEST_ACCOUNT });
  const L = await seedSendableTenant(db, { tenantId: `cmpl_${suffix}`, domain: `legacy-${suffix}.example`, account: TEST_ACCOUNT });
  for (const t of [A, B]) {
    await db.query(`insert into "TenantEmailRouting" ("tenantId", state, "canaryStartedAt", version) values ($1, 'SES_CANARY', now(), 0)`, [t.tenantId]);
    await db.query(`update "TenantEmailRouting" set state = 'SES', "sesSince" = now(), "legacyRollbackUntil" = now() + interval '14 days', version = version + 1 where "tenantId" = $1`, [t.tenantId]);
  }
  await db.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, "isDefault", "updatedAt") values ($1, $2, 'EMAIL', 'Legacy Admissions', $3, true, now())`,
    [`legacy_sender_${suffix}`, L.tenantId, `admissions@legacy-${suffix}.example`]);

  const users = new Map<string, SessionUser>();
  const sessionUser = (t: SendableTenant, kind: "admin" | "staff" | "admin2"): SessionUser => {
    const key = `${t.tenantId}:${kind}`;
    const found = users.get(key);
    if (found) return found;
    const user: SessionUser = kind === "staff"
      ? { id: `staff_${t.tenantId}`, tenantId: t.tenantId, roleId: `role_staff_${t.tenantId}`, teamId: null, isTenantAdmin: false, isPlatformAdmin: false, isPartner: false,
        role: { permissions: { modules: { leads: "write", opportunities: "write" } } }, permissionTemplates: [] }
      : kind === "admin2"
        ? { id: `admin2_${t.tenantId}`, tenantId: t.tenantId, roleId: t.adminRoleId, teamId: null, isTenantAdmin: true, isPlatformAdmin: false, isPartner: false, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [] }
        : { id: t.adminUserId, tenantId: t.tenantId, roleId: t.adminRoleId, teamId: null, isTenantAdmin: true, isPlatformAdmin: false, isPartner: false, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [] };
    users.set(key, user);
    return user;
  };
  const leads: Record<string, { lead: string; dne: string }> = {};
  for (const t of [A, B, L]) {
    const object = `obj_lead_${t.tenantId}`;
    await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [object, t.tenantId]);
    const staff = sessionUser(t, "staff");
    await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Staff', $3::jsonb, now())`, [staff.roleId, t.tenantId, JSON.stringify(staff.role.permissions)]);
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Staff Member', 'not-a-login', $4, now())`, [staff.id, t.tenantId, `staff@${t.tenantId}.invalid`, staff.roleId]);
    const admin2 = sessionUser(t, "admin2");
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Second Admin', 'not-a-login', $4, now())`, [admin2.id, t.tenantId, `admin2@${t.tenantId}.invalid`, admin2.roleId]);
    // The staff member may use the workspace's shared sender (admins may use every shared sender).
    await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'USER', $4)`, [randomUUID(), t.tenantId, t.senderId, staff.id]);
    const lead = `lead_${t.tenantId}`;
    const dne = `lead_dne_${t.tenantId}`;
    await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", "updatedAt") values ($1, $2, $3, 'Asha Rao', $4, $5, now())`, [lead, t.tenantId, object, `asha.${t.tenantId}@example.org`, t.adminUserId]);
    await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", "doNotEmail", "updatedAt") values ($1, $2, $3, 'Ravi Kumar', $4, $5, true, now())`, [dne, t.tenantId, object, `ravi.${t.tenantId}@example.org`, t.adminUserId]);
    leads[t.tenantId] = { lead, dne };
  }
  // A second shared business sender in A that nobody but a third person may use.
  const restrictedSender = randomUUID();
  await db.query(
    `insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", status, categories, "updatedAt")
     values ($1, $2, 'EMAIL', 'Director', $3, 'SHARED', $4, 'ACTIVE', '{BUSINESS_COMMUNICATION}', now())`,
    [restrictedSender, A.tenantId, `director@${A.domain}`, A.domainId]);
  await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'USER', $4)`, [randomUUID(), A.tenantId, restrictedSender, `someone_else_${suffix}`]);

  // ---- Templates ----
  const plainId = `tpl_plain_${suffix}`;
  await db.query(
    `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "textBody", purpose, "variableSchema")
     values ($1, $2, 'EMAIL', 'Follow up', 'Hello {{name}}', 'Hi {{name}},\n\nThanks for visiting.', 'APPROVED', 'plain', 'Hi {{name}},\n\nThanks for visiting.', 'BUSINESS_COMMUNICATION', $3::jsonb)`,
    [plainId, A.tenantId, JSON.stringify([{ key: "name", source: "lead", fieldId: "lead_name", required: true }])]);
  const marketingId = `tpl_mkt_${suffix}`;
  await db.query(
    `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "textBody", purpose, "variableSchema")
     values ($1, $2, 'EMAIL', 'Newsletter', 'News', 'News for you.', 'APPROVED', 'plain', 'News for you.', 'MARKETING', '[]'::jsonb)`, [marketingId, A.tenantId]);
  const validated = templates.validateTemplateContent({ editorType: "blocks", purpose: "BUSINESS_COMMUNICATION", subject: "Your brochure, {{name}}",
    variables: [{ key: "name", source: "lead", fieldId: "lead_name", required: false, default: "there" }],
    designJson: { schemaVersion: 1, type: "email", blocks: [
      { type: "text", id: "t1", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Designed for " }, { type: "variable", attrs: { key: "name" } }] }] } }] } } as never,
  { channel: "EMAIL", catalogue: fields.STANDARD_TEMPLATE_FIELDS, access: { leads: {}, opportunities: {} } });
  assert.ok(validated.ok, "block template validates");
  const storedBlock = pipeline.prepareTemplateContentForStorage(validated.ok ? validated.content : (null as never));
  assert.ok(storedBlock.ok, "block template renders for storage");
  const block = storedBlock.ok ? storedBlock.content : (null as never);
  const designed = (t: SendableTenant) => `tpl_designed_${t.tenantId}`;
  for (const t of [A, B, L]) {
    await db.query(
      `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "designJson", "designSchemaVersion", "htmlBody", "textBody", purpose, "variableSchema", "sanitizerVersion")
       values ($1, $2, 'EMAIL', 'Brochure', $3, $4, 'APPROVED', 'blocks', $5::jsonb, $6, $7, $4, 'BUSINESS_COMMUNICATION', $8::jsonb, $9)`,
      [designed(t), t.tenantId, block.subject, block.textBody, JSON.stringify(block.designJson), block.designSchemaVersion, block.htmlBody, JSON.stringify(block.variables), block.sanitizerVersion]);
  }

  // ---- Helpers ----
  const refOf = (outcome: Awaited<ReturnType<typeof email.sendManualRecordEmail>>): string => {
    assert.ok(outcome.status !== "PENDING_APPROVAL" && outcome.messageRef, tag("a queued message reference"));
    return outcome.messageRef;
  };
  const as = <T>(user: SessionUser, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId }, work);
  const codeOf = async (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) =>
    error instanceof email.ManualEmailError || error instanceof intent.SendIntentError ? error.code : `other:${error instanceof Error ? error.message : String(error)}`);
  const counts = async (t: SendableTenant) => (await db.query(
    `select (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = 'COMM_SERVICE') as comm,
            (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = 'LEGACY') as legacy,
            (select count(*)::int from "CommunicationCreditReservation" where "tenantId" = $1) as reservations,
            (select count(*)::int from "CommunicationSentSnapshot" where "tenantId" = $1 and "expiresAt" > now()) as live,
            (select count(*)::int from "PrivilegedActionRequest" where "tenantId" = $1) as requests`, [t.tenantId])).rows[0];
  const refuse = async (t: SendableTenant, label: string, expected: string, work: () => Promise<unknown>) => {
    const before = await counts(t);
    assert.equal(await codeOf(work()), expected, tag(label));
    assert.deepEqual(await counts(t), before, tag(`${label}: nothing written`));
  };
  const record = (t: SendableTenant, which: "lead" | "dne" = "lead") => ({ entityType: "LEAD" as const, entityId: leads[t.tenantId][which] });
  const hostileDoc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello " }, { type: "text", text: "Asha", marks: [{ type: "bold" }] }, { type: "text", text: "," }] },
      { type: "paragraph", content: [{ type: "text", text: "<script>alert(1)</script><b onclick=\"steal()\">x</b>" }] },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Fees" }] }] }] },
      { type: "paragraph", content: [{ type: "text", text: "brochure", marks: [{ type: "link", attrs: { href: "https://example.org/brochure" } }] }] },
    ],
  };
  const composed = (t: SendableTenant, extra: Record<string, unknown> = {}) => ({ ...record(t), subject: "Your visit", body: hostileDoc, ...extra });
  const outboxRow = async (id: string) => (await db.query(`select * from "CommunicationOutbox" where id = $1`, [id])).rows[0];
  const noMarkup = (html: string) => {
    assert.doesNotMatch(html, /<script/i, tag("no <script> element"));
    assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i, tag("no event handler attribute on any element"));
    assert.doesNotMatch(html, /javascript:/i, tag("no javascript: URL"));
  };

  const adminA = sessionUser(A, "admin");
  const staffA = sessionUser(A, "staff");
  const adminL = sessionUser(L, "admin");
  const staffL = sessionUser(L, "staff");

  // ---- RLS proof: in mode true the composer's tenant work runs on the restricted runtime login ----
  if (mode === "true") {
    await db.query(`revoke insert on public."CommunicationOutbox" from "${names.rt}"`);
    assert.match(await codeOf(as(adminA, () => email.sendManualRecordEmail(adminA, composed(A)))), /permission denied/, tag("COMM_SERVICE composer send runs on the non-bypass runtime login"));
    assert.match(await codeOf(as(adminL, () => email.sendManualRecordEmail(adminL, composed(L)))), /permission denied/, tag("legacy composer send runs on the non-bypass runtime login"));
    await db.query(`grant insert on public."CommunicationOutbox" to "${names.rt}"`);
    ok(tag("ENFORCE_TENANT_RLS=true: both composer routes write through the restricted runtime login (revoke probe)"));
  }

  // ---- 1. Workspace on route SES (COMM_SERVICE) ----
  const contextA = await as(adminA, () => email.getManualEmailContext(adminA, record(A)));
  assert.equal(contextA.route, "COMM_SERVICE", tag("SES workspace routes the composer to COMM_SERVICE"));
  assert.equal(contextA.blocked, null);
  assert.equal(contextA.recipient, `asha.${A.tenantId}@example.org`);
  assert.ok(contextA.from.mode === "PICK" && contextA.from.defaultSenderId === A.senderId, tag("default business sender preselected"));
  assert.deepEqual(contextA.templates.map(row => [row.id, row.kind]).sort(), [[designed(A), "DESIGNED"], [plainId, "EDITABLE"]].sort(), tag("one-to-one templates only (marketing and other workspaces' excluded)"));
  const staffContext = await as(staffA, () => email.getManualEmailContext(staffA, record(A)));
  assert.ok(staffContext.from.mode === "PICK" && !staffContext.from.senders.some(sender => sender.id === restrictedSender), tag("a sender the person may not use is not offered"));
  const filled = await as(adminA, () => email.renderManualEmailTemplate(adminA, { ...record(A), templateId: plainId }));
  assert.ok(filled.kind === "EDITABLE" && filled.subject === "Hello Asha Rao", tag("simple template filled from the record on the server"));
  assert.deepEqual(filled.kind === "EDITABLE" ? filled.body.content[0] : null, { type: "paragraph", content: [{ type: "text", text: "Hi Asha Rao," }] });
  ok(tag("SES workspace: context (route, recipient, default sender, one-to-one templates, permitted senders only) and a simple template filled from the record"));

  const beforeSend = await counts(A);
  const sent = await as(adminA, () => email.sendManualRecordEmail(adminA, composed(A)));
  assert.ok(sent.status === "QUEUED" && sent.route === "COMM_SERVICE" && sent.messageRef, tag("queued on COMM_SERVICE"));
  const afterSend = await counts(A);
  assert.deepEqual([afterSend.comm - beforeSend.comm, afterSend.legacy - beforeSend.legacy, afterSend.reservations - beforeSend.reservations, afterSend.live - beforeSend.live], [1, 0, 1, 1], tag("one COMM_SERVICE row, one credit reservation, one live snapshot, no legacy row"));
  const row = await outboxRow(refOf(sent));
  assert.deepEqual([row.category, row.entryPoint, row.actorKind, row.consentPurposeKey, row.entityType, row.entityId, row.createdBy, row.senderIdentityId, row.body, row.subject],
    ["BUSINESS_COMMUNICATION", "INDIVIDUAL", "USER", "business_updates", "LEAD", leads[A.tenantId].lead, adminA.id, A.senderId, "", "Your visit"], tag("outbox row: business email, individual send by the person, about the lead; the subject for the Activity line (owner, 25 Dec 2026), the body only in the snapshot"));
  const reservation = (await db.query(`select state from "CommunicationCreditReservation" where "tenantId" = $1 and "intentRef" = $2`, [A.tenantId, row.id])).rows[0];
  assert.equal(reservation?.state, "RESERVED", tag("credits reserved for the message"));
  const snap = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: row.id })).document;
  assert.equal(snap.subject, "Your visit");
  assert.ok(snap.html && snap.html.includes("<strong>Asha</strong>") && /<li[^>]*>Fees<\/li>/.test(snap.html) && snap.html.includes('href="https://example.org/brochure"'), tag("snapshot HTML keeps the formatting"));
  noMarkup(snap.html ?? "");
  assert.ok((snap.html ?? "").includes("&lt;script&gt;"), tag("the typed <script> is escaped text"));
  assert.ok((snap.text ?? "").includes("Hello Asha,") && (snap.text ?? "").includes("- Fees") && (snap.text ?? "").includes("brochure (https://example.org/brochure)"), tag("plain-text part present"));
  assert.equal(snap.compliance.unsubscribe, "NONE", tag("business email: no unsubscribe footer"));
  ok(tag("composer send on COMM_SERVICE: one INDIVIDUAL BUSINESS_COMMUNICATION outbox row by the person, credits RESERVED, sealed snapshot with sanitized HTML (formatting kept; no <script>, no handler, no javascript:) and the plain-text part"));

  // 22 Dec 2026 (owner: opens and clicks on every workspace email to leads): with COMM_CLICK_TRACKING=on
  // the composer email carries the open pixel and its web link goes through the click redirect, catalogued
  // for this email (0208 scope MESSAGE); the outbox row says so; opening and clicking land on the message
  // timeline; a tampered destination is refused. With tracking off (the send above) nothing changes.
  assert.deepEqual(row.payload, {}, tag("tracking off: the row isn't marked tracked"));
  assert.doesNotMatch(snap.html ?? "", /\/t\/[oc]\//, tag("tracking off: no pixel, no redirect"));
  const trackingBefore = process.env.COMM_CLICK_TRACKING;
  process.env.COMM_CLICK_TRACKING = "on";
  try {
    const trackedSend = await as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, { subject: "Your visit, tracked" })));
    const trackedRow = await outboxRow(refOf(trackedSend));
    assert.deepEqual(trackedRow.payload, { openTracking: true, clickTracking: true, linkCatalogue: "MESSAGE" }, tag("tracking on: the row records opens, clicks and its own link catalogue"));
    const trackedSnap = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: trackedRow.id })).document;
    const pixel = /<img src="https:\/\/crm\.example\.test\/t\/o\/([^"]+)" width="1" height="1"/.exec(trackedSnap.html ?? "");
    assert.ok(pixel, tag("tracking on: the composer email carries the open pixel"));
    const redirect = /<a [^>]*href="https:\/\/crm\.example\.test\/t\/c\/([^"]+)"/.exec(trackedSnap.html ?? "");
    assert.ok(redirect && !(trackedSnap.html ?? "").includes('href="https://example.org/brochure"'), tag("tracking on: the web link goes through the click redirect"));
    const catalogued = (await db.query(`select "linkKey", tracked, "redirectBase", "sanitizedUrl" from "CommunicationLinkCatalogue" where "tenantId" = $1 and "scopeKind" = 'MESSAGE' and "scopeId" = $2 order by "linkKey"`, [A.tenantId, trackedRow.id])).rows;
    assert.ok(catalogued.some((entry: any) => entry.tracked && entry.redirectBase === "https://example.org/brochure"), tag("the link is catalogued for this email"));
    const tracking = await import("../src/lib/server/comm-tracking");
    // A person, not a scanner: the open a minute and the click two minutes after sending (opens within
    // 10 s and fast clicks are flagged automatic and never become the latest activity).
    const openAt = new Date(Date.now() + 60_000);
    const clickAt = new Date(Date.now() + 120_000);
    const clicked = await tracking.recordClick(redirect![1], { method: "GET", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36", ip: "203.0.113.9" } as any, clickAt);
    assert.equal(clicked.outcome, "REDIRECT", tag("a click redirects"));
    assert.equal((clicked as any).destination, "https://example.org/brochure", tag("to the link's real address"));
    const tokens = await import("../src/lib/server/comm-tracking-token");
    const decoded = tokens.decodeClickToken(redirect![1]);
    assert.equal(decoded.status, "valid");
    const forged = tokens.mintClickToken({ tenantId: A.tenantId, messageId: trackedRow.id, linkKey: (decoded as any).payload.linkKey, destination: "https://evil.example/steal" });
    assert.equal((await tracking.recordClick(forged, { method: "GET", userAgent: "Mozilla/5.0 Chrome/130", ip: "203.0.113.9" } as any)).outcome, "NOT_FOUND", tag("a destination not in the email's catalogue is refused"));
    const opened = await tracking.recordOpen(pixel![1], { method: "GET", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36", ip: "203.0.113.9" } as any, openAt);
    assert.equal(opened.outcome, "RECORDED", tag("opening it records an open"));
    const openRows = (await db.query(`select 1 from "CommunicationMessageEvent" where "tenantId" = $1 and "outboxId" = $2 and "eventType" = 'OPEN'`, [A.tenantId, trackedRow.id])).rows;
    assert.equal(openRows.length, 1, tag("one OPEN row on the message timeline"));
    const clickRows = (await db.query(`select 1 from "CommunicationMessageEvent" where "tenantId" = $1 and "outboxId" = $2 and "eventType" = 'CLICK'`, [A.tenantId, trackedRow.id])).rows;
    assert.equal(clickRows.length, 1, tag("one CLICK row on the message timeline"));
    // 22 Dec 2026: the open and the click refresh the email's activity ("Latest activity"), not only the
    // next provider event; the record's message history shows only the rows the owner asked for.
    const activity = (await db.query(`select a."latestEventType", a."latestEventAt" from "CommunicationOutbox" o join "Activity" a on a.id = o."activityId" and a."tenantId" = o."tenantId" where o."tenantId" = $1 and o.id = $2`, [A.tenantId, trackedRow.id])).rows[0];
    assert.ok(activity, tag("the email has its activity on the record"));
    assert.equal(activity.latestEventType, "CLICK", tag("Latest activity becomes the click"));
    assert.equal(new Date(activity.latestEventAt).toISOString(), clickAt.toISOString(), tag("at the click's time"));
    const timeline = await import("../src/lib/server/comm-timeline");
    const history = (await timeline.listMessageEvents(async (sql, values) => (await db.query(sql, values)).rows, A.tenantId, [trackedRow.id])).get(trackedRow.id) ?? [];
    assert.deepEqual(history.map((event) => event.label), ["Queued", "Opened", "Link clicked"], tag("message history: Queued, Opened, Link clicked"));
  } finally {
    if (trackingBefore === undefined) delete process.env.COMM_CLICK_TRACKING; else process.env.COMM_CLICK_TRACKING = trackingBefore;
  }
  ok(tag("workspace email tracking: pixel and click redirect only with tracking on, links catalogued per email, row flagged for the reports, open and click on the message timeline and as Latest activity, forged destination refused"));

  // The intent's own sanitizer: hostile composer HTML handed straight to createSendIntent (server option).
  const hostile = await as(adminA, () => intent.createSendIntent("INDIVIDUAL", { kind: "USER", user: adminA }, {
    category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Raw", text: "Hi x",
    html: '<p onclick="steal()">Hi <a href="javascript:alert(1)">x</a><script>alert(1)</script><img src="http://tracker.example/p.gif" onerror="x()"></p>',
    recipients: [{ to: `asha.${A.tenantId}@example.org`, record: record(A) }],
  }, {}, { composerHtml: true }));
  const hostileSnap = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: hostile.messages[0].messageRef })).document;
  noMarkup(hostileSnap.html ?? "");
  assert.doesNotMatch(hostileSnap.html ?? "", /tracker\.example/, tag("http image dropped"));
  assert.ok((hostileSnap.html ?? "").includes("Hi "), tag("text kept"));
  await refuse(A, "the same HTML without the server option (any request body)", "HTML_NOT_SUPPORTED", () => as(adminA, () => intent.createSendIntent("INDIVIDUAL", { kind: "USER", user: adminA }, {
    category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Raw", text: "Hi", html: "<p>Hi</p>", recipients: [{ to: `asha.${A.tenantId}@example.org` }],
  })));
  await refuse(A, "the server option for a workflow", "INVALID_REQUEST", () => intent.createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: A.tenantId }, {
    category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Raw", text: "Hi", html: "<p>Hi</p>", recipients: [{ to: `asha.${A.tenantId}@example.org` }],
  }, {}, { composerHtml: true }));
  ok(tag("send intent sanitizes composer HTML again before the snapshot (handlers, javascript:, <script>, http image removed); HTML without the server option is refused HTML_NOT_SUPPORTED, the option for a workflow INVALID_REQUEST; nothing written on refusal"));

  // Refusals on the SES workspace, nothing written.
  await refuse(A, "browser HTML instead of the document", "BODY_INVALID", () => as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, { body: "<p onclick=x>hi</p>" }))));
  await refuse(A, "a document node carrying a handler attribute", "BODY_INVALID", () => as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, {
    body: { type: "doc", content: [{ type: "paragraph", attrs: { onclick: "steal()" }, content: [{ type: "text", text: "hi" }] }] } }))));
  await refuse(A, "a javascript: link", "BODY_INVALID", () => as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, {
    body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }] } }))));
  await refuse(A, "a recipient field in the body", "INVALID_REQUEST", () => as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, { recipient: "other@example.org" }))));
  await refuse(A, "a sender the staff member may not use", "SENDER_NOT_PERMITTED", () => as(staffA, () => email.sendManualRecordEmail(staffA, composed(A, { senderId: restrictedSender }))));
  await refuse(A, "another workspace's sender", "SENDER_NOT_FOUND", () => as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, { senderId: B.senderId }))));
  await refuse(A, "another workspace's template", "TEMPLATE_NOT_FOUND", () => as(adminA, () => email.sendManualRecordEmail(adminA, { ...record(A), templateId: designed(B) })));
  await refuse(A, "another workspace's template (render)", "TEMPLATE_NOT_FOUND", () => as(adminA, () => email.renderManualEmailTemplate(adminA, { ...record(A), templateId: designed(B) })));
  await refuse(A, "a marketing template", "TEMPLATE_NOT_ALLOWED", () => as(adminA, () => email.sendManualRecordEmail(adminA, { ...record(A), templateId: marketingId })));
  await refuse(A, "another workspace's lead", "RECORD_NOT_FOUND", () => as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, { entityId: leads[B.tenantId].lead }))));
  const staffSent = await as(staffA, () => email.sendManualRecordEmail(staffA, composed(A, { senderId: A.senderId })));
  assert.equal(staffSent.status, "QUEUED", tag("the staff member's permitted sender works"));
  assert.equal((await outboxRow(refOf(staffSent))).senderIdentityId, A.senderId);
  ok(tag("refused with nothing written: browser HTML, a handler-carrying document, a javascript: link, a recipient in the body, a sender the user may not use (SENDER_NOT_PERMITTED), another workspace's sender (SENDER_NOT_FOUND), template (TEMPLATE_NOT_FOUND) and lead, a marketing template; the permitted sender is accepted"));

  // ---- 2. Designed template by id ----
  const designedSent = await as(adminA, () => email.sendManualRecordEmail(adminA, { ...record(A), templateId: designed(A) }));
  assert.equal(designedSent.status, "QUEUED");
  const designedRow = await outboxRow(refOf(designedSent));
  assert.deepEqual([designedRow.templateId, designedRow.category, designedRow.dispatcher], [designed(A), "BUSINESS_COMMUNICATION", "COMM_SERVICE"]);
  const designedSnap = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: designedRow.id })).document;
  assert.equal(designedSnap.subject, "Your brochure, Asha Rao", tag("designed subject filled from the record"));
  assert.ok((designedSnap.html ?? "").includes("Designed for Asha Rao"), tag("designed HTML sent as designed, values filled"));
  assert.deepEqual(designedRow.payload.mergedFields, ["lead.name"], tag("the row keeps which fields the template showed (merged-fields.ts)"));
  const filledSent = await as(adminA, () => email.sendManualRecordEmail(adminA, composed(A, { filledFrom: plainId })));
  assert.deepEqual((await outboxRow(refOf(filledSent))).payload.mergedFields, ["lead.name"], tag("so does an email the person wrote on from a filled template"));
  assert.equal((await db.query(`select "usedAt" is not null as used from "CommunicationTemplate" where id = $1`, [designed(A)])).rows[0].used, true, tag("template version marked used"));
  const preview = await as(adminA, () => email.renderManualEmailTemplate(adminA, { ...record(A), templateId: designed(A) }));
  assert.ok(preview.kind === "DESIGNED" && (preview.previewHtml ?? "").includes("Designed for Asha Rao") && (preview.previewHtml ?? "").includes("Content-Security-Policy"), tag("designed template preview (inert)"));
  ok(tag("designed business template sent by id: outbox templateId, values filled in the snapshot, version marked used; read-only preview rendered"));

  // ---- 3. Workspace on the legacy route ----
  const contextL = await as(adminL, () => email.getManualEmailContext(adminL, record(L)));
  assert.deepEqual([contextL.route, contextL.html, contextL.from.mode], ["LEGACY", false, "WORKSPACE_DEFAULT"], tag("legacy workspace: LEGACY route, plain text, default sender"));
  assert.ok(contextL.from.mode === "WORKSPACE_DEFAULT" && contextL.from.address === `admissions@legacy-${suffix}.example`);
  assert.deepEqual(contextL.templates.map(row => row.id), [], tag("no designed templates offered on the legacy route"));
  const beforeLegacy = await counts(L);
  const legacySent = await as(adminL, () => email.sendManualRecordEmail(adminL, composed(L)));
  assert.ok(legacySent.status === "QUEUED" && legacySent.route === "LEGACY" && legacySent.messageRef, tag("queued on the legacy route"));
  const afterLegacy = await counts(L);
  assert.deepEqual([afterLegacy.legacy - beforeLegacy.legacy, afterLegacy.comm - beforeLegacy.comm, afterLegacy.reservations - beforeLegacy.reservations], [1, 0, 0], tag("one LEGACY row, no COMM_SERVICE row, no credits"));
  const legacyRow = await outboxRow(refOf(legacySent));
  assert.deepEqual([legacyRow.dispatcher, legacyRow.sourceType, legacyRow.sourceId, legacyRow.entityType, legacyRow.entityId, legacyRow.status, legacyRow.subject, legacyRow.recipient, legacyRow.senderIdentityId, legacyRow.createdBy],
    ["LEGACY", "MANUAL", leads[L.tenantId].lead, "LEAD", leads[L.tenantId].lead, "QUEUED", "Your visit", `asha.${L.tenantId}@example.org`, null, adminL.id], tag("legacy row: MANUAL, about the lead, from the workspace default"));
  assert.ok(legacyRow.body.includes("Hello Asha,") && legacyRow.body.includes("- Fees") && legacyRow.body.includes("brochure (https://example.org/brochure)"), tag("legacy body is the plain-text part"));
  assert.ok(legacyRow.body.includes("<script>alert(1)</script>"), tag("typed text kept as text (the legacy connector sends text/plain)"));
  assert.doesNotMatch(legacyRow.body, /<strong>|<p[\s>]|<li/i, tag("no HTML markup in the legacy body"));
  assert.ok(legacyRow.activityId, tag("timeline activity created for the record (createMessageActivity)"));
  await refuse(L, "a chosen sender on the legacy route", "SENDER_NOT_SUPPORTED", () => as(adminL, () => email.sendManualRecordEmail(adminL, composed(L, { senderId: L.senderId }))));
  await refuse(L, "a designed template on the legacy route", "TEMPLATE_NOT_ALLOWED", () => as(adminL, () => email.sendManualRecordEmail(adminL, { ...record(L), templateId: designed(L) })));
  await refuse(L, "a designed template on the legacy route (render)", "TEMPLATE_NOT_ALLOWED", () => as(adminL, () => email.renderManualEmailTemplate(adminL, { ...record(L), templateId: designed(L) })));
  ok(tag("legacy workspace: plain text queued through queueCommunicationForTenant (MANUAL, LEGACY row, timeline activity, no credits); a chosen sender and a designed template are refused with nothing written"));

  // ---- 4. Do not Email ----
  for (const [t, user] of [[A, adminA], [L, adminL]] as const) {
    const ctx = await as(user, () => email.getManualEmailContext(user, record(t, "dne")));
    assert.equal(ctx.blocked?.code, "DO_NOT_EMAIL", tag(`${t === A ? "SES" : "legacy"} context: Do not Email reported`));
    await refuse(t, `${t === A ? "SES" : "legacy"} workspace: Do not Email lead`, "DO_NOT_EMAIL", () => as(user, () => email.sendManualRecordEmail(user, composed(t, { entityId: leads[t.tenantId].dne }))));
  }
  ok(tag("Do not Email lead: reported by the context and refused up front on both routes, nothing written"));

  // ---- 5. Approval ----
  for (const t of [A, L]) await db.query(`insert into "AiProviderSettings" ("tenantId", "approvalRequiredForExternalSends") values ($1, true)`, [t.tenantId]);
  for (const [t, staff, route] of [[A, staffA, "COMM_SERVICE"], [L, staffL, "LEGACY"]] as const) {
    const before = await counts(t);
    const pending = await as(staff, () => email.sendManualRecordEmail(staff, composed(t)));
    assert.equal(pending.status, "PENDING_APPROVAL", tag(`${route}: a non-admin's email waits for approval`));
    const mid = await counts(t);
    assert.deepEqual([mid.comm, mid.legacy, mid.reservations, mid.requests - before.requests], [before.comm, before.legacy, before.reservations, 1], tag(`${route}: one request, nothing sent or reserved`));
    const request = (await db.query(`select status, "actionType", "requestedBy", payload from "PrivilegedActionRequest" where id = $1`, [pending.status === "PENDING_APPROVAL" ? pending.requestId : ""])).rows[0];
    assert.deepEqual([request.status, request.actionType, request.requestedBy, request.payload.kind, request.payload.recipient], ["PENDING", "AI_EXTERNAL_SEND", staff.id, "RICH_EMAIL", `asha.${t.tenantId}@example.org`]);
    assert.ok(String(request.payload.body).includes("Hello Asha,") && request.payload.doc, tag(`${route}: the approver reads subject + text; the document is stored`));
    const approver = sessionUser(t, "admin");
    const decided = await as(approver, () => privileged.approvePrivilegedActionRequest(approver, pending.status === "PENDING_APPROVAL" ? pending.requestId : ""));
    assert.equal(decided.status, "EXECUTED", tag(`${route}: approved and executed`));
    const after = await counts(t);
    const sentRow = (await db.query(`select * from "CommunicationOutbox" where "tenantId" = $1 and "createdBy" = $2 order by "createdAt" desc limit 1`, [t.tenantId, staff.id])).rows[0];
    if (route === "COMM_SERVICE") {
      assert.deepEqual([after.comm - before.comm, after.reservations - before.reservations], [1, 1], tag("approved: one COMM_SERVICE row and reservation"));
      assert.deepEqual([sentRow.dispatcher, sentRow.category, sentRow.entryPoint], ["COMM_SERVICE", "BUSINESS_COMMUNICATION", "INDIVIDUAL"]);
      const approvedSnap = (await snapshots.readSentSnapshotForDispatch({ tenantId: t.tenantId, messageRef: sentRow.id })).document;
      noMarkup(approvedSnap.html ?? "");
      assert.ok((approvedSnap.html ?? "").includes("<strong>Asha</strong>") && (approvedSnap.text ?? "").includes("Hello Asha,"), tag("approved: re-composed and sanitized"));
    } else {
      assert.equal(after.legacy - before.legacy, 1, tag("approved: one LEGACY row"));
      assert.deepEqual([sentRow.dispatcher, sentRow.sourceType, sentRow.subject], ["LEGACY", "MANUAL", "Your visit"]);
      assert.ok(sentRow.body.includes("Hello Asha,") && !/<strong>/.test(sentRow.body), tag("approved: plain text queued"));
    }
    assert.equal((await db.query(`select status from "PrivilegedActionRequest" where id = $1`, [pending.status === "PENDING_APPROVAL" ? pending.requestId : ""])).rows[0].status, "EXECUTED");
  }
  // An email written on from a filled template says which fields were filled in, for its approver (approval-messages.ts).
  const fromTemplate = await as(staffA, () => email.sendManualRecordEmail(staffA, composed(A, { filledFrom: plainId })));
  const kept = (await db.query(`select payload from "PrivilegedActionRequest" where id = $1`, [fromTemplate.status === "PENDING_APPROVAL" ? fromTemplate.requestId : ""])).rows[0];
  assert.deepEqual(kept.payload.mergedFields, ["lead.name"], tag("a request keeps which fields its template filled in"));
  // The approver may not be the requester; an admin sends directly even with approval on.
  const adminDirect = await as(adminA, () => email.sendManualRecordEmail(adminA, composed(A)));
  assert.equal(adminDirect.status, "QUEUED", tag("an admin sends directly"));
  ok(tag("approval: a non-admin's email becomes a RICH_EMAIL request with nothing sent; a second person approves; it is composed, sanitized and queued again as the requester (COMM_SERVICE and LEGACY); admins send directly"));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
