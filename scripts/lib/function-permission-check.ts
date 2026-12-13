// B06 probes only the generated P0 database and generated roles; no normal data/providers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import type { Client } from "pg";
import { getRuntimePool } from "../../src/lib/db/pool";
import { assertRestrictedRuntimeRole } from "../../src/lib/db/runtime-role";
import { withRestrictedTenantTransaction, withTransaction } from "../../src/lib/db/transaction";

type Subject = { id: string; tenantId: string };
const OUTBOXES = [
  { table: "AutomationOutbox", ack: "ack_automation_event", fetch: "fetch_pending_automation_events" },
  { table: "DomainEventOutbox", ack: "ack_domain_event", fetch: "fetch_pending_domain_events" },
  { table: "SearchOutbox", ack: "ack_search_event", fetch: "fetch_pending_search_events" },
];
const LEGACY = [
  ...OUTBOXES.flatMap(item => [`public.${item.ack}(text)`, `public.${item.fetch}(integer)`]),
  "public.get_user_by_email(text)", "public.get_user_by_id(text)",
];
const ALL = [...LEGACY, "public.crm_lead_status_category(text,text)"];

export async function checkFunctionPermissions({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const suffix = runtimeRole.slice("comm_p0_runtime_".length);
  const group = `comm_p0_fn_group_${suffix}`, delegate = `comm_p0_fn_delegate_${suffix}`;
  const sql = readFileSync(new URL("../../migrations/0167_crm_function_permissions.sql", import.meta.url), "utf8");
  const originalFlag = process.env.ENFORCE_TENANT_RLS;
  const events = OUTBOXES.map(item => ({ ...item, own: randomUUID(), foreign: randomUUID() }));
  const categoryIds = [randomUUID(), randomUUID()];
  const key = `B06_${suffix.toUpperCase()}`;
  const one = async <T = any>(text: string, values: unknown[] = []) => (await target.query(text, values)).rows[0] as T;
  const roleAcl = async () => (await target.query(`select p.oid,p.proowner,p.prosecdef,p.proconfig,
    has_function_privilege($1,p.oid,'EXECUTE') as executable from pg_proc p where p.oid=any($2::regprocedure[]) order by p.oid`, [runtimeRole, ALL])).rows;
  const defaultAcl = async () => (await target.query("select defaclrole,defaclnamespace,defaclobjtype,defaclacl::text from pg_default_acl order by oid")).rows;
  const assertHardened = async () => {
    const entries = await roleAcl();
    assert.equal(entries.length, 9);
    for (const row of entries) {
      assert.equal(row.prosecdef, false);
      assert.ok(row.proconfig?.includes("search_path=pg_catalog, public, pg_temp"));
    }
    for (const signature of LEGACY) assert.equal((await one("select has_function_privilege($1,$2,'EXECUTE') as allowed", [runtimeRole, signature])).allowed, false, signature);
    assert.equal(Number((await one(`select count(*) as n from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
      where p.oid=any($1::regprocedure[]) and acl.grantee<>p.proowner`, [LEGACY])).n), 0);
  };
  const reapply = async () => {
    await target.query("begin");
    try { await target.query(sql); await target.query("commit"); }
    catch (error) { await target.query("rollback"); throw error; }
  };
  let groupCreated = false, delegateCreated = false;
  try {
    process.env.ENFORCE_TENANT_RLS = "true";
    await assertHardened();
    const ownership = (await roleAcl()).map(row => [row.oid, row.proowner]);
    const defaults = await defaultAcl();
    await target.query(`grant select,insert,update,delete on "AutomationOutbox","DomainEventOutbox","SearchOutbox" to "${runtimeRole}"`);
    await target.query(`grant select on "User","LeadStatusDefinition" to "${runtimeRole}"`);
    for (const event of events) {
      await target.query(`insert into "${event.table}" (id,"tenantId","eventType",payload,"createdAt") values ($1,$2,'b06_fixture','{}','1970-01-01'),($3,$4,'b06_fixture','{}','1970-01-02')`, [event.own, a.tenantId, event.foreign, b.tenantId]);
    }
    await target.query('insert into "LeadStatusDefinition" (id,"tenantId",key,label,category) values ($1,$2,$3,\'Generated category A\',\'LOST\'),($4,$5,$3,\'Generated category B\',\'CONVERTED\')', [categoryIds[0], a.tenantId, key, categoryIds[1], b.tenantId]);
    const foreignEmail = (await one('select email from "User" where id=$1', [b.id])).email;
    const ownEmail = (await one('select email from "User" where id=$1', [a.id])).email;

    // Default denial applies to legitimate own IDs too; these are not application APIs.
    for (const signature of LEGACY) {
      const fn = signature.slice(0, signature.indexOf("("));
      const event = events.find(item => fn.endsWith(item.ack));
      const foreignParameter = fn.includes("fetch_pending") ? 1 : fn.endsWith("by_email") ? foreignEmail : event?.foreign ?? b.id;
      const ownParameter = fn.includes("fetch_pending") ? 1 : fn.endsWith("by_email") ? ownEmail : event?.own ?? a.id;
      for (const [context, parameter] of [[a, ownParameter], [a, foreignParameter], [null, foreignParameter]] as const) {
        await assert.rejects(withTransaction(context, tx => tx.query(`select * from ${fn}($1)`, [parameter])), (error: unknown) => (error as { code?: string }).code === "42501");
      }
    }
    for (const event of events) assert.equal((await one(`select status from "${event.table}" where id=$1`, [event.foreign])).status, "PENDING");

    // Owner-side legacy behavior still works without granting it to the tenant runtime.
    for (const event of events) {
      const fetched = await one(`select id from public.${event.fetch}(1)`);
      assert.equal(fetched.id, event.own);
      await target.query(`select public.${event.ack}($1)`, [event.own]);
      assert.equal((await one(`select status from "${event.table}" where id=$1`, [event.own])).status, "PROCESSED");
      await target.query(`update "${event.table}" set status='PENDING' where id=$1`, [event.own]);
    }
    assert.equal((await one('select id from public.get_user_by_id($1)', [b.id])).id, b.id);
    assert.equal((await one('select id from public.get_user_by_email($1)', [foreignEmail])).id, b.id);

    // Regrant deliberately in the fixture: invoker security must still enforce RLS for all 8.
    await target.query(`grant execute on function ${LEGACY.join(",")} to "${runtimeRole}"`);
    await withRestrictedTenantTransaction(a, async tx => {
      for (const event of events) {
        await tx.query(`select public.${event.ack}($1)`, [event.foreign]);
        const result = await tx.query(`select id,"tenantId" from public.${event.fetch}(200)`);
        assert.ok(result.rows.some(row => row.id === event.own));
        assert.ok(result.rows.every(row => row.tenantId === a.tenantId));
        assert.ok(!result.rows.some(row => row.id === event.foreign));
      }
      assert.equal((await tx.query('select id from public.get_user_by_id($1)', [a.id])).rows[0].id, a.id);
      assert.equal((await tx.query('select id from public.get_user_by_email($1)', [ownEmail])).rows[0].id, a.id);
      assert.equal((await tx.query('select id from public.get_user_by_id($1)', [b.id])).rowCount, 0);
      assert.equal((await tx.query('select id from public.get_user_by_email($1)', [foreignEmail])).rowCount, 0);
    });
    await withTransaction(null, async tx => {
      for (const event of events) {
        await tx.query(`select public.${event.ack}($1)`, [event.foreign]);
        assert.equal((await tx.query(`select id from public.${event.fetch}(200)`)).rowCount, 0);
      }
      assert.equal((await tx.query('select id from public.get_user_by_id($1)', [a.id])).rowCount, 0);
      assert.equal((await tx.query('select id from public.get_user_by_email($1)', [foreignEmail])).rowCount, 0);
    });
    for (const event of events) assert.equal((await one(`select status from "${event.table}" where id=$1`, [event.foreign])).status, "PENDING");

    // Exercise both direct and inherited/grant-option-chain ACLs before reapplying the SQL.
    await target.query(`create role "${group}" nologin nosuperuser nobypassrls nocreatedb nocreaterole`); groupCreated = true;
    await target.query(`create role "${delegate}" nologin nosuperuser nobypassrls nocreatedb nocreaterole`); delegateCreated = true;
    await target.query(`grant "${group}" to "${runtimeRole}"`);
    await target.query(`grant usage on schema public to "${group}"`);
    await target.query(`grant execute on function ${LEGACY.join(",")} to "${group}" with grant option`);
    await target.query(`set role "${group}"`);
    try { await target.query(`grant execute on function ${LEGACY.join(",")} to "${delegate}"`); }
    finally { await target.query("reset role"); }
    assert.equal((await one("select has_function_privilege($1,'public.ack_domain_event(text)','EXECUTE') as allowed", [runtimeRole])).allowed, true);
    await reapply();
    await assertHardened();
    for (const signature of LEGACY) assert.equal((await one("select has_function_privilege($1,$2,'EXECUTE') as allowed", [delegate, signature])).allowed, false);
    assert.deepEqual((await roleAcl()).map(row => [row.oid, row.proowner]), ownership);
    assert.deepEqual(await defaultAcl(), defaults, "No creator/database-wide defaults were changed");

    // Required category helper: own custom rows, static fallback, global owner and temp shadow.
    const category = async (tenantId: string, status: string | null) => withRestrictedTenantTransaction(a, async tx => (await tx.query('select public.crm_lead_status_category($1,$2) as category', [tenantId, status])).rows[0].category);
    assert.equal(await category(a.tenantId, key.toLowerCase().replaceAll("_", " ")), "LOST");
    assert.equal(await category(b.tenantId, key), "OPEN");
    for (const [status, result] of [["CONVERTED", "CONVERTED"], ["LOST", "LOST"], ["DISQUALIFIED", "LOST"], [null, "OPEN"], ["unconfigured", "OPEN"]]) assert.equal(await category(a.tenantId, status), result);
    assert.equal((await one('select public.crm_lead_status_category($1,$2) as category', [b.tenantId, key])).category, "CONVERTED");
    await withTransaction(null, async tx => assert.equal((await tx.query('select public.crm_lead_status_category($1,$2) as category', [a.tenantId, key])).rows[0].category, "OPEN"));
    await withRestrictedTenantTransaction(a, async tx => {
      await tx.query('create temp table "LeadStatusDefinition" ("tenantId" text,key text,category text) on commit drop');
      await tx.query('insert into pg_temp."LeadStatusDefinition" values ($1,$2,\'CONVERTED\')', [a.tenantId, key]);
      await tx.query('set local search_path = pg_temp, public, pg_catalog');
      assert.equal((await tx.query('select public.crm_lead_status_category($1,$2) as category', [a.tenantId, key])).rows[0].category, "LOST");
    });

    // Defaults still allow new functions; the guard refuses callable public-schema definers.
    await target.query('create function public.comm_p0_definer_probe() returns integer language sql security definer as $$ select 1 $$');
    const shadowed = await getRuntimePool().connect();
    try {
      await shadowed.query("begin");
      await shadowed.query('create temp table pg_proc (oid oid,pronamespace oid,prosecdef boolean) on commit drop');
      await assert.rejects(assertRestrictedRuntimeRole(shadowed), /TENANT_RUNTIME_ROLE_UNSAFE/, "A temporary catalog shadow must not hide callable definers");
    } finally { await shadowed.query("rollback"); shadowed.release(); }
    await assert.rejects(withRestrictedTenantTransaction(a, async () => assert.fail("Application work must not run")), /TENANT_RUNTIME_ROLE_UNSAFE/);
    await target.query('revoke all on function public.comm_p0_definer_probe() from public');
    await withRestrictedTenantTransaction(a, async tx => assert.equal((await tx.query('select 1 as n')).rows[0].n, 1));
    await target.query(`grant execute on function public.comm_p0_definer_probe() to "${group}"`);
    await assert.rejects(withRestrictedTenantTransaction(a, async () => assert.fail("Inherited definer EXECUTE must be refused")), /TENANT_RUNTIME_ROLE_UNSAFE/);
    await target.query(`revoke execute on function public.comm_p0_definer_probe() from "${group}"`);
    await target.query('drop function public.comm_p0_definer_probe()');
    await withRestrictedTenantTransaction(b, async tx => assert.equal((await tx.query('select 1 as n')).rows[0].n, 1));

    const smoke = spawnSync(process.execPath, ["--import", "tsx", "scripts/lead-statuses-smoke.ts"], { env: { ...process.env, NODE_ENV: "test", ENFORCE_TENANT_RLS: "false", TENANT_DATABASE_URL: "", REDIS_URL: "", JWT_SECRET: "local-p0-function-fixture-only-0123456789" }, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 });
    if (smoke.status !== 0) throw new Error(`Generated lead-status smoke failed: ${smoke.error?.message ?? smoke.stderr.slice(-1500)}`);
    console.log(smoke.stdout.trim());
    console.log("PASS: B06 nine invoker functions/fixed paths, owner-only legacy ACLs, own/foreign/null denial, controlled regrant RLS, direct/inherited/grant-chain cleanup, unchanged ownership/defaults, category normalization/fallback/owner/temp compatibility and unspoofable callable-definer guard. No production credential transition certified.");
  } finally {
    await target.query("reset role");
    await target.query("rollback");
    await target.query('drop function if exists public.comm_p0_definer_probe()');
    await reapply();
    for (const event of events) await target.query(`delete from "${event.table}" where id=any($1::text[])`, [[event.own, event.foreign]]);
    await target.query('delete from "LeadStatusDefinition" where id=any($1::text[])', [categoryIds]);
    if (delegateCreated) await target.query(`drop role "${delegate}"`);
    if (groupCreated) {
      await target.query(`revoke "${group}" from "${runtimeRole}"`);
      await target.query(`revoke usage on schema public from "${group}"`);
      await target.query(`drop role "${group}"`);
    }
    process.env.ENFORCE_TENANT_RLS = originalFlag;
  }
}
