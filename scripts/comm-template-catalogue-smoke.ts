// Communications P3 WP-3B: migration 0187 and the template catalogue service on a generated PostgreSQL
// 16 database (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster, ports
// 55620-55629 only; never production, never DATABASE_URL's database). Nothing here sends.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55620/postgres PSQL_PATH=.../psql \
//   P3B_TREE_ROOT=/scratch npx tsx scripts/comm-template-catalogue-smoke.ts
//
// 1. The chain below 0187 is bootstrapped by a superuser app login (crm_app, as before the restricted
//    login release) with BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql, a legacy APPROVED template
//    is written, the database is hardened (deploy/vps/sql/harden-db-roles.sql), then 0187 is applied
//    by db-migrate-local.js --upgrade as the NON-superuser owner. Still HARDENED; a rerun skips 0187.
//    Every URL handed to the runner is built here and asserted (loopback, generated database, login).
// 2. Schema: ownership, row security (folders forced; platform catalogue enabled with a SELECT-only
//    policy), explicit grants, the seeded starter templates (valid documents, text part matches the
//    derived text, hash present), the legacy row hashed and still a plain template, constraints.
// 3. The immutability trigger: drafts editable; submitted, approved, rejected and used versions
//    frozen; APPROVED final; usedAt set once; used versions can't be deleted; identity immutable; the
//    app can't set contentHash; folder removal empties folderId even on an approved version; the
//    platform catalogue's published content frozen, forward-only status, drafts-only delete.
// 4. Row security through a generated restricted runtime login (NOBYPASSRLS): folders and templates
//    of the own workspace only, nothing without a workspace, foreign inserts refused; the catalogue
//    readable only when PUBLISHED and not writable.
// 5. The service in BOTH ENFORCE_TENANT_RLS modes: create, folder, clone, version, draft edit, frozen
//    after approval (409), masked preview of a custom field the viewer can't read, another
//    workspace's ids NOT_FOUND, audit rows, the test-send stub.
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { blockDocumentToText, parseBlockDocument } from "../src/lib/communication-templates/block-document";
import { templateVariableListSchema } from "../src/lib/communication-templates/variables";
import { ciDisposablePortAllowed } from "./lib/ci-disposable-port";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0187_communication_template_catalogue.sql";
const hex = randomBytes(4).toString("hex");
const DB = `p3b_${hex}`;
const OTHER_DB = `p3b_${hex}_other`;
const names = { app: "crm_app", owner: "crm_owner", boot: "crm_bootstrap", admin: "crm_admin", runtime: `p3b_${hex}_rt` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
const trees: string[] = [];

function treeRoot() {
  const root = process.env.P3B_TREE_ROOT;
  if (!root) throw new Error("Set P3B_TREE_ROOT to a scratch folder for the temporary migration trees.");
  mkdirSync(root, { recursive: true });
  return resolve(root);
}

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  const port = Number(url.port);
  if (!(port >= 55620 && port <= 55629) && !ciDisposablePortAllowed(port)) throw new Error("Only the disposable WP-3B cluster ports 55620-55629 are allowed.");
  url.pathname = "/postgres";
  return url;
}
const urlFor = (user: string | null, password: string | null, database: string) => {
  const url = adminBaseUrl();
  if (user) url.username = user;
  if (password) url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};
function assertGeneratedUrl(value: string, user: string) {
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "loopback only");
  assert.equal(url.port, adminBaseUrl().port, "the disposable cluster's port");
  assert.equal(url.pathname, `/${DB}`, "the generated database only");
  assert.equal(decodeURIComponent(url.username), user, `login ${user}`);
}

