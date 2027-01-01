// Communications P2 WP-I: migration 0182 and the credit ledger on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster, port 55560-55569; never
// production, never DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55561/postgres PSQL_PATH=.../psql npx tsx scripts/comm-credit-ledger-smoke.ts
//
// 1. Migrations below 0182 bootstrap (BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql, explicit
//    asserted URLs) as a superuser app login; deploy/vps/sql/harden-db-roles.sql makes the database
//    HARDENED; db-migrate-local.js --upgrade then applies 0182 as the NON-superuser owner. Still
//    HARDENED; a rerun skips it; the file run a second time directly stays a no-op (idempotent).
// 2. Append-only journal (privileges revoked, triggers for everyone), immutable used prices, the
//    bucket no-overspend CHECK.
// 3. The ledger through the owner pool: fail closed without a price, the Q10 order, postpaid cap,
//    20 parallel reserves (no overspend), idempotency (also 10 parallel same-intent reserves),
//    partial capture, hold and resolution, period reset at the tenant's local midnight, Super Admin
//    actions audited, statement, expiry, reconciliation flags an injected mismatch, platform metering.
// 4. Two-tenant isolation through a generated non-bypass runtime login in both ENFORCE_TENANT_RLS
//    modes (withTransaction under true, withRestrictedTenantTransaction under false).
// Everything generated is dropped at the end and the leftover count is printed. No secret printed.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { ciDisposablePortAllowed } from "./lib/ci-disposable-port";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0182_communication_credit_ledger.sql";
const hex = randomBytes(4).toString("hex");
const P = `wpi_${hex}`;
const step = (label: string) => console.log(`ok  ${label}`);

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  const port = Number(url.port);
  if (!(port >= 55560 && port <= 55569) && !ciDisposablePortAllowed(port)) throw new Error("Only the disposable WP-I cluster (ports 55560-55569) is allowed.");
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
const describeUrl = (value: string) => { const url = new URL(value); return `${url.username}@${url.hostname}:${url.port}${url.pathname}`; };

