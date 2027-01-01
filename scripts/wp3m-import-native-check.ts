// P3 WP-3M (reduced, Q16; docs/communications-p3/reports/WP-3M-REPORT.md): CSV import and lead API intake
// of the four do-not-contact flags, on a DISPOSABLE PostgreSQL 16 cluster. Never the dev database, never
// production, no AWS, no Redis (post-commit queue work fails closed and is ignored), nothing is sent.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres@127.0.0.1:55791/postgres PSQL_PATH=.../psql \
//   npx tsx scripts/wp3m-import-native-check.ts
//
// 1. The chain below 0203 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH + db-migrate-local.js,
//    URLs explicit and asserted), the database is hardened, and 0203 is applied by db-migrate-local.js
//    --upgrade as the NON-superuser migration owner: still HARDENED (check 20 ok); skipped on a rerun; the
//    file run again changes nothing; the report column's shape check refuses a malformed value.
// 2. In BOTH ENFORCE_TENANT_RLS modes (false: the hardened app login; true: the restricted runtime login,
//    asserted with current_user), with fresh workspaces each time, the real import worker (processImportJob):
//    - flags mapped from CSV columns (yes/no, true/false, 1/0); blank = false on create; an unaccepted value
//      fails only its row; history rows BULK / import:<job>;
//    - an importer whose permission template makes Do not Email read-only (and Do not SMS hidden): those
//      cells are skipped with a reason, the other flags apply;
//    - an imported lead whose address is on the suppression list gets Do not Email (SUPPRESSED_ADDRESS);
//    - Update duplicates: true wins, false never clears (merge keeps the stricter value); Skip duplicates
//      changes nothing and says so;
//    - opportunity import: the flags go to the linked lead (history through the opportunity);
//    - the downloadable report: one line per row, formula-safe, invisible to another workspace;
//    - the API path (createLeadForTenant with the API intake) on a suppressed address: auto-flag + flags.
// Everything generated is dropped at the end and the leftover count is printed.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0203_import_job_row_report.sql";
const SKIP = new Set((process.env.P3M_SKIP_MIGRATIONS ?? "").split(",").map(s => s.trim()).filter(Boolean));
const hex = randomBytes(4).toString("hex");
const P = `p3m_${hex}`;
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55790 && port <= 55799)) throw new Error("Only the disposable WP-3M cluster ports 55790-55799.");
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
const names = { db: `${P}_db`, other: `${P}_other`, app: `${P}_app`, owner: `${P}_owner`, boot: `${P}_boot`, admin: `${P}_admin`, runtime: `${P}_rt` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
const trees: string[] = [];

function buildTree(upgrade: boolean, whole = false) {
  const base = process.env.P3M_TREE_ROOT ? resolve(process.env.P3M_TREE_ROOT) : tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, `p3m-tree-${upgrade ? "up" : "pre"}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql") || SKIP.has(file)) continue;
    if (whole || (upgrade ? file <= MIGRATION : file < MIGRATION)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function assertTarget(url: string) {
  const parsed = new URL(url);
  const admin = adminBaseUrl();
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "target must be loopback");
  assert.equal(parsed.port, admin.port, "target must be the disposable cluster's port");
  assert.equal(parsed.pathname, `/${names.db}`, "target must be the generated database");
}
function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  const databaseUrl = urlFor(names.app, appPassword, names.db);
  assertTarget(databaseUrl);
  assertTarget(direct);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
}
function psqlFile(file: string, vars: Record<string, string>, preamble = "") {
  const args = [urlFor(null, null, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
  const result = spawnSync(PSQL, args, { input: preamble + readFileSync(join(ROOT, "deploy/vps/sql", file), "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function hardened() {
  const result = psqlFile("check-db-roles.sql", { app_role: names.app, owner_role: names.owner, admin_role: names.admin, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")), check20: lines.find(line => line.includes("owner keeps SELECT and UPDATE")) ?? null };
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
const n = async (db: Client, sql: string, values: unknown[] = []) => Number((await db.query(sql, values)).rows[0].n);

async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
  // The append-only history: SELECT and INSERT only, as the restricted-login release grants it (B2-6).
  await admin.query(`revoke update, delete, truncate on public."LeadContactFlagChange" from "${names.runtime}"`);
}

// ---------------------------------------------------------------------------------------------
// The CRM in one ENFORCE_TENANT_RLS mode
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  const tag = (label: string) => `[RLS=${mode}] ${label}`;
  const sfx = `${mode === "true" ? "t" : "f"}${hex}`;
  const crm = await import("../src/lib/server/crm");
  const intakeLib = await import("../src/lib/server/contact-flag-intake");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");

  // ---- Two workspaces ----
  const A = `p3ma_${sfx}`;
  const B = `p3mb_${sfx}`;
  const seedTenant = async (tenantId: string) => {
    await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [tenantId, `Workspace ${tenantId}`]);
    await db.query(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'OPPORTUNITIES', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId]);
    await db.query(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { opportunityEnabled: true }]);
    await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"modules":{"admin":"full"},"recordAccess":"ALL"}', now())`, [`role_${tenantId}`, tenantId]);
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Importer', 'not-a-login', $4, now())`, [`imp_${tenantId}`, tenantId, `imp@${tenantId}.invalid`, `role_${tenantId}`]);
    await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now()), ($3, $2, 'opportunity', 'Opportunity', now())`, [`objl_${tenantId}`, tenantId, `objo_${tenantId}`]);
    await db.query(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "isActive", "updatedAt") values ($1, $2, $3, 'Admission', true, now())`, [`type_${tenantId}`, tenantId, `objo_${tenantId}`]);
    await db.query(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 0, now())`, [`stage_${tenantId}`, tenantId, `type_${tenantId}`]);
  };
  await seedTenant(A);
  await seedTenant(B);
  // A second importer whose permission template makes Do not Email read-only and Do not SMS hidden.
  const templateId = randomUUID();
  await db.query(`insert into "PermissionTemplate" (id, "tenantId", name, permissions) values ($1, $2, 'Flags limited', $3)`, [templateId, A, { fieldPermissions: { lead: { doNotEmail: "readonly", doNotSms: "hidden" } } }]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "permissionTemplateId", "updatedAt") values ($1, $2, $3, 'Limited importer', 'not-a-login', $4, $5, now())`, [`lim_${A}`, A, `lim@${A}.invalid`, `role_${A}`, templateId]);
  const lead = (tenantId: string, id: string, email: string | null, flags: Record<string, boolean> = {}) =>
    db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp", "updatedAt") values ($1, $2, $3, $1, $4, $5, $6, $7, $8, now())`,
      [id, tenantId, `objl_${tenantId}`, email, flags.doNotEmail === true, flags.doNotCall === true, flags.doNotSms === true, flags.doNotWhatsapp === true]);
  await lead(A, `dup_${sfx}`, `dup.${sfx}@pupil.example`, { doNotEmail: true });
  await lead(A, `linked_${sfx}`, `linked.${sfx}@pupil.example`);
  await lead(B, `bdup_${sfx}`, `dup.${sfx}@pupil.example`);
  // A's suppression list holds bounced.<sfx>@pupil.example (hard bounce).
  const bounced = `bounced.${sfx}@pupil.example`;
  await db.query(`insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", reason, source) values ($1, $2, 'EMAIL', $3, 'HARD_BOUNCE', 'PROVIDER_EVENT')`,
    [randomUUID(), A, createHash("sha256").update(bounced).digest("hex")]);

  const who = await withTransaction({ id: `imp_${A}`, tenantId: A }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "true" ? names.runtime : names.app, tag("tenant transactions use the expected login"));

  const queueJob = async (tenantId: string, userId: string, module: string, duplicateMode: string, fields: Array<{ source: string; target: string }>, rows: Record<string, string>[]) => {
    const id = randomUUID();
    await db.query(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", status, mapping, rows, stats, errors, "cancelRequested", "createdAt", "updatedAt")
                    values ($1, $2, $3, $4, 'flags.csv', 'QUEUED', $5, $6, $7, '[]', false, now(), now())`,
      [id, tenantId, userId, module, { fields, duplicateMode, defaultPhoneCountry: "IN" }, JSON.stringify(rows), { total: rows.length, processed: 0, created: 0, updated: 0, skipped: 0, failed: 0 }]);
    const done = await crm.processImportJob(id);
    assert.ok(done, tag(`import ${module} ${duplicateMode} finished`));
    return { id, job: done as { status: string; stats: Record<string, number>; errors: Array<{ row: number; message: string }> } };
  };
  const flagsOf = async (where: string, values: unknown[]) => (await db.query(`select name, "doNotEmail" as e, "doNotCall" as c, "doNotSms" as s, "doNotWhatsapp" as w from "Lead" where ${where} order by name`, values)).rows
    .map(r => `${r.name}:${r.e ? "E" : "-"}${r.c ? "C" : "-"}${r.s ? "S" : "-"}${r.w ? "W" : "-"}`);
  const historyOf = async (leadNames: string[]) => (await db.query(
    `select l.name, h.flag, h."newValue", h.source, h."actorKind", h."actorUserId", h."viaEntityType", h."sourceRef", h."batchId" from "LeadContactFlagChange" h join "Lead" l on l.id = h."leadId" and l."tenantId" = h."tenantId"
      where h."tenantId" = $1 and l.name = any($2) order by l.name, h.flag`, [A, leadNames])).rows;
  const FIELDS = [{ source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "Do not email", target: "doNotEmail" }, { source: "Do not call", target: "doNotCall" }, { source: "Do not SMS", target: "doNotSms" }, { source: "Do not WhatsApp", target: "doNotWhatsapp" }];

  // ---- 1. Create: parsing, blank = false, an unaccepted value fails only its row ----
  const n1 = (s: string) => `${s}_${sfx}`;
  const job1 = await queueJob(A, `imp_${A}`, "LEAD", "SKIP", FIELDS, [
    { Name: n1("asha"), Email: `asha.${sfx}@pupil.example`, "Do not email": "Yes", "Do not call": "", "Do not SMS": "no", "Do not WhatsApp": "1" },
    { Name: n1("bad"), Email: `bad.${sfx}@pupil.example`, "Do not email": "maybe", "Do not call": "", "Do not SMS": "", "Do not WhatsApp": "" },
    { Name: n1("ravi"), Email: `ravi.${sfx}@pupil.example`, "Do not email": "", "Do not call": "TRUE", "Do not SMS": "0", "Do not WhatsApp": "false" },
    { Name: n1("bounced"), Email: bounced, "Do not email": "false", "Do not call": "", "Do not SMS": "", "Do not WhatsApp": "" },
  ]);
  assert.equal(job1.job.status, "COMPLETED_WITH_ERRORS", tag("one row failed"));
  assert.deepEqual([job1.job.stats.created, job1.job.stats.failed], [3, 1]);
  assert.deepEqual(await flagsOf(`"tenantId" = $1 and name = any($2)`, [A, [n1("asha"), n1("bad"), n1("ravi"), n1("bounced")]]), [`${n1("asha")}:E--W`, `${n1("bounced")}:E---`, `${n1("ravi")}:-C--`],
    tag("yes/1/TRUE turn on; blank/no/0/false stay off; the 'maybe' row created nothing; the suppressed address got Do not Email"));
  assert.match(job1.job.errors[0].message, /Do not Email: "maybe" is not accepted\. Use true\/false, yes\/no or 1\/0\./);
  const h1 = await historyOf([n1("asha"), n1("ravi"), n1("bounced")]);
  assert.deepEqual(h1.map(r => `${r.name}|${r.flag}|${r.source}|${r.actorKind}|${r.actorUserId}|${r.sourceRef}|${r.batchId}`), [
    `${n1("asha")}|doNotEmail|BULK|USER|imp_${A}|import:${job1.id}|${job1.id}`,
    `${n1("asha")}|doNotWhatsapp|BULK|USER|imp_${A}|import:${job1.id}|${job1.id}`,
    `${n1("bounced")}|doNotEmail|SUPPRESSED_ADDRESS|SYSTEM|null|${h1.find(r => r.name === n1("bounced"))?.sourceRef}|null`,
    `${n1("ravi")}|doNotCall|BULK|USER|imp_${A}|import:${job1.id}|${job1.id}`,
  ].map(s => s.replace("|null|", "|null|")), tag("one history row per flag turned on (BULK, the importer, import:<job>); the suppressed-address rule is SYSTEM"));
  assert.match(String(h1.find(r => r.name === n1("bounced"))?.sourceRef), /^suppression:/);
  ok(tag("lead import: yes/no, true/false, 1/0 parsed; blank = false on create; an unaccepted value fails only its row; history per flag"));
  ok(tag("auto-flag on import: a lead imported with a suppressed address got Do not Email (SUPPRESSED_ADDRESS), its 'false' cell kept on"));

  // ---- 2. Permission skips ----
  const job2 = await queueJob(A, `lim_${A}`, "LEAD", "SKIP", FIELDS, [
    { Name: n1("limited"), Email: `limited.${sfx}@pupil.example`, "Do not email": "yes", "Do not call": "yes", "Do not SMS": "garbage", "Do not WhatsApp": "" },
  ]);
  assert.equal(job2.job.status, "COMPLETED", tag("the row imported (skipped cells don't fail it, even an unaccepted value in a hidden field)"));
  assert.deepEqual(await flagsOf(`"tenantId" = $1 and name = $2`, [A, n1("limited")]), [`${n1("limited")}:-C--`], tag("read-only Do not Email and hidden Do not SMS skipped; Do not Call applied"));
  const report2 = await runWithTenantContext({ tenantId: A, userId: `lim_${A}`, roleId: null, requestId: null }, () => crm.getImportJobReportForTenant({ id: `lim_${A}`, tenantId: A } as never, job2.id));
  assert.ok(report2);
  assert.match(report2!.csv, /Do not Email: skipped: you don't have permission to edit this field; Do not Call: turned on; Do not SMS: skipped: you don't have permission to edit this field/);
  ok(tag("permission skips: a flag the importer can't edit is skipped with a reason; the rest of the row imports"));

  // ---- 3. Duplicates: Update keeps the stricter value; Skip changes nothing ----
  const dupEmail = `dup.${sfx}@pupil.example`;
  const job3 = await queueJob(A, `imp_${A}`, "LEAD", "UPDATE", FIELDS, [{ Name: `dup_${sfx}`, Email: dupEmail, "Do not email": "no", "Do not call": "", "Do not SMS": "yes", "Do not WhatsApp": "" }]);
  assert.equal(job3.job.stats.updated, 1);
  assert.deepEqual(await flagsOf(`"tenantId" = $1 and email = $2`, [A, dupEmail]), [`dup_${sfx}:E-S-`], tag("merge keeps true: Do not Email stays on, Do not SMS turned on"));
  assert.deepEqual(await flagsOf(`"tenantId" = $1 and email = $2`, [B, dupEmail]), [`bdup_${sfx}:----`], tag("workspace B's lead with the same address untouched"));
  const audit = (await db.query(`select diff from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE' order by "createdAt" desc limit 1`, [A, `dup_${sfx}`])).rows[0];
  assert.deepEqual(audit?.diff?.doNotSms, { before: false, after: true }, tag("the update's audit diff shows the flag"));
  const job4 = await queueJob(A, `imp_${A}`, "LEAD", "SKIP", FIELDS, [{ Name: "ignored", Email: dupEmail, "Do not email": "", "Do not call": "yes", "Do not SMS": "", "Do not WhatsApp": "" }]);
  assert.equal(job4.job.stats.skipped, 1);
  assert.deepEqual(await flagsOf(`"tenantId" = $1 and email = $2`, [A, dupEmail]), [`dup_${sfx}:E-S-`], tag("Skip duplicates: nothing applied"));
  ok(tag("duplicates follow the existing rules: Update merges keeping the stricter (true) value, audited; Skip applies nothing; other workspace untouched"));

  // ---- 4. Opportunity import: flags go to the linked lead ----
  const job5 = await queueJob(A, `imp_${A}`, "OPPORTUNITY", "SKIP",
    [{ source: "Title", target: "title" }, { source: "Lead", target: "leadId" }, { source: "Type", target: "opportunityTypeId" }, { source: "No calls", target: "doNotCall" }],
    [{ Title: `MBA ${sfx}`, Lead: `linked_${sfx}`, Type: `type_${A}`, "No calls": "yes" }]);
  assert.equal(job5.job.status, "COMPLETED", tag(`opportunity import: ${JSON.stringify(job5.job.errors)}`));
  assert.deepEqual(await flagsOf(`"tenantId" = $1 and id = $2`, [A, `linked_${sfx}`]), [`linked_${sfx}:-C--`]);
  const viaOpp = (await db.query(`select "viaEntityType", "viaEntityId", "sourceRef" from "LeadContactFlagChange" where "tenantId" = $1 and "leadId" = $2`, [A, `linked_${sfx}`])).rows;
  assert.equal(viaOpp.length, 1);
  assert.equal(viaOpp[0].viaEntityType, "OPPORTUNITY");
  assert.equal(viaOpp[0].sourceRef, `import:${job5.id}`);
  ok(tag("opportunity import: the row's flags were applied to the linked lead (history through the opportunity)"));

  // ---- 5. The report: every row, formula-safe, per workspace ----
  const asA = () => runWithTenantContext({ tenantId: A, userId: `imp_${A}`, roleId: null, requestId: null }, () => crm.getImportJobReportForTenant({ id: `imp_${A}`, tenantId: A } as never, job1.id));
  const report1 = await asA();
  const lines = report1!.csv.trimEnd().split("\r\n");
  assert.equal(lines.length, 5, tag("header + one line per row"));
  assert.equal(lines[0], '"Row","Outcome","Record ID","Reason","Notes"');
  assert.match(lines[1], /^"1","Created","[^"]+","","Do not Email: turned on; Do not WhatsApp: turned on"$/);
  assert.match(lines[2], /^"2","Failed","","Do not Email: ""maybe"" is not accepted/);
  assert.match(lines[4], /Do not Email: turned on automatically \(the address is on the suppression list\); Do not Email: kept on/);
  const stored = (await db.query(`select report from "ImportJob" where id = $1`, [job1.id])).rows[0].report;
  assert.equal(stored.entries.length, 4);
  // A row whose rejected value starts like a formula: stored raw, neutralised on export.
  const job6 = await queueJob(A, `imp_${A}`, "LEAD", "SKIP", FIELDS, [{ Name: "=HYPERLINK(1)", Email: "", "Do not email": "=1+1", "Do not call": "", "Do not SMS": "", "Do not WhatsApp": "" }]);
  const r6 = await runWithTenantContext({ tenantId: A, userId: `imp_${A}`, roleId: null, requestId: null }, () => crm.getImportJobReportForTenant({ id: `imp_${A}`, tenantId: A } as never, job6.id));
  for (const cell of r6!.csv.match(/"(?:[^"]|"")*"/g) ?? []) assert.doesNotMatch(cell, /^"[=+\-@\t\r]/, "no cell starts a formula");
  assert.match(String((await db.query(`select report from "ImportJob" where id = $1`, [job6.id])).rows[0].report.entries[0][3]), /"=1\+1"/, "stored raw");
  const fromB = await runWithTenantContext({ tenantId: B, userId: `imp_${B}`, roleId: null, requestId: null }, () => crm.getImportJobReportForTenant({ id: `imp_${B}`, tenantId: B } as never, job1.id));
  assert.equal(fromB, null, tag("another workspace can't read the report"));
  const listed = await runWithTenantContext({ tenantId: A, userId: `imp_${A}`, roleId: null, requestId: null }, () => crm.listImportJobsForTenant({ id: `imp_${A}`, tenantId: A } as never));
  assert.ok((listed as Array<Record<string, unknown>>).every(job => !("report" in job)), tag("the jobs list doesn't carry the report"));
  ok(tag("report: one CSV line per row with outcome, record, reason and notes; formula-safe cells, raw storage; not visible to another workspace"));

  // ---- 6. The API path on a suppressed address: auto-flag + requested flags in one transaction ----
  const apiUser = { id: `imp_${A}`, tenantId: A, apiKeyId: "key-native", changeSource: { kind: "API_KEY" as const, id: "key-native", label: "native" } };
  const prepared = intakeLib.prepareApiFlagIntake({ doNotSms: true, doNotEmail: false }, (await import("../src/lib/contact-flag-intake")).apiKeyFlagAccess({ leads: "full" }),
    { source: "USER", actor: { kind: "USER", userId: apiUser.id }, sourceRef: "api-key:key-native" });
  assert.ok(prepared.ok && prepared.intake);
  const created = await runWithTenantContext({ tenantId: A, userId: apiUser.id, roleId: null, requestId: null }, () =>
    crm.createLeadForTenant(apiUser as never, { name: n1("api"), email: ` Bounced.${sfx}@Pupil.Example ` }, null, { contactFlags: prepared.ok ? prepared.intake! : undefined }));
  assert.equal(created.doNotEmail, true);
  assert.equal(created.doNotSms, true);
  assert.deepEqual(prepared.ok && prepared.results(), { doNotSms: "SET", doNotEmail: "KEPT_ON" });
  assert.deepEqual((await db.query(`select source, flag from "LeadContactFlagChange" where "tenantId" = $1 and "leadId" = $2 order by flag`, [A, created.id])).rows.map(r => `${r.source}:${r.flag}`),
    ["SUPPRESSED_ADDRESS:doNotEmail", "USER:doNotSms"]);
  ok(tag("API create on a suppressed address (mixed case, spaces): Do not Email set automatically, requested flag applied, false kept on"));
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    const who = (await admin.query("select rolsuper, current_setting('server_version_num')::int as v from pg_roles where rolname = current_user")).rows[0];
    if (!who?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    assert.ok(who.v >= 160000 && who.v < 170000, "PostgreSQL 16");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    const pre = buildTree(false);
    const boot = migrate(pre, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    const before = hardened();
    assert.deepEqual([before.last, before.failures], ["HARDENED", []]);
    ok(`chain below 0203 bootstrapped (asserted URLs${SKIP.size ? `; skipped ${[...SKIP].join(", ")}` : ""}), hardened: HARDENED`);

    const up = buildTree(true);
    const upgrade = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0203 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, [], `check-db-roles after 0203: ${after.failures.join("; ")}`);
    assert.equal(after.last, "HARDENED", "0203 keeps the database HARDENED");
    assert.match(after.check20 ?? "", /^ok\s+owner keeps SELECT and UPDATE/, "check 20 passes");
    const again = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    const rerun = spawnSync(PSQL, [urlFor(names.owner, pw.owner, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", join(ROOT, "migrations", MIGRATION)], { encoding: "utf8" });
    assert.equal(rerun.status, 0, `second run of the file failed: ${rerun.stderr}`);
    await withClient(urlFor(null, null, names.db), async db => {
      const column = (await db.query(`select data_type, is_nullable, column_default from information_schema.columns where table_name = 'ImportJob' and column_name = 'report'`)).rows[0];
      assert.deepEqual(column, { data_type: "jsonb", is_nullable: "YES", column_default: null });
      assert.equal(await n(db, `select count(*)::int as n from pg_constraint where conname = 'ImportJob_report_shape'`), 1);
      await db.query(`insert into "Tenant" (id, name, "updatedAt") values ('p3m_shape', 'Shape', now())`);
      await assert.rejects(db.query(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, report, "updatedAt") values ('j', 'p3m_shape', 'u', 'LEAD', 'x', '{}', 'COMPLETED', '{"entries":"no"}', now())`), /ImportJob_report_shape/);
      await db.query(`delete from "Tenant" where id = 'p3m_shape'`);
    });
    ok("0203 applied by the non-superuser owner; still HARDENED (check 20 ok); skipped on a rerun; idempotent file; nullable jsonb + shape check");

    // The service checks run today's code, which needs the later files too.
    const rest = migrate(buildTree(true, true), pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(rest.status, 0, `the files after 0203 as the non-superuser owner failed: ${rest.stderr.slice(-3000)}`);
    const latest = hardened();
    assert.deepEqual([latest.last, latest.failures], ["HARDENED", []]);
    ok("every later file applied by the non-superuser owner; still HARDENED");

    await withClient(urlFor(null, null, names.db), createRuntimeLogin);
    Object.assign(process.env, {
      DATABASE_URL: urlFor(names.app, pw.app, names.db), DATABASE_POOL_MAX: "6", APP_URL: "https://crm.example.test", NEXT_PUBLIC_APP_URL: "https://crm.example.test",
      JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), ENFORCE_TENANT_RLS: "false",
    });
    process.env.DIRECT_DATABASE_URL = process.env.DATABASE_URL;
    assertTarget(process.env.DATABASE_URL!);
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.REDIS_URL;
    const { getPool, getRuntimePool, closePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "false"));
      process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
      assertTarget(process.env.TENANT_DATABASE_URL);
      process.env.ENFORCE_TENANT_RLS = "true";
      getRuntimePool().on("error", () => undefined);
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "true"));
    } finally {
      await closePool().catch(() => undefined);
    }
    console.log(`PASS: WP-3M import native check, ${step} checks, both ENFORCE_TENANT_RLS modes. Nothing sent; no AWS; no Redis; no secret printed.`);
  } finally {
    for (const database of [...createdDatabases].reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end().catch(() => undefined);
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