function buildTree(maxExclusive: string, label: string) {
  const dir = mkdtempSync(join(treeRoot(), `p3b-tree-${label}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // P3B_EXCLUDE=0186_x.sql,... leaves out other agents' in-progress migrations if they don't apply yet.
    const excluded = (process.env.P3B_EXCLUDE ?? "").split(",").filter(Boolean).includes(file);
    if (file.endsWith(".sql") && file < maxExclusive && !excluded) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

function migrate(cwd: string, appUrl: string, direct: string, upgrade: boolean) {
  assertGeneratedUrl(appUrl, names.app);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: appUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", PSQL_PATH: PSQL, TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}
function psqlFile(file: string, vars: Record<string, string>, preamble = "") {
  const args = [urlFor(null, null, DB), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
  const result = spawnSync(PSQL, args, { input: preamble + readFileSync(join(ROOT, "deploy/vps/sql", file), "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function hardened() {
  const result = psqlFile("check-db-roles.sql", { app_role: names.app, owner_role: names.owner, admin_role: names.admin, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter((line) => line.startsWith("FAIL")) };
}
async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
async function rejectsWith(promise: Promise<unknown>, pattern: RegExp, label: string) {
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? `${(error as { code?: string }).code ?? ""} ${error.message}` : String(error)), label);
}

const LEGACY_ID = "legacy-approved-0001";
const DESIGN = { schemaVersion: 1, type: "email", blocks: [{ type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi" }] }] } }, { type: "footer", id: "f" }] };

async function insertTemplate(db: Client, row: { id: string; tenant: string; name: string; status?: string; editorType?: string; designJson?: unknown; channel?: string; purpose?: string | null; htmlBody?: string | null; textBody?: string | null; folderId?: string | null }) {
  return db.query(
    `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "designJson", "designSchemaVersion", purpose, "htmlBody", "textBody", "folderId", "updatedAt")
     values ($1, $2, $3, $4, 'S', 'B', $5, $6, $7, $8, $9, $10, $11, $12, now())`,
    [row.id, row.tenant, row.channel ?? "EMAIL", row.name, row.status ?? "DRAFT", row.editorType ?? "plain", row.designJson ? JSON.stringify(row.designJson) : null, row.designJson ? 1 : null, row.purpose === undefined ? "MARKETING" : row.purpose, row.htmlBody ?? null, row.textBody ?? null, row.folderId ?? null],
  );
}

async function schemaChecks(db: Client) {
  const tables = (await db.query(
    `select relname, pg_get_userbyid(relowner) as owner, relrowsecurity as rls, relforcerowsecurity as force, coalesce(array_to_string(relacl, ','), '') as acl
       from pg_class where relname in ('CommunicationTemplateFolder', 'PlatformCommunicationTemplate') order by relname`,
  )).rows;
  assert.deepEqual(tables.map((t) => [t.relname, t.owner, t.rls, t.force]), [["CommunicationTemplateFolder", names.owner, true, true], ["PlatformCommunicationTemplate", names.owner, true, false]]);
  for (const table of tables) {
    assert.doesNotMatch(table.acl, /(^|,)=[a-zA-Z]/, `${table.relname}: PUBLIC holds no privilege`);
    assert.match(table.acl, new RegExp(`${names.app}=[a-zA-Z]*a[a-zA-Z]*r[a-zA-Z]*w[a-zA-Z]*d`), `${table.relname}: explicit crm_app grant`);
  }
  const policies = (await db.query(`select tablename, policyname, cmd from pg_policies where tablename in ('CommunicationTemplateFolder', 'PlatformCommunicationTemplate') order by 1`)).rows;
  assert.deepEqual(policies.map((p) => [p.tablename, p.policyname, p.cmd]), [["CommunicationTemplateFolder", "tenant_scope", "ALL"], ["PlatformCommunicationTemplate", "platform_template_read", "SELECT"]]);

  // Seeded starter templates.
  const seeds = (await db.query(`select id, status, "editorType", "designJson", "textBody", "variableSchema", "contentHash" from "PlatformCommunicationTemplate" order by id`)).rows;
  assert.deepEqual(seeds.map((s) => s.id), ["starter_event_invitation_v1", "starter_follow_up_v1", "starter_newsletter_v1"]);
  for (const seed of seeds) {
    assert.equal(seed.status, "PUBLISHED");
    assert.match(seed.contentHash, /^[0-9a-f]{64}$/);
    assert.ok(templateVariableListSchema.safeParse(seed.variableSchema).success, `${seed.id}: variables valid`);
    if (seed.editorType === "blocks") {
      const parsed = parseBlockDocument(seed.designJson);
      assert.ok(parsed.ok, `${seed.id}: design valid`);
      if (parsed.ok) assert.equal(seed.textBody, blockDocumentToText(parsed.value), `${seed.id}: text part matches the design`);
    }
  }

  // The legacy row written before 0187: hashed, a plain template, still APPROVED and now frozen.
  const legacy = (await db.query(`select "editorType", purpose, "contentHash", "approvalStatus", "variableSchema" from "CommunicationTemplate" where id = $1`, [LEGACY_ID])).rows[0];
  assert.equal(legacy.editorType, "plain");
  assert.equal(legacy.purpose, null);
  assert.equal(legacy.approvalStatus, "APPROVED");
  assert.match(legacy.contentHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(legacy.variableSchema, []);
  await rejectsWith(db.query(`update "CommunicationTemplate" set body = 'changed' where id = $1`, [LEGACY_ID]), /COMM_TEMPLATE_VERSION_IMMUTABLE/, "legacy approved row frozen");

  // Constraints.
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ('p3b_s1', 'S1', now()), ('p3b_s2', 'S2', now())`);
  await rejectsWith(insertTemplate(db, { id: "c1", tenant: "p3b_s1", name: "c1", editorType: "mjml" }), /CommunicationTemplate_editor_type/, "editor type enumerated");
  await rejectsWith(insertTemplate(db, { id: "c2", tenant: "p3b_s1", name: "c2", editorType: "blocks" }), /design_pair/, "blocks needs a design");
  await rejectsWith(insertTemplate(db, { id: "c3", tenant: "p3b_s1", name: "c3", designJson: DESIGN }), /design_pair/, "plain can't carry a design");
  await rejectsWith(insertTemplate(db, { id: "c4", tenant: "p3b_s1", name: "c4", editorType: "custom_html", textBody: "t" }), /html_parts/, "custom HTML needs HTML");
  await rejectsWith(insertTemplate(db, { id: "c5", tenant: "p3b_s1", name: "c5", purpose: "AUTHENTICATION" }), /CommunicationTemplate_purpose/, "no AUTHENTICATION tenant templates");
  await rejectsWith(insertTemplate(db, { id: "c6", tenant: "p3b_s1", name: "c6", channel: "WHATSAPP", editorType: "blocks", designJson: DESIGN }), /editor_channel/, "WhatsApp is plain only");
  await rejectsWith(insertTemplate(db, { id: "c7", tenant: "p3b_s1", name: "c7", htmlBody: "<p>x</p>" }), /html_parts/, "plain has no HTML part");

  // Folders: same-workspace only; removal empties folderId even on an approved version.
  await db.query(`insert into "CommunicationTemplateFolder" (id, "tenantId", name) values ('folder-s1-0001', 'p3b_s1', 'One'), ('folder-s2-0001', 'p3b_s2', 'Two')`);
  await rejectsWith(db.query(`insert into "CommunicationTemplateFolder" (id, "tenantId", name) values ('folder-s1-0002', 'p3b_s1', ' one ')`), /tenant_name_key/, "folder names unique per workspace (case/space-insensitive)");
  await rejectsWith(insertTemplate(db, { id: "f1", tenant: "p3b_s1", name: "f1", folderId: "folder-s2-0001" }), /folder_fkey/, "another workspace's folder refused");
  await insertTemplate(db, { id: "f2", tenant: "p3b_s1", name: "f2", folderId: "folder-s1-0001", status: "APPROVED" });
  await db.query(`delete from "CommunicationTemplateFolder" where id = 'folder-s1-0001'`);
  assert.equal((await db.query(`select "folderId", "tenantId" from "CommunicationTemplate" where id = 'f2'`)).rows[0].folderId, null, "folder removal empties folderId only");

  // Functions and triggers hardened.
  const functions = (await db.query(`select proname, prosecdef, array_to_string(proconfig, ',') as config, has_function_privilege('public', oid, 'EXECUTE') as public_exec from pg_proc where proname in ('comm_template_version_guard', 'comm_platform_template_guard') order by 1`)).rows;
  assert.equal(functions.length, 2);
  for (const fn of functions) {
    assert.equal(fn.prosecdef, false, `${fn.proname} SECURITY INVOKER`);
    assert.match(fn.config ?? "", /search_path=/);
    assert.equal(fn.public_exec, false, `${fn.proname}: EXECUTE revoked from PUBLIC`);
  }
  const triggers = (await db.query(`select tgname, tgenabled from pg_trigger where tgname in ('comm_template_version_guard', 'comm_platform_template_guard') order by 1`)).rows;
  assert.deepEqual(triggers.map((t) => t.tgenabled), ["A", "A"], "triggers ENABLE ALWAYS");
}