const names = { db: `${P}_db`, other: `${P}_other`, app: `${P}_app`, owner: `${P}_owner`, boot: `${P}_boot`, admin: `${P}_admin`, runtime: `${P}_rt` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
let tree: string | undefined;

function buildTree(include: (file: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "wpi-tree-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) if (file.endsWith(".sql") && include(file)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  const env = {
    ...process.env, DATABASE_URL: urlFor(names.app, appPassword, names.db), DIRECT_DATABASE_URL: direct,
    BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "",
  };
  // Explicit, asserted targets: both URLs name the generated database on the disposable cluster.
  for (const value of [env.DATABASE_URL, env.DIRECT_DATABASE_URL]) {
    const url = new URL(value);
    assert.equal(url.pathname, `/${names.db}`, "migration target is the generated database");
    assert.equal(url.port, adminBaseUrl().port, "migration target is the disposable cluster");
  }
  console.log(`migrate ${upgrade ? "--upgrade" : "(bootstrap)"}: DATABASE_URL=${describeUrl(env.DATABASE_URL)} DIRECT_DATABASE_URL=${describeUrl(env.DIRECT_DATABASE_URL)}`);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
function psql(args: string[], input: string) {
  const result = spawnSync(PSQL, [urlFor(null, null, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...args, "-f", "-"], { input, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function psqlFile(file: string, vars: Record<string, string>, preamble = "") {
  return psql(Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), preamble + readFileSync(join(ROOT, "deploy/vps/sql", file), "utf8"));
}
function hardened() {
  const result = psqlFile("check-db-roles.sql", { app_role: names.app, owner_role: names.owner, admin_role: names.admin, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")) };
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
  await assert.rejects(promise, (error: unknown) => {
    const text = error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error);
    if (!pattern.test(text)) console.error(`  ${label}: got ${text}`);
    return pattern.test(text);
  }, label);
}

// ------------------------------------------------------------------------------------------- schema

async function schemaChecks(db: Client) {
  const owner = (await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = 'CommunicationCreditEntry'`)).rows[0].o;
  assert.equal(owner, names.owner, "the owner's migration owns the new tables");
  const priv = (await db.query(`select has_table_privilege($1, 'public."CommunicationCreditEntry"', 'UPDATE') as u, has_table_privilege($1, 'public."CommunicationCreditEntry"', 'DELETE') as d,
      has_table_privilege($1, 'public."CommunicationCreditEntry"', 'TRUNCATE') as t, has_table_privilege($1, 'public."CommunicationCreditEntry"', 'INSERT') as i,
      has_table_privilege($1, 'public."CommunicationCreditBucket"', 'UPDATE') as bu`, [names.app])).rows[0];
  assert.deepEqual(priv, { u: false, d: false, t: false, i: true, bu: true }, "app login: journal insert-only, buckets writable");
  const rls = (await db.query(`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname like 'CommunicationCredit%' and relkind = 'r' order by 1`)).rows;
  for (const row of rls) assert.ok(row.relrowsecurity, `${row.relname} has row security`);
  assert.ok(rls.filter(row => ["CommunicationCreditAccount", "CommunicationCreditBucket", "CommunicationCreditEntry", "CommunicationCreditReservation", "CommunicationCreditAllocation"].includes(row.relname)).every(row => row.relforcerowsecurity), "tenant ledger tables FORCE row security");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationPriceVersion"`)).rows[0].n, 0, "no price is seeded (I3 open)");
  step("schema: owner, privileges, RLS, no seeded price");
}

// ------------------------------------------------------------------------------------------- ledger

type Mods = {
  credits: typeof import("../src/lib/server/comm-credits");
  admin: typeof import("../src/lib/server/comm-credit-admin");
  reconcile: typeof import("../src/lib/server/comm-credit-reconcile");
  pool: typeof import("../src/lib/db/pool");
  txn: typeof import("../src/lib/db/transaction");
};

async function ownerTx<T>(mods: Mods, work: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const client = await mods.pool.getPool().connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function ledgerChecks(db: Client, mods: Mods, ctx: { tA: string; tB: string; adminUser: string }) {
  const { credits, admin: adm, reconcile } = mods;
  const { tA, tB } = ctx;
  const admin = { id: ctx.adminUser, isPlatformAdmin: true };
  const reserve = (tenantId: string, intentRef: string, recipients: number, extra: Partial<Parameters<typeof credits.reserveCredits>[1]> = {}) =>
    ownerTx(mods, client => credits.reserveCredits(client, { tenantId, intentRef, recipients, category: "BUSINESS_COMMUNICATION", ...extra }));
  const entryCount = async (tenantId: string) => (await db.query(`select count(*)::int as n from "CommunicationCreditEntry" where "tenantId" = $1`, [tenantId])).rows[0].n as number;
  const bucketsOf = async (tenantId: string) => (await db.query(`select id, kind, "periodKey", "grantedCredits"::int as g, "reservedCredits"::int as r, "capturedCredits"::int as c, "expiredCredits"::int as e, "expiresAt"
    from "CommunicationCreditBucket" where "tenantId" = $1 order by "createdAt"`, [tenantId])).rows;

  // Guard rails.
  await rejectsWith(credits.reserveCredits(mods.pool.getPool(), { tenantId: tA, intentRef: "no-tx", recipients: 1, category: "MARKETING" }), /TRANSACTION_REQUIRED/, "autocommit refused");
  await rejectsWith(reserve(tA, "auth-1", 1, { category: "AUTHENTICATION" as never }), /NOT_BILLABLE_CATEGORY/, "platform mail is never reserved");
  assert.deepEqual(await reserve(tA, "msg-0", 1), { ok: false, code: "INSUFFICIENT_CREDITS", available: 0, requested: 1 }, "no account: refused");
  await adm.setCreditAccount(admin, { tenantId: tA, includedQuotaPerPeriod: 10, postpaidEnabled: false, postpaidCapCredits: 0, reason: "Plan: 10 included" });
  assert.deepEqual(await reserve(tA, "msg-0", 1), { ok: false, code: "PRICE_NOT_CONFIGURED", available: 0, requested: 1 }, "fail closed with no price");
  assert.equal(await entryCount(tA), 0, "refusals write nothing");
  step("guards: transaction required, platform mail not billable, no account, PRICE_NOT_CONFIGURED fails closed");

  const price = await adm.createPriceVersion(admin, { currency: "INR", unitPriceMinor: 3500, unitCredits: 1000, reason: "Smoke price (not an approved tariff)" });

  // Q10 order: included -> prepaid soonest expiry -> prepaid no expiry -> postpaid (capped).
  const soon = await adm.grantPrepaidCredits(admin, { tenantId: tA, credits: 5, amountMinor: 25000, expiresAt: new Date(Date.now() + 10 * 86_400_000).toISOString(), reason: "Pack A", requestKey: `pack-a-${hex}` });
  const replayGrant = await adm.grantPrepaidCredits(admin, { tenantId: tA, credits: 5, amountMinor: 25000, reason: "Pack A again", requestKey: `pack-a-${hex}` });
  assert.equal(replayGrant.replay, true, "a double-submitted grant is one grant");
  const never = await adm.grantPrepaidCredits(admin, { tenantId: tA, credits: 5, reason: "Pack B (free, no expiry)" });
  const first = await reserve(tA, "msg-1", 18);
  assert.ok(first.ok);
  assert.deepEqual(first.allocations.map(a => [a.kind, a.credits]), [["INCLUDED", 10], ["PREPAID", 5], ["PREPAID", 3]]);
  assert.equal(first.allocations[1].bucketId, soon.bucketId, "soonest expiry before no expiry");
  assert.equal(first.priceVersionId, price.priceVersionId, "the price in force is recorded on the reservation");
  const capRefusal = await reserve(tA, "msg-2", 3);
  assert.deepEqual(capRefusal, { ok: false, code: "INSUFFICIENT_CREDITS", available: 2, requested: 3 }, "all or nothing");
  await adm.setCreditAccount(admin, { tenantId: tA, includedQuotaPerPeriod: 10, postpaidEnabled: true, postpaidCapCredits: 3, reason: "Allow postpaid up to 3" });
  const second = await reserve(tA, "msg-2", 5);
  assert.ok(second.ok);
  assert.deepEqual(second.allocations.map(a => [a.kind, a.credits]), [["PREPAID", 2], ["POSTPAID", 3]], "postpaid last");
  assert.equal(second.allocations[0].bucketId, never.bucketId);
  assert.deepEqual(await reserve(tA, "msg-3", 1), { ok: false, code: "POSTPAID_CAP_REACHED", available: 0, requested: 1 }, "hard cap");
  const raised = await adm.setCreditAccount(admin, { tenantId: tA, includedQuotaPerPeriod: 10, postpaidEnabled: true, postpaidCapCredits: 4, reason: "Raise cap to 4" });
  assert.deepEqual(raised.resizedPeriodBuckets, [{ kind: "POSTPAID", from: 3, to: 4 }], "this month's postpaid bucket follows the new cap at once");
  assert.ok((await reserve(tA, "msg-3", 1)).ok);
  step("Q10 order: included -> prepaid (soonest expiry) -> prepaid (no expiry) -> postpaid; all-or-nothing; cap enforced and raised at once");

  // Idempotency.
  const entriesBefore = await entryCount(tA);
  const again = await reserve(tA, "msg-1", 18);
  assert.ok(again.ok && again.replay && again.reservationId === (first.ok ? first.reservationId : ""), "same intent replays");
  await rejectsWith(reserve(tA, "msg-1", 17), /RESERVATION_CONFLICT/, "same intent, different request");
  assert.equal(await entryCount(tA), entriesBefore, "replays write nothing");
  const captured = await ownerTx(mods, client => credits.captureCredits(client, { tenantId: tA, intentRef: "msg-1", acceptedCount: 16 }));
  assert.equal(captured.state, "CAPTURED");
  assert.deepEqual(captured.allocations.map(a => [a.kind, a.capturedCredits, a.releasedCredits]), [["INCLUDED", 10, 0], ["PREPAID", 5, 0], ["PREPAID", 1, 2]], "partial capture in order, rest released");
  const capturedAgain = await ownerTx(mods, client => credits.captureCredits(client, { tenantId: tA, intentRef: "msg-1", acceptedCount: 16 }));
  assert.equal(capturedAgain.replay, true);
  await rejectsWith(ownerTx(mods, client => credits.captureCredits(client, { tenantId: tA, intentRef: "msg-1", acceptedCount: 18 })), /CAPTURE_CONFLICT/, "one capture per intent");
  await rejectsWith(ownerTx(mods, client => credits.releaseCredits(client, { tenantId: tA, intentRef: "msg-1" })), /RESERVATION_FINAL/, "no refund after acceptance");
  const released = await ownerTx(mods, client => credits.releaseCredits(client, { tenantId: tA, intentRef: "msg-3" }));
  assert.equal(released.state, "RELEASED");
  assert.equal((await ownerTx(mods, client => credits.releaseCredits(client, { tenantId: tA, intentRef: "msg-3" }))).replay, true);
  await rejectsWith(ownerTx(mods, client => credits.captureCredits(client, { tenantId: tA, intentRef: "nope", acceptedCount: 1 })), /RESERVATION_NOT_FOUND/, "unknown intent");
  // Parallel duplicates of one new intent: one reservation, one set of entries.
  const dupes = await Promise.all(Array.from({ length: 10 }, () => reserve(tA, "msg-dup", 1)));
  assert.equal(dupes.filter(r => r.ok && !r.replay).length, 1, "exactly one creates");
  assert.equal(dupes.filter(r => r.ok && r.replay).length, 9, "the rest replay");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationCreditEntry" where "tenantId" = $1 and "intentRef" = 'msg-dup' and "entryType" = 'RESERVE'`, [tA])).rows[0].n, 1);
  step("idempotency: reserve/capture/release replays, conflicts refused, 10 parallel duplicates -> 1 reservation");

  // Hold and resolution.
  await ownerTx(mods, client => credits.releaseCredits(client, { tenantId: tA, intentRef: "msg-dup" }));
  const reservedBefore = (await db.query(`select coalesce(sum("reservedCredits"), 0)::int as n from "CommunicationCreditBucket" where "tenantId" = $1`, [tA])).rows[0].n as number;
  assert.ok((await reserve(tA, "msg-hold-1", 1)).ok);
  const held = await ownerTx(mods, client => credits.holdCredits(client, { tenantId: tA, intentRef: "msg-hold-1" }));
  assert.equal(held.state, "HELD");
  assert.equal((await ownerTx(mods, client => credits.holdCredits(client, { tenantId: tA, intentRef: "msg-hold-1" }))).replay, true);
  await rejectsWith(ownerTx(mods, client => credits.releaseCredits(client, { tenantId: tA, intentRef: "msg-hold-1" })), /RESERVATION_HELD/, "a hold is never released blindly");
  const reservedHeld = (await db.query(`select coalesce(sum("reservedCredits"), 0)::int as n from "CommunicationCreditBucket" where "tenantId" = $1`, [tA])).rows[0].n as number;
  assert.equal(reservedHeld, reservedBefore + 1, "held credits stay reserved");
  const left = (await db.query(`select coalesce(sum("grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits"), 0)::int as n from "CommunicationCreditBucket" where "tenantId" = $1`, [tA])).rows[0].n as number;
  assert.deepEqual(await reserve(tA, "msg-hold-x", left + 1), { ok: false, code: "POSTPAID_CAP_REACHED", available: left, requested: left + 1 }, "held credits can't be re-spent");
  const failedHold = await ownerTx(mods, client => credits.resolveHold(client, { tenantId: tA, intentRef: "msg-hold-1", outcome: "failed" }));
  assert.equal(failedHold.state, "RELEASED");
  assert.ok((await reserve(tA, "msg-hold-2", 1)).ok);
  await ownerTx(mods, client => credits.holdCredits(client, { tenantId: tA, intentRef: "msg-hold-2" }));
  const acceptedHold = await ownerTx(mods, client => credits.resolveHold(client, { tenantId: tA, intentRef: "msg-hold-2", outcome: "accepted" }));
  assert.equal(acceptedHold.state, "CAPTURED");
  assert.equal((await ownerTx(mods, client => credits.resolveHold(client, { tenantId: tA, intentRef: "msg-hold-2", outcome: "accepted" }))).replay, true);
  await rejectsWith(ownerTx(mods, client => credits.resolveHold(client, { tenantId: tA, intentRef: "msg-2", outcome: "failed" })), /RESERVATION_NOT_HELD/, "resolve needs a hold");
  step("hold: credits stay reserved, not re-spendable, release refused; resolveHold failed -> released, accepted -> captured; replays");

  // Concurrency: 20 parallel reserves of 3 against 50 prepaid credits (no included, no postpaid).
  await adm.setCreditAccount(admin, { tenantId: tB, includedQuotaPerPeriod: 0, postpaidEnabled: false, postpaidCapCredits: 0, reason: "Prepaid only" });
  await adm.grantPrepaidCredits(admin, { tenantId: tB, credits: 50, amountMinor: 100000, reason: "Pack for concurrency" });
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => reserve(tB, `par-${i}`, 3)));
  const okCount = results.filter(r => r.ok).length;
  assert.equal(okCount, 16, "16 x 3 = 48 of 50 credits reserved");
  assert.ok(results.filter(r => !r.ok).every(r => !r.ok && r.code === "INSUFFICIENT_CREDITS"));
  const bucketB = (await bucketsOf(tB))[0];
  assert.equal(bucketB.r, 48, "reserved = 48, never above granted");
  const second20 = await Promise.all(Array.from({ length: 20 }, (_, i) => reserve(tB, `par2-${i}`, 1)));
  assert.equal(second20.filter(r => r.ok).length, 2, "exactly the last 2 credits are taken by 20 racers");
  assert.equal((await bucketsOf(tB))[0].r, 50);
  assert.equal((await db.query(`select coalesce(sum(credits), 0)::int as n from "CommunicationCreditEntry" where "tenantId" = $1 and "entryType" = 'RESERVE'`, [tB])).rows[0].n, 50, "journal agrees");
  step("concurrency: 20 parallel reserves never overspend (16 of 20 for 3 credits; 2 of 20 for the last 2); journal = buckets");

  // Period reset at the tenant's local midnight (Asia/Kolkata, UTC+5:30), computed on read.
  // Far enough ahead to be nobody's current month (January 2027 was, from 1 January 2027, and this failed).
  const lastMinuteJan = new Date("2047-01-31T18:00:00Z"); // 23:30 on 31 January in Kolkata
  const firstMinuteFeb = new Date("2047-01-31T19:00:00Z"); // 00:30 on 1 February in Kolkata
  const jan = await reserve(tA, "msg-jan", 2, { now: lastMinuteJan });
  assert.ok(jan.ok && jan.allocations[0].kind === "INCLUDED");
  const feb = await reserve(tA, "msg-feb", 10, { now: firstMinuteFeb });
  assert.ok(feb.ok && feb.allocations.length === 1 && feb.allocations[0].kind === "INCLUDED" && feb.allocations[0].credits === 10, "a full fresh quota (January's 8 unused don't carry over)");
  const periods = (await db.query(`select "periodKey", "periodStart", "grantedCredits"::int as g, "reservedCredits"::int as r from "CommunicationCreditBucket" where "tenantId" = $1 and kind = 'INCLUDED' order by "periodKey"`, [tA])).rows;
  const febRow = periods.find(row => row.periodKey === "2047-02");
  assert.equal(new Date(febRow.periodStart).toISOString(), "2047-01-31T18:30:00.000Z", "February starts at local midnight");
  assert.equal(periods.find(row => row.periodKey === "2047-01").r, 2);
  const status = await ownerTx(mods, client => credits.getIncludedQuotaStatus(client, tA, firstMinuteFeb));
  assert.deepEqual([status.period, status.granted, status.remaining], ["2047-02", 10, 0], "Q11 read side");
  step("period reset: 23:30 local -> January bucket, 00:30 local -> new February bucket at full quota, no carryover");

  // Super Admin actions, audit, statement.
  await rejectsWith(adm.adjustCredits(admin, { tenantId: tA, bucketId: never.bucketId, deltaCredits: -2, reason: "Too much" }), /ADJUSTMENT_EXCEEDS_AVAILABLE/, "never below use");
  await adm.adjustCredits(admin, { tenantId: tA, bucketId: never.bucketId, deltaCredits: 4, reason: "Goodwill credit" });
  await adm.recordSettlement(admin, { tenantId: tA, amountMinor: 20000, settlementKind: "PREPAID", reference: "UTR-123", reason: "Bank transfer received" });
  await rejectsWith(adm.recordSettlement(admin, { tenantId: tA, amountMinor: 1, currency: "USD", settlementKind: "OTHER", reason: "Wrong currency" }), /CURRENCY_MISMATCH/, "one currency per account");
  await rejectsWith(adm.setCreditAccount(admin, { tenantId: tA, currency: "USD", includedQuotaPerPeriod: 10, postpaidEnabled: true, postpaidCapCredits: 4, reason: "Switch currency" }), /ACCOUNT_CURRENCY_LOCKED/, "currency fixed after history");
  await rejectsWith(adm.grantPrepaidCredits({ id: ctx.adminUser, isPlatformAdmin: false }, { tenantId: tA, credits: 1, reason: "x" }), /FORBIDDEN/, "platform admins only");
  const audits = (await db.query(`select action, count(*)::int as n from "PlatformAuditLog" where "targetTenantId" = $1 or action = 'COMMUNICATION_PRICE_VERSION_CREATED' group by action order by action`, [tA])).rows;
  const auditMap = Object.fromEntries(audits.map(row => [row.action, row.n]));
  assert.equal(auditMap.COMMUNICATION_CREDIT_ACCOUNT_CHANGED, 3);
  assert.equal(auditMap.COMMUNICATION_CREDIT_GRANTED, 2);
  assert.equal(auditMap.COMMUNICATION_CREDIT_ADJUSTED, 1);
  assert.equal(auditMap.COMMUNICATION_CREDIT_SETTLEMENT_RECORDED, 1);
  assert.equal(auditMap.COMMUNICATION_PRICE_VERSION_CREATED, 1);
  assert.equal((await db.query(`select count(*)::int as n from "PlatformAuditLog" where "targetTenantId" = $1 and action like 'COMMUNICATION_CREDIT_%' and (reason is null or reason = '')`, [tA])).rows[0].n, 0, "every action has a reason");
  assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and action like 'COMMUNICATION_CREDIT_%'`, [tA])).rows[0].n, 7, "the workspace's own audit copies");
  // msg-2 (2 prepaid + 3 postpaid) is still reserved; capture it to make postpaid charges.
  await ownerTx(mods, client => credits.captureCredits(client, { tenantId: tA, intentRef: "msg-2", acceptedCount: 5 }));
  const detail = await adm.getCreditAccountForPlatform(tA);
  // Packs 25000 + 0; postpaid: msg-2's 3 credits x 3500 per 1000 = 10.5 -> 11 paise (rounded once); settled 20000.
  assert.deepEqual(detail.statement, { currency: "INR", prepaidReceivableMinor: "25000", postpaidChargesMinor: "11", settledMinor: "20000", outstandingMinor: "5011" });
  await rejectsWith(db.query(`delete from "CommunicationPriceVersion" where id = $1`, [price.priceVersionId]), /PRICE_VERSION_IMMUTABLE/, "a used price can't be deleted");
  step("Super Admin: adjust (never below use), settlement, currency rules, audit rows with reasons + tenant copies, statement in minor units");

  // Append-only for every role, including a superuser (the triggers are ENABLE ALWAYS).
  await rejectsWith(db.query(`update "CommunicationCreditEntry" set credits = credits + 1 where "tenantId" = $1`, [tA]), /COMM_CREDIT_APPEND_ONLY/, "update refused");
  await rejectsWith(db.query(`delete from "CommunicationCreditEntry" where "tenantId" = $1`, [tA]), /COMM_CREDIT_APPEND_ONLY/, "delete refused");
  await rejectsWith(db.query(`truncate "CommunicationCreditEntry"`), /COMM_CREDIT_APPEND_ONLY|cannot truncate/, "truncate refused");
  await withClient(urlFor(names.app, pw.app, names.db), async app => {
    await rejectsWith(app.query(`update "CommunicationCreditEntry" set reason = 'x'`), /permission denied/, "app login has no UPDATE");
    await rejectsWith(app.query(`delete from "CommunicationCreditEntry"`), /permission denied/, "app login has no DELETE");
    await rejectsWith(app.query(`update "CommunicationCreditBucket" set "reservedCredits" = "grantedCredits" + 1 where "tenantId" = $1`, [tB]), /no_overspend|check constraint/, "the database refuses an overspend");
  });
  step("append-only: UPDATE/DELETE/TRUNCATE refused (privilege + trigger, even superuser); bucket CHECK refuses overspend");

  // Expiry and reconciliation.
  const later = new Date(Date.now() + 30 * 86_400_000);
  const clean = await reconcile.runCreditReconciliation({ now: later, force: true });
  assert.ok(!clean.skipped);
  assert.equal(clean.expiredBuckets, 0, "pack A was used up; nothing to expire");
  assert.ok(!clean.kinds.includes("BUCKET_TOTAL_MISMATCH") && !clean.kinds.includes("RESERVATION_TOTAL_MISMATCH"), `clean ledger: ${clean.kinds.join(",")}`);
  const expiring = await adm.grantPrepaidCredits(admin, { tenantId: tB, credits: 7, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), reason: "Short pack" });
  // Inject: a bucket total changed outside the ledger, and an accepted send whose reservation was released.
  await db.query(`update "CommunicationCreditBucket" set "grantedCredits" = "grantedCredits" + 7 where id = $1`, [never.bucketId]);
  // Final gate 2026-12-15: since 0183 (claim fence) an attempt row is admitted only while its message is
  // SENDING under that claim with a live lease, so the fixture claims msg-3 first, as the service would.
  const claimId = randomBytes(12).toString("hex");
  await db.query(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, dispatcher, status, "claimId", "claimGeneration", "leaseExpiresAt")
    values ('msg-3', $1, 'EMAIL', 'r@test.invalid', 'b', 'COMM_SERVICE', 'SENDING', $2, 1, now() + interval '10 minutes')`, [tA, claimId]);
  const attemptId = randomBytes(12).toString("hex");
  await db.query(`insert into comm.attempt (id, scope, "tenantId", "outboxId", "claimId", "claimGeneration", "attemptNumber", "providerAccount", "providerRegion", "correlationId", "startedAt")
    values ($1, 'TENANT', $2, 'msg-3', $3, 1, 1, '433464105528', 'ap-south-1', $4, now() - interval '2 hours')`, [attemptId, tA, claimId, `corr-${hex}`]);
  await db.query(`insert into comm.attempt_result (id, "attemptId", outcome, "providerMessageId", "finishedAt") values ($1, $2, 'ACCEPTED', 'pm-1', now())`, [randomBytes(12).toString("hex"), attemptId]);
  // Metered platform mail (never billed).
  await db.query(`insert into "PlatformMessageIntent" (id, purpose, category, "subjectUserId", "subjectTenantId", recipient, route, status, "expiresAt", "templateId", "templateVersion", "providerMessageId", "acceptedAt", "idempotencyKey", "requestHash")
    values ($1, 'AUTH_PASSWORD_RESET', 'AUTHENTICATION', $2, null, 'admin@test.invalid', 'SES', 'SENT', now() + interval '1 day', 'auth.reset', 1, 'pm-2', now(), $3, $4)`,
    [randomUUID(), ctx.adminUser, `idem-${hex}`, "a".repeat(64)]);
  const flagged = await reconcile.runCreditReconciliation({ now: new Date(Date.now() + 2 * 86_400_000), force: true, matchAfterSeconds: 0, staleAfterSeconds: 0 });
  assert.ok(!flagged.skipped);
  assert.equal(flagged.attemptChecks, "RAN", "accepted attempts were read");
  assert.equal(flagged.expiredBuckets, 1, "the short pack expired");
  for (const kind of ["BUCKET_TOTAL_MISMATCH", "RELEASED_BUT_ACCEPTED", "CAPTURE_WITHOUT_ACCEPTANCE", "STALE_RESERVATION"] as const) assert.ok(flagged.kinds.includes(kind), `flags ${kind}: ${flagged.kinds.join(",")}`);
  const injected = (await db.query(`select kind, "bucketId", "intentRef" from "CommunicationCreditMismatch" where "runId" = $1 and kind in ('BUCKET_TOTAL_MISMATCH', 'RELEASED_BUT_ACCEPTED')`, [flagged.runId])).rows;
  assert.deepEqual(injected.map(row => row.kind).sort(), ["BUCKET_TOTAL_MISMATCH", "RELEASED_BUT_ACCEPTED"]);
  assert.equal(injected.find(row => row.kind === "BUCKET_TOTAL_MISMATCH").bucketId, never.bucketId);
  assert.equal(injected.find(row => row.kind === "RELEASED_BUT_ACCEPTED").intentRef, "msg-3");
  const expiredRow = (await bucketsOf(tB)).find(b => b.id === expiring.bucketId);
  assert.equal(expiredRow?.e, 7, "expiry journaled");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationCreditEntry" where "bucketId" = $1 and "entryType" = 'EXPIRE'`, [expiring.bucketId])).rows[0].n, 1);
  const metered = (await db.query(`select category, "acceptedRecipients", billable from "CommunicationPlatformUsageDaily"`)).rows;
  assert.deepEqual(metered.map(row => [row.category, row.acceptedRecipients, row.billable]), [["AUTHENTICATION", 1, false]], "platform auth mail metered, not billed");
  const scheduled = await reconcile.runCreditReconciliation({ now: later });
  const scheduledAgain = await reconcile.runCreditReconciliation({ now: later });
  assert.ok(!scheduled.skipped && scheduledAgain.skipped, "one scheduled run per platform day");
  await db.query(`update "CommunicationCreditBucket" set "grantedCredits" = "grantedCredits" - 7 where id = $1`, [never.bucketId]); // undo the injection for the RLS phase
  step("reconciliation: clean ledger has no total mismatches; injected bucket drift + released-but-accepted flagged; expiry journaled; platform mail metered (billable=false); once per day");
}

// ------------------------------------------------------------------------------------------- RLS

async function rlsChecks(db: Client, mods: Mods, ctx: { tA: string; tB: string; uA: string; uB: string; role: string }) {
  const { credits } = mods;
  const { tA, tB } = ctx;
  await db.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  // As scripts/db-setup-tenant-role-local.js: DML on every public table, then insert-only on the append-only ones.
  await db.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await db.query(`grant usage on schema public to "${names.runtime}"`);
  await db.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await db.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
  for (const table of ["PlatformAuditLog", "SecretAccess", "CommunicationCreditEntry"]) await db.query(`revoke update, delete, truncate on public."${table}" from "${names.runtime}"`);

  // Raw SQL as the runtime login, scoped to workspace A.
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [tA]);
    const tenants = (await rt.query(`select distinct "tenantId" from "CommunicationCreditEntry"`)).rows.map(row => row.tenantId);
    assert.deepEqual(tenants, [tA], "only workspace A's journal is visible");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationCreditBucket" where "tenantId" = $1`, [tB])).rows[0].n, 0);
    assert.equal((await rt.query(`update "CommunicationCreditBucket" set "reservedCredits" = 0 where "tenantId" = $1`, [tB])).rowCount, 0, "B's buckets can't be touched");
    assert.equal((await rt.query(`update "CommunicationCreditAccount" set "includedQuotaPerPeriod" = 999999 where "tenantId" = $1`, [tA])).rowCount, 0, "the account is read-only to the runtime");
    const savepoint = async (label: string, sql: string, params: unknown[], pattern: RegExp) => {
      await rt.query("savepoint s");
      await rejectsWith(rt.query(sql, params), pattern, label);
      await rt.query("rollback to savepoint s");
    };
    await savepoint("no prepaid grants by the runtime", `insert into "CommunicationCreditBucket" (id, "tenantId", kind, "grantedCredits") values ('rogue-bucket', $1, 'PREPAID', 1000000)`, [tA], /row-level security|OWNER_PATH_ONLY/);
    await savepoint("no ADJUST entries by the runtime", `insert into "CommunicationCreditEntry" (id, "tenantId", "entryType", "bucketId", credits, reason, "actorType", "idempotencyKey") select 'rogue-entry', $1, 'ADJUST', id, 5, 'x', 'PLATFORM_ADMIN', 'rogue-key-1' from "CommunicationCreditBucket" where "tenantId" = $1 limit 1`, [tA], /row-level security|violates/);
    await savepoint("no bucket resize by the runtime", `update "CommunicationCreditBucket" set "grantedCredits" = "grantedCredits" + 100 where "tenantId" = $1`, [tA], /OWNER_PATH_ONLY/);
    await savepoint("no journal update by the runtime", `update "CommunicationCreditEntry" set credits = 0`, [], /permission denied/);
    await savepoint("no journal delete by the runtime", `delete from "CommunicationCreditEntry"`, [], /permission denied/);
    await savepoint("no writes for another workspace", `insert into "CommunicationCreditReservation" (id, "tenantId", "intentRef", category, "priceVersionId", "requestedCredits") select 'rogue-res-1', $1, 'x', 'MARKETING', id, 1 from "CommunicationPriceVersion" limit 1`, [tB], /row-level security/);
    await rt.query("rollback");
    await rt.query("begin");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationCreditEntry"`)).rows[0].n, 0, "no workspace context: nothing");
    await rt.query("rollback");
  });
  step("RLS raw SQL (runtime login): own workspace only; account read-only; no prepaid/ADJUST/resize/journal edits; no cross-workspace writes");

  const userA = { id: ctx.uA, tenantId: tA, roleId: ctx.role };
  const userB = { id: ctx.uB, tenantId: tB, roleId: ctx.role };
  process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
  await mods.admin.setCreditAccount({ id: (await db.query(`select "userId" from "PlatformAdmin" limit 1`)).rows[0].userId, isPlatformAdmin: true }, { tenantId: tB, includedQuotaPerPeriod: 5, postpaidEnabled: false, postpaidCapCredits: 0, reason: "Included for RLS phase" });

  for (const mode of ["true", "false"] as const) {
    process.env.ENFORCE_TENANT_RLS = mode;
    const run = <T>(user: typeof userA, work: (tx: import("../src/lib/db/transaction").TransactionClient) => Promise<T>) =>
      mode === "true" ? mods.txn.withTransaction(user, work) : mods.txn.withRestrictedTenantTransaction(user, work);
    const role = await run(userA, async tx => (await tx.query(`select current_user as u`)).rows[0].u);
    assert.equal(role, names.runtime, `ENFORCE_TENANT_RLS=${mode}: the ledger runs on the non-bypass runtime login`);
    const own = await run(userB, tx => credits.reserveCredits(tx, { tenantId: tB, intentRef: `rls-${mode}`, recipients: 1, category: "TRANSACTIONAL" }));
    assert.ok(own.ok, `ENFORCE_TENANT_RLS=${mode}: own workspace reserve works (period bucket opened by the runtime)`);
    await run(userB, tx => credits.captureCredits(tx, { tenantId: tB, intentRef: `rls-${mode}`, acceptedCount: 1 }));
    const cross = await run(userB, tx => credits.reserveCredits(tx, { tenantId: tA, intentRef: `rls-cross-${mode}`, recipients: 1, category: "TRANSACTIONAL" }));
    assert.deepEqual(cross, { ok: false, code: "INSUFFICIENT_CREDITS", available: 0, requested: 1 }, `ENFORCE_TENANT_RLS=${mode}: workspace B can't see or spend A's credits`);
    await rejectsWith(run(userB, tx => credits.captureCredits(tx, { tenantId: tA, intentRef: "msg-hold-2", acceptedCount: 1 })), /RESERVATION_NOT_FOUND/, `ENFORCE_TENANT_RLS=${mode}: A's reservation is invisible to B`);
    assert.equal((await db.query(`select count(*)::int as n from "CommunicationCreditReservation" where "intentRef" = $1`, [`rls-cross-${mode}`])).rows[0].n, 0);
  }
  process.env.ENFORCE_TENANT_RLS = "true";
  const viewB = await mods.admin.getCreditViewForTenant({ ...userB, isTenantAdmin: true });
  assert.ok(viewB.entries.length > 0 && viewB.entries.every(entry => !entry.intentRef?.startsWith("msg-")), "Tenant Admin view (restricted): only B's activity");
  process.env.ENFORCE_TENANT_RLS = "false";
  const viewA = await mods.admin.getCreditViewForTenant({ ...userA, isTenantAdmin: true });
  assert.ok(viewA.entries.length > 0 && viewA.entries.every(entry => !entry.intentRef?.startsWith("rls-") && !entry.intentRef?.startsWith("par")), "Tenant Admin view (owner path): only A's activity");
  await rejectsWith(mods.admin.getCreditViewForTenant({ ...userA, isTenantAdmin: false }), /FORBIDDEN/, "Tenant Admins only");
  step("two-tenant isolation through the non-bypass runtime login in ENFORCE_TENANT_RLS=true and =false; Tenant Admin view scoped in both");
}


