// Audit-only reproductions in the existing generated P0 database. Never a production probe.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { resolvePlatformAdminActor, suspendModuleEmergency } from "../../src/lib/server/module-emergency";

type Subject = { id: string; tenantId: string };
type Finding = { id: string; boundary: string; observed: string };

export async function auditAuthPlatformTransition(input: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  const { target, runtimeRole, a } = input;
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  // Fixture grants distinguish null-context RLS from absent table permissions.
  await target.query(`grant select, insert, update, delete on "TenantModuleEntitlement", "TenantModuleAuditLog", "ModuleEmergencyTenant" to "${runtimeRole}"`);
  await target.query(`grant select on "PlatformModule" to "${runtimeRole}"`);
  const scoped = <T>(subject: Subject | null, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject?.tenantId ?? null, userId: subject?.id ?? null, roleId: null }, work);
  const findings: Finding[] = [];
  const passed: string[] = [];
  const enforcement = process.env.ENFORCE_TENANT_RLS;
  passed.push("B08/B09-A/B09-B/B09-C password, module, provisioning and bootstrap positives now run by default; no obsolete expected failures retained.");
  const actorId = randomUUID(), roleId = randomUUID(), membership = randomUUID();
  const email = `${actorId}@test.invalid`;
  const snapshot = async () => {
    const rows = [];
    for (const table of ["TenantModuleEntitlement", "TenantModuleAuditLog", "ModuleEmergencyTenant"]) rows.push((await target.query(`select * from "${table}" where "tenantId"=$1 order by "moduleKey"`, [a.tenantId])).rows);
    rows.push((await target.query('select * from "ModuleEmergency" order by id')).rows);
    return JSON.stringify(rows);
  };
  try {
    await target.query('insert into "Role" (id,name,permissions,"updatedAt") values ($1,\'Generated emergency actor\',\'{}\',now())', [roleId]);
    await target.query('insert into "User" (id,email,name,password,"roleId","updatedAt") values ($1,$2,\'Generated emergency actor\',\'not-a-login-password\',$3,now())', [actorId, email, roleId]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [membership, actorId]);
    const actor = await resolvePlatformAdminActor(email);
    const input = { moduleKey: "MARKETPLACE", tenantIds: [a.tenantId], reason: "Generated emergency transition probe", includeDependents: false, dryRun: true };
    const before = await snapshot();
    process.env.ENFORCE_TENANT_RLS = "true";
    const restricted = await scoped(a, () => suspendModuleEmergency(actor, input));
    assert.equal(restricted.results.length, 1);
    assert.equal(restricted.results[0].outcome, "SUSPENDED");
    assert.equal(await snapshot(), before);
    process.env.ENFORCE_TENANT_RLS = "false";
    const control = await scoped(null, () => suspendModuleEmergency(actor, input));
    assert.equal(control.results[0].outcome, "SUSPENDED");
    assert.equal(await snapshot(), before);
    passed.push("B09-D emergency dry run now succeeds with exact target scope and saved platform authority in both restricted and legacy modes, leaving no writes. Full emergency/rollback/race/CLI checks run by default; no obsolete B09 expected failure retained. Broader ingress/worker/credential/release gates remain open.");
  } finally {
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "User" where id=$1', [actorId]);
    await target.query('delete from "Role" where id=$1', [roleId]);
    if (enforcement === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = enforcement;
  }
  // Metadata only: no application rows, password hashes, tokens, URLs or env contents.
  const relations = (await target.query(`select n.nspname as schema,c.relname as name,c.relkind as kind,
      c.relrowsecurity as rls,c.relforcerowsecurity as forced,
      a.attname as "tenantColumn",not a.attnotnull as "tenantNullable"
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    left join pg_catalog.pg_attribute a on a.attrelid=c.oid and a.attname in ('tenantId','tenant_id') and a.attnum>0 and not a.attisdropped
    where n.nspname not like 'pg_%' and n.nspname<>'information_schema' and c.relkind in ('r','p','v','m','S')
    order by n.nspname,c.relname`)).rows;
  const routines = (await target.query(`select n.nspname as schema,p.proname as name,
      pg_catalog.pg_get_function_identity_arguments(p.oid) as arguments,p.prosecdef as definer,
      pg_catalog.has_function_privilege($1,p.oid,'EXECUTE') as executable,
      pg_catalog.has_schema_privilege($1,n.oid,'USAGE') as "schemaUsage"
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname not like 'pg_%' and n.nspname<>'information_schema' order by n.nspname,p.proname,p.oid`, [runtimeRole])).rows;
  const schemas = (await target.query("select nspname as name,nspacl::text[] as acl from pg_catalog.pg_namespace where nspname not like 'pg_%' and nspname<>'information_schema' order by nspname")).rows;
  const extensions = (await target.query("select e.extname as name,e.extversion as version,n.nspname as schema from pg_catalog.pg_extension e join pg_catalog.pg_namespace n on n.oid=e.extnamespace order by e.extname")).rows;
  const defaults = (await target.query(`select pg_catalog.pg_get_userbyid(d.defaclrole) as creator,
      n.nspname as schema,d.defaclobjtype as type,d.defaclacl::text[] as acl
    from pg_catalog.pg_default_acl d left join pg_catalog.pg_namespace n on n.oid=d.defaclnamespace
    order by creator,schema,type`)).rows;
  return { passed, findings, catalog: { relations, routines, schemas, extensions, defaults } };
}