async function immutabilityChecks(db: Client) {
  const hashOf = async (id: string) => (await db.query(`select "contentHash" from "CommunicationTemplate" where id = $1`, [id])).rows[0].contentHash as string;
  // Draft, unused: editable; the hash follows the content; the app can't set the hash.
  await insertTemplate(db, { id: "imm-draft", tenant: "p3b_s1", name: "imm" });
  const h1 = await hashOf("imm-draft");
  await db.query(`update "CommunicationTemplate" set subject = 'S2' where id = 'imm-draft'`);
  const h2 = await hashOf("imm-draft");
  assert.notEqual(h1, h2, "hash follows content");
  await db.query(`update "CommunicationTemplate" set "contentHash" = $1 where id = 'imm-draft'`, ["0".repeat(64)]);
  assert.equal(await hashOf("imm-draft"), h2, "the app can't set contentHash");
  await rejectsWith(db.query(`update "CommunicationTemplate" set name = 'renamed' where id = 'imm-draft'`), /COMM_TEMPLATE_IDENTITY_IMMUTABLE/, "identity immutable even on a draft");
  await rejectsWith(db.query(`update "CommunicationTemplate" set version = 9 where id = 'imm-draft'`), /COMM_TEMPLATE_IDENTITY_IMMUTABLE/, "version number immutable");

  // Submitted: frozen content, organisation columns still writable.
  await db.query(`update "CommunicationTemplate" set "approvalStatus" = 'PENDING_APPROVAL' where id = 'imm-draft'`);
  await rejectsWith(db.query(`update "CommunicationTemplate" set subject = 'S3' where id = 'imm-draft'`), /COMM_TEMPLATE_VERSION_IMMUTABLE/, "PENDING_APPROVAL frozen");
  await rejectsWith(db.query(`update "CommunicationTemplate" set "variableSchema" = '[{"key":"x"}]' where id = 'imm-draft'`), /COMM_TEMPLATE_VERSION_IMMUTABLE/, "variables frozen");
  await db.query(`update "CommunicationTemplate" set "isActive" = false, description = 'note' where id = 'imm-draft'`);

  // Approved: final.
  await db.query(`update "CommunicationTemplate" set "approvalStatus" = 'APPROVED', "approvedAt" = now() where id = 'imm-draft'`);
  await rejectsWith(db.query(`update "CommunicationTemplate" set "approvalStatus" = 'DRAFT' where id = 'imm-draft'`), /COMM_TEMPLATE_APPROVAL_FINAL/, "APPROVED is final");
  await rejectsWith(db.query(`update "CommunicationTemplate" set "approvedAt" = now() + interval '1 day' where id = 'imm-draft'`), /COMM_TEMPLATE_APPROVAL_FINAL/, "approval time fixed");
  await rejectsWith(db.query(`update "CommunicationTemplate" set "htmlBody" = '<p>late</p>', "editorType" = 'custom_html' where id = 'imm-draft'`), /COMM_TEMPLATE_VERSION_IMMUTABLE|html_parts/, "approved content frozen");

  // Rejected: frozen.
  await insertTemplate(db, { id: "imm-rej", tenant: "p3b_s1", name: "imm-rej", status: "REJECTED" });
  await rejectsWith(db.query(`update "CommunicationTemplate" set body = 'x' where id = 'imm-rej'`), /COMM_TEMPLATE_VERSION_IMMUTABLE/, "REJECTED frozen");

  // Used: frozen even as a draft; usedAt set once; can't be deleted.
  await insertTemplate(db, { id: "imm-used", tenant: "p3b_s1", name: "imm-used" });
  await db.query(`update "CommunicationTemplate" set "usedAt" = now() where id = 'imm-used'`);
  await rejectsWith(db.query(`update "CommunicationTemplate" set subject = 'x' where id = 'imm-used'`), /COMM_TEMPLATE_VERSION_IMMUTABLE/, "used draft frozen");
  await rejectsWith(db.query(`update "CommunicationTemplate" set "usedAt" = null where id = 'imm-used'`), /COMM_TEMPLATE_USED_AT_IMMUTABLE/, "usedAt never cleared");
  await rejectsWith(db.query(`delete from "CommunicationTemplate" where id = 'imm-used'`), /COMM_TEMPLATE_VERSION_IN_USE/, "used version can't be deleted");
  await db.query(`delete from "CommunicationTemplate" where id = 'imm-rej'`);

  // Platform catalogue.
  await rejectsWith(db.query(`update "PlatformCommunicationTemplate" set subject = 'x' where id = 'starter_newsletter_v1'`), /COMM_PLATFORM_TEMPLATE_IMMUTABLE/, "published system template frozen");
  await rejectsWith(db.query(`update "PlatformCommunicationTemplate" set status = 'DRAFT' where id = 'starter_newsletter_v1'`), /COMM_PLATFORM_TEMPLATE_STATE_REFUSED/, "status forward only");
  await rejectsWith(db.query(`delete from "PlatformCommunicationTemplate" where id = 'starter_newsletter_v1'`), /COMM_PLATFORM_TEMPLATE_DELETE_REFUSED/, "published can't be deleted");
  await db.query(
    `insert into "PlatformCommunicationTemplate" (id, "templateKey", version, name, purpose, "editorType", subject, "textBody") values ('p3b-draft-0001', 'p3b.draft', 1, 'D', 'TRANSACTIONAL', 'plain', 'S', 'T')`,
  );
  await db.query(`update "PlatformCommunicationTemplate" set subject = 'S2' where id = 'p3b-draft-0001'`);
  await db.query(`delete from "PlatformCommunicationTemplate" where id = 'p3b-draft-0001'`);
  console.log("immutability trigger checks passed");
}