// Other agents' migrations (0181+) added append-only tables to APPEND_ONLY_TABLES in db-migrate-local.js
// without adding them to deploy/vps/sql/check-db-roles.sql / harden-db-roles.sql, so check 14 fails
// for THEIR tables only. That drift is reported, not hidden: every other check must pass, and this
// migration's journal must be insert + select for the app login (and listed in check-db-roles.sql).
const CHECK_14 = "app login can SELECT, INSERT, UPDATE and DELETE every public table";
async function assertHardenedAfterUpgrade() {
  const result = hardened();
  if (result.last === "HARDENED") return;
  assert.ok(result.failures.every(line => line.includes(CHECK_14)), `unexpected role check failures: ${result.failures.join(" | ")}`);
  // Parsed from the file (requiring the runner would load .env files into this process).
  const runnerList = /const APPEND_ONLY_TABLES = \[([^\]]*)\]/.exec(readFileSync(join(ROOT, "scripts/db-migrate-local.js"), "utf8"))?.[1] ?? "";
  const runner = { APPEND_ONLY_TABLES: Array.from(runnerList.matchAll(/"([A-Za-z]+)"/g), match => match[1]) };
  const listed = new Set(Array.from(readFileSync(join(ROOT, "deploy/vps/sql/check-db-roles.sql"), "utf8").matchAll(/\('([A-Za-z]+)'\)/g), match => match[1]));
  assert.ok(listed.has("CommunicationCreditEntry"), "the journal is listed in check-db-roles.sql");
  const drift = runner.APPEND_ONLY_TABLES.filter(table => !listed.has(table));
  const offenders = await withClient(urlFor(null, null, names.db), async db => (await db.query(
    `select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname <> all($2::text[])
       and not (has_table_privilege($1, c.oid, 'SELECT') and has_table_privilege($1, c.oid, 'INSERT') and has_table_privilege($1, c.oid, 'UPDATE') and has_table_privilege($1, c.oid, 'DELETE'))`,
    [names.app, [...listed, "SchemaMigration"]])).rows.map(row => String(row.relname)));
  assert.ok(offenders.length > 0 && offenders.every(table => drift.includes(table)), `check 14 offenders outside the known drift: ${offenders.join(", ")}`);
  console.log(`note: check-db-roles check 14 fails only for other agents' append-only tables missing from check-db-roles.sql/harden-db-roles.sql: ${offenders.join(", ")}`);
}

// ------------------------------------------------------------------------------------------- main

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    const server = (await admin.query("select current_setting('server_version_num')::int as v, (select rolsuper from pg_roles where rolname = current_user) as su")).rows[0];
    if (!server.su) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    assert.ok(server.v >= 160000 && server.v < 170000, "PostgreSQL 16");
    console.log(`PostgreSQL ${server.v} on ${describeUrl(adminBaseUrl().toString())}`);
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    tree = buildTree(file => file < MIGRATION);
    const boot = migrate(tree, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    assert.doesNotMatch(boot.stdout, /0182_/);
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");
    step("bootstrap to 0181 + hardened (owner: NOSUPERUSER NOCREATEROLE NOBYPASSRLS)");

    rmSync(tree, { recursive: true, force: true });
    // Every migration from 0182 to the latest (final gate 2026-12-15, as in comm-domain-registry-smoke.ts):
    // the credit reconciliation under test reads later columns (e.g. 0205's outbox "notBefore").
    tree = buildTree(() => true);
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0182 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    await assertHardenedAfterUpgrade();
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    // Idempotent: the file itself, run a second time as the owner, changes nothing and fails nothing.
    const rerun = spawnSync(PSQL, [urlFor(names.owner, pw.owner, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", join(ROOT, "migrations", MIGRATION)], { encoding: "utf8" });
    assert.equal(rerun.status, 0, `second direct run failed: ${rerun.stderr}`);
    await assertHardenedAfterUpgrade();
    step("0182 applied by the non-superuser owner; role checks pass (bar the noted check-14 drift from other agents' tables); runner rerun skipped; direct second run is a no-op");

    await admin.query(`select 1`);
    await withClient(urlFor(null, null, names.db), async db => {
      await schemaChecks(db);
      // The CRM login reads the service's intake schema (as on the VPS) for the attempt checks.
      await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
      const tA = `${P}_ta`, tB = `${P}_tb`, role = randomUUID(), uA = randomUUID(), uB = randomUUID(), uP = randomUUID();
      await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Credits A', now()), ($2, 'Credits B', now())`, [tA, tB]);
      await db.query(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, '{"generalSettings":{"timezone":"Asia/Kolkata"}}'), ($3, $4, '{"generalSettings":{"timezone":"America/New_York"}}')`, [randomUUID(), tA, randomUUID(), tB]);
      await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Admin', '{"modules":{"admin":"full"}}', now())`, [role]);
      for (const [id, tenant] of [[uA, tA], [uB, tB], [uP, null]] as const) {
        await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
      }
      await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), uP]);

      // The CRM modules on the generated database, through the owner pool (the hardened app login, as on the VPS).
      process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
      process.env.DATABASE_POOL_MAX = "30";
      process.env.ENFORCE_TENANT_RLS = "false";
      delete process.env.TENANT_DATABASE_URL;
      const mods: Mods = {
        credits: await import("../src/lib/server/comm-credits"),
        admin: await import("../src/lib/server/comm-credit-admin"),
        reconcile: await import("../src/lib/server/comm-credit-reconcile"),
        pool: await import("../src/lib/db/pool"),
        txn: await import("../src/lib/db/transaction"),
      };
      mods.pool.getPool().on("error", () => undefined);
      try {
        await ledgerChecks(db, mods, { tA, tB, adminUser: uP });
        await rlsChecks(db, mods, { tA, tB, uA, uB, role });
      } finally {
        await mods.pool.closePool().catch(() => undefined);
      }
    });
    console.log("PASS: WP-I credit ledger on PostgreSQL 16 (see the ok lines above). No secret printed.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    if (tree) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