async function rlsChecks(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  // As scripts/db-setup-tenant-role-local.js does for the restricted runtime login.
  await admin.query(`grant connect on database "${DB}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
  await admin.query(`insert into "CommunicationTemplateFolder" (id, "tenantId", name) values ('folder-s1-rls1', 'p3b_s1', 'R1')`);
  await admin.query(
    `insert into "PlatformCommunicationTemplate" (id, "templateKey", version, name, purpose, "editorType", subject, "textBody") values ('p3b-draft-rls1', 'p3b.rls', 1, 'D', 'TRANSACTIONAL', 'plain', 'S', 'T')`,
  );
  const runtimeUrl = urlFor(names.runtime, pw.runtime, DB);
  assertGeneratedUrl(runtimeUrl, names.runtime);
  await withClient(runtimeUrl, async (rt) => {
    assert.deepEqual((await rt.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`)).rows[0], { rolsuper: false, rolbypassrls: false });
    const scoped = async <T>(tenant: string, work: () => Promise<T>) => {
      await rt.query("begin");
      await rt.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
      try {
        return await work();
      } finally {
        await rt.query("rollback");
      }
    };
    const folders = (tenant: string) => scoped(tenant, async () => (await rt.query(`select "tenantId" from "CommunicationTemplateFolder" where "tenantId" like 'p3b_%' order by 1`)).rows.map((r) => r.tenantId));
    assert.deepEqual(await folders("p3b_s1"), ["p3b_s1"], "own folders only");
    assert.deepEqual(await folders("p3b_s2"), ["p3b_s2"]);
    assert.deepEqual(await folders(""), [], "no workspace = nothing");
    await scoped("p3b_s1", async () => rejectsWith(rt.query(`insert into "CommunicationTemplateFolder" (id, "tenantId", name) values ('folder-x-0001', 'p3b_s2', 'X')`), /row-level security/, "foreign folder insert refused"));
    const templates = await scoped("p3b_s2", async () => (await rt.query(`select count(*)::int as n from "CommunicationTemplate" where "tenantId" = 'p3b_s1'`)).rows[0].n);
    assert.equal(templates, 0, "another workspace's templates invisible");
    await scoped("p3b_s2", async () => rejectsWith(insertTemplate(rt as unknown as Client, { id: "rls-x", tenant: "p3b_s1", name: "x" }), /row-level security/, "foreign template insert refused"));
    const platform = await scoped("p3b_s1", async () => (await rt.query(`select id from "PlatformCommunicationTemplate" order by id`)).rows.map((r) => r.id));
    assert.ok(!platform.includes("p3b-draft-rls1") && platform.includes("starter_newsletter_v1"), "runtime sees published system templates only");
    await scoped("p3b_s1", async () => rejectsWith(rt.query(`insert into "PlatformCommunicationTemplate" (id, "templateKey", version, name, purpose, "editorType", subject, "textBody") values ('p3b-x-00001', 'p3b.x', 1, 'X', 'TRANSACTIONAL', 'plain', 'S', 'T')`), /row-level security/, "runtime can't add system templates"));
    const updated = await scoped("p3b_s1", async () => (await rt.query(`update "PlatformCommunicationTemplate" set name = 'hijack' where id = 'starter_follow_up_v1'`)).rowCount);
    assert.equal(updated, 0, "runtime can't change system templates");
  });
  await withClient(urlFor(names.owner, pw.owner, DB), async (owner) => {
    assert.equal((await owner.query(`select count(*)::int as n from "CommunicationTemplateFolder"`)).rows[0].n, 0, "FORCE: the owner sees no folders without a workspace");
  });
  await admin.query(`delete from "PlatformCommunicationTemplate" where id = 'p3b-draft-rls1'`);
  console.log("row security checks passed");
}

async function serviceChecks(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  const svc = await import("../src/lib/server/communication-template-catalogue");
  const tA = `p3b_a_${mode}`;
  const tB = `p3b_b_${mode}`;
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'A', now()), ($2, 'B', now())`, [tA, tB]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Admin', '{"modules":{"admin":"full"}}', now())`, [`p3b_role_${mode}`]);
  for (const [user, tenant] of [[`p3b_ua_${mode}`, tA], [`p3b_uv_${mode}`, tA], [`p3b_ub_${mode}`, tB]]) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [user, tenant, `${user}@test.invalid`, `p3b_role_${mode}`]);
  }
  // A custom lead field (stable id = FieldDefinition.id) the viewer may not read.
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [`p3b_obj_${mode}`, tA]);
  await db.query(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "updatedAt") values ($1, $2, $3, 'salary', 'Salary', 'NUMBER', true, now())`, [`p3b_fd_${mode}`, tA, `p3b_obj_${mode}`]);
  const adminA = { id: `p3b_ua_${mode}`, tenantId: tA, isTenantAdmin: true, role: { permissions: {} } };
  const viewerA = { id: `p3b_uv_${mode}`, tenantId: tA, isTenantAdmin: true, role: { permissions: { fieldPermissions: { leads: { salary: "hidden" } } } } };
  const adminB = { id: `p3b_ub_${mode}`, tenantId: tB, isTenantAdmin: true, role: { permissions: {} } };
  const code = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e instanceof svc.TemplateCatalogueError ? e.code : `other:${e instanceof Error ? e.message : String(e)}`));

  if (mode === "true") {
    // Proof that tenant work really runs on the restricted runtime login in this mode.
    await db.query(`revoke insert on public."CommunicationTemplateFolder" from "${names.runtime}"`);
    assert.match(await code(svc.createTemplateFolder(adminA, { name: "Probe" })), /permission denied/, "ENFORCE=true writes through the runtime login");
    await db.query(`grant insert on public."CommunicationTemplateFolder" to "${names.runtime}"`);
  }

  const folder = await svc.createTemplateFolder(adminA, { name: "Admissions" });
  const created = await svc.createTemplate(adminA, {
    channel: "EMAIL", name: "Offer", locale: "en", editorType: "blocks", purpose: "MARKETING", subject: "Hi {{first_name}}", folderId: folder!.id,
    designJson: { ...DESIGN, blocks: [{ type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Pay " }, { type: "variable", attrs: { key: "pay" } }] }] } }, { type: "footer", id: "f" }] },
    variables: [{ key: "first_name", source: "lead", fieldId: "lead_name", required: false, default: "there" }, { key: "pay", source: "lead", fieldId: `p3b_fd_${mode}`, required: true, default: null }],
  });
  const id = created!.template.id;
  const row = (await db.query(`select "tenantId", "folderId", "editorType", "designSchemaVersion", "contentHash", "variableSchema", "declaredTokens", body from "CommunicationTemplate" where id = $1`, [id])).rows[0];
  assert.equal(row.tenantId, tA);
  assert.equal(row.folderId, folder!.id);
  assert.equal(row.designSchemaVersion, 1);
  assert.equal(row.contentHash, created!.template.contentHash, "the trigger's hash is returned");
  assert.deepEqual(row.declaredTokens, ["first_name", "pay"]);
  assert.match(row.body, /Pay \{\{pay\}\}/);

  // The viewer can't bind a variable to the hidden field, and its preview masks it.
  assert.equal(await code(svc.createTemplate(viewerA, { channel: "EMAIL", name: "Viewer", locale: "en", editorType: "plain", purpose: "TRANSACTIONAL", subject: "S", textBody: "{{pay}}", variables: [{ key: "pay", source: "lead", fieldId: `p3b_fd_${mode}`, required: false }] })), "TEMPLATE_CONTENT_INVALID");
  const masked = await svc.previewTemplateVersion(viewerA, id, { sampleValues: { pay: "123456" } });
  assert.match(masked.text, /Pay •••/);
  assert.ok(!masked.text.includes("123456"), "masked value never shown");
  const open = await svc.previewTemplateVersion(adminA, id, { sampleValues: { pay: "123456" } });
  assert.match(open.text, /Pay 123456/);
  assert.match(open.text, /unsubscribe\.example\.invalid/);

  // Draft edit, then frozen after approval; changes become a new version.
  const content = { editorType: "plain" as const, purpose: "MARKETING" as const, subject: "Hi {{first_name}}", textBody: "Hello {{first_name}}", variables: [{ key: "first_name", source: "lead" as const, fieldId: "lead_name", required: false, default: "there" }] };
  const edited = await svc.updateDraftVersion(adminA, id, { ...content, expectedContentHash: row.contentHash });
  assert.equal(edited!.template.editorType, "plain");
  assert.equal(await code(svc.updateDraftVersion(adminA, id, { ...content, expectedContentHash: row.contentHash })), "TEMPLATE_VERSION_CHANGED");
  await db.query(`update "CommunicationTemplate" set "approvalStatus" = 'APPROVED', "approvedAt" = now() where id = $1`, [id]);
  assert.equal(await code(svc.updateDraftVersion(adminA, id, { ...content, expectedContentHash: edited!.template.contentHash! })), "TEMPLATE_VERSION_IMMUTABLE");
  const v2 = await svc.createTemplateVersion(adminA, id, { ...content, subject: "v2 {{first_name}}" });
  assert.deepEqual([v2!.template.version, v2!.template.approvalStatus, v2!.template.folderId], [2, "DRAFT", folder!.id]);
  assert.equal((await svc.listTemplateFamilyVersions(adminA, id)).length, 2);

  // Clone a starter template; system catalogue read-only.
  const starters = await svc.listSystemTemplates(adminA);
  assert.deepEqual(starters.map((s) => s.id).sort(), ["starter_event_invitation_v1", "starter_follow_up_v1", "starter_newsletter_v1"]);
  const clone = await svc.cloneSystemTemplate(adminA, "starter_newsletter_v1", { name: "Our newsletter" });
  assert.equal(clone!.template.sourcePlatformTemplateId, "starter_newsletter_v1");

  // Another workspace sees nothing of A's.
  assert.equal(await code(svc.getTemplateVersion(adminB, id)), "TEMPLATE_NOT_FOUND");
  assert.equal(await code(svc.createTemplateVersion(adminB, id, content)), "TEMPLATE_NOT_FOUND");
  assert.equal(await code(svc.deleteTemplateFolder(adminB, folder!.id)), "FOLDER_NOT_FOUND");
  assert.equal((await svc.listTemplateCatalogue(adminB)).length, 0);
  assert.equal((await svc.listTemplateCatalogue(adminA, { folderId: folder!.id })).length, 1);

  // The test send sends nothing.
  assert.equal(await code(svc.testSendTemplateVersion(adminA, id)), "TEMPLATE_TEST_SEND_UNAVAILABLE");

  // Folder removal keeps the (approved) template.
  await svc.deleteTemplateFolder(adminA, folder!.id);
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationTemplate" where "tenantId" = $1 and "folderId" is null and name = 'Offer'`, [tA])).rows[0].n, 2);

  const audits = (await db.query(`select action from "AuditLog" where "tenantId" = $1 and "entityType" like 'COMMUNICATION_TEMPLATE%' order by "createdAt"`, [tA])).rows.map((r) => r.action);
  assert.deepEqual(audits, [
    "COMMUNICATION_TEMPLATE_FOLDER_CREATED",
    "COMMUNICATION_TEMPLATE_CREATED",
    "COMMUNICATION_TEMPLATE_DRAFT_UPDATED",
    "COMMUNICATION_TEMPLATE_VERSION_CREATED",
    "COMMUNICATION_TEMPLATE_CLONED",
    "COMMUNICATION_TEMPLATE_FOLDER_DELETED",
  ]);
  console.log(`service checks passed (ENFORCE_TENANT_RLS=${mode})`);
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    const version = (await admin.query("show server_version_num")).rows[0].server_version_num;
    if (!String(version).startsWith("16")) throw new Error(`PostgreSQL 16 required (server ${version}).`);
    if ((await admin.query(`select rolname from pg_roles where rolname = any($1)`, [Object.values(names)])).rows.length) throw new Error("This cluster already has crm_* roles: use a fresh disposable cluster.");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map((row) => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${OTHER_DB}"`);
    createdDatabases.push(OTHER_DB);
    await admin.query(`create database "${DB}" owner "${names.app}"`);
    createdDatabases.push(DB);

    const pre = buildTree("0187", "pre");
    const boot = migrate(pre, urlFor(names.app, pw.old, DB), urlFor(names.app, pw.old, DB), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    await withClient(urlFor(null, null, DB), async (db) => {
      await db.query(`insert into "Tenant" (id, name, "updatedAt") values ('p3b_legacy', 'Legacy', now())`);
      await db.query(`insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "updatedAt") values ($1, 'p3b_legacy', 'EMAIL', 'Legacy', 'S', 'Hello {{name}}', 'APPROVED', now())`, [LEGACY_ID]);
    });
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: OTHER_DB, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    assert.deepEqual((await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0], { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    const up = buildTree("0188", "up");
    const ownerUrl = urlFor(names.owner, pw.owner, DB);
    assertGeneratedUrl(ownerUrl, names.owner);
    const upgrade = migrate(up, urlFor(names.app, pw.app, DB), ownerUrl, true);
    assert.equal(upgrade.status, 0, `0187 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0187 keeps the database HARDENED");
    const again = migrate(up, urlFor(names.app, pw.app, DB), ownerUrl, true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    console.log("0187 applied by the non-superuser owner; still HARDENED; rerun skipped");

    await withClient(urlFor(null, null, DB), async (db) => {
      await schemaChecks(db);
      await immutabilityChecks(db);
      await rlsChecks(db);
    });
    console.log("schema checks passed");

    // The service is today's code, so it runs on today's database.
    const today = migrate(buildTree("9999", "today"), urlFor(names.app, pw.app, DB), ownerUrl, true);
    assert.equal(today.status, 0, `the later migrations failed: ${today.stderr.slice(-3000)}`);
    await withClient(urlFor(null, null, DB), (db) => db.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`));

    const appUrl = urlFor(names.app, pw.app, DB);
    const runtimeUrl = urlFor(names.runtime, pw.runtime, DB);
    assertGeneratedUrl(appUrl, names.app);
    assertGeneratedUrl(runtimeUrl, names.runtime);
    process.env.DATABASE_URL = appUrl;
    process.env.TENANT_DATABASE_URL = runtimeUrl;
    delete process.env.REDIS_URL;
    const { getPool, getRuntimePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    getRuntimePool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, DB), async (db) => {
        await serviceChecks(db, "false");
        await serviceChecks(db, "true");
      });
    } finally {
      const { closePool } = await import("../src/lib/db/pool");
      await closePool().catch(() => undefined);
    }
    console.log("PASS: 0187 as the non-superuser owner after hardening (HARDENED kept, rerun skipped); grants, row security, seeded starter templates, legacy row hashed; immutability trigger (draft editable; submitted/approved/rejected/used frozen; APPROVED final; usedAt once; used undeletable; identity fixed; hash server-computed; platform catalogue frozen once published); restricted-login isolation; service in both ENFORCE_TENANT_RLS modes. No secret printed.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like 'p3b_%')::int as dbs, (select count(*) from pg_roles where rolname like 'p3b_%' or rolname like 'crm_%')::int as roles`).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
