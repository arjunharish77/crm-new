// Generated PostgreSQL fixture only. No provider, browser, running server or ordinary database.
// B21: platform-wide audit trail. A platform admin normally has no workspace, so every audit row
// it wrote into the tenant-only "AuditLog" either failed or was dropped. The audit probe records
// each unmet expectation as a finding; the default (strict) harness fails on any of them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { signAuthToken } from "../../src/lib/server/auth";
import { setTenantStatusForPlatformAdmin, impersonateTenantUser } from "../../src/lib/server/admin";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject };
type RouteModule = { GET: (request: Request) => Promise<Response> };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 120);

export async function auditPlatformAudit({ target, runtimeRole, a }: Input, strict = false) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const issues: string[] = [];
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const adminId = randomUUID(), roleId = randomUUID(), membership = randomUUID();
  const sessionIds: string[] = [];
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: "B21-probe" }, work);
  const bearer = async (subject: { id: string; tenantId: string | null }) => {
    const sid = randomUUID(); sessionIds.push(sid);
    await target.query('insert into "UserSession" (id,"userId","tenantId","expiresAt") values ($1,$2,$3,now()+interval \'1 hour\')', [sid, subject.id, subject.tenantId]);
    return signAuthToken({ sub: subject.id, tenantId: subject.tenantId, email: `${subject.id}@test.invalid`, sid });
  };
  const tableExists = async () => !!(await one(`select to_regclass('public."PlatformAuditLog"') t`)).t;
  const platformRows = async (action: string, tenantId: string) => (await tableExists())
    ? (await target.query('select * from "PlatformAuditLog" where action=$1 and "targetTenantId"=$2 and "actorUserId"=$3 order by "occurredAt"', [action, tenantId, adminId])).rows
    : [];
  const policyBefore = await one('select id,"enforceIpRestrictions","allowedIpRanges","blockedIpRanges","ipRestrictionsApplyToPartners" from "SecurityPolicy" where "tenantId"=$1', [a.tenantId]);
  try {
    // Fixture-only grants: the probe measures audit behaviour, not a missing table grant.
    await target.query(`grant select, insert, update on "SecurityPolicy", "Tenant", "UserSession", "AuditLog" to "${runtimeRole}"`);
    await target.query('insert into "Role" (id,name,permissions,"updatedAt") values ($1,\'Generated B21 platform\',\'{}\',now())', [roleId]);
    await target.query('insert into "User" (id,email,name,password,"roleId","mfaEnabled","updatedAt") values ($1,$2,\'Generated B21 platform\',\'not-a-login-password\',$3,true,now())', [adminId, `${adminId}@test.invalid`, roleId]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"canImpersonate","updatedAt") values ($1,$2,\'{}\',true,now())', [membership, adminId]);
    const token = await bearer({ id: adminId, tenantId: null });
    const { PUT: networksPut } = await import("../../src/app/api/platform-admin/security/policy/[tenantId]/networks/route");
    const { GET: tenantAuditGet } = await import("../../src/app/api/audit-logs/route");
    const platformReader = await import("../../src/app/api/platform-admin/audit/route" as string).catch(() => null) as RouteModule | null;

    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const mode = enforcement === "true" ? "restricted" : "legacy";

      // 1. Suspend and reactivate a workspace as a platform admin with no workspace of its own.
      for (const status of ["SUSPENDED", "ACTIVE"] as const) {
        const action = status === "SUSPENDED" ? "TENANT_SUSPENDED" : "TENANT_REACTIVATED";
        const before = (await platformRows(action, a.tenantId)).length;
        let failure: string | null = null;
        try { await empty(() => setTenantStatusForPlatformAdmin({ id: adminId }, a.tenantId, status, { reason: "Generated B21 probe" })); } catch (error) { failure = message(error); }
        const saved = (await one('select status from "Tenant" where id=$1', [a.tenantId])).status;
        if (failure) issues.push(`${mode}: ${status === "SUSPENDED" ? "suspending" : "reactivating"} a workspace failed with ${failure}${saved === status ? `, after the workspace was already saved as ${saved}` : ""} (the route answers 500).`);
        else if ((await platformRows(action, a.tenantId)).length !== before + 1) issues.push(`${mode}: ${action} succeeded but wrote no platform audit row.`);
        if (!failure && saved !== status) issues.push(`${mode}: ${action} reported success but the workspace is ${saved}.`);
        const copy = await one(`select count(*)::int n from "AuditLog" where "tenantId"=$1 and action=$2 and "userId"=$3`, [a.tenantId, action, adminId]);
        if (!copy.n) issues.push(`${mode}: the workspace's own audit log has no ${action} entry for the platform admin.`);
      }
      await target.query('update "Tenant" set status=\'ACTIVE\',"suspendedAt"=null where id=$1', [a.tenantId]);

      // 2. Workspace sign-in networks, through the real handler.
      const response = await empty(() => networksPut(new Request(`http://localhost/api/platform-admin/security/policy/${a.tenantId}/networks`, {
        method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ enforceIpRestrictions: false, allowedIpRanges: [`203.0.113.${mode === "legacy" ? 1 : 2}`], blockedIpRanges: [] }),
      }), { params: Promise.resolve({ tenantId: a.tenantId }) }));
      const ranges = JSON.stringify((await one('select "allowedIpRanges" from "SecurityPolicy" where "tenantId"=$1', [a.tenantId]))?.allowedIpRanges ?? null);
      const savedNetworks = ranges.includes(`203.0.113.${mode === "legacy" ? 1 : 2}/32`);
      if (response.status !== 200) issues.push(`${mode}: saving a workspace's sign-in networks as a platform admin answered ${response.status}${savedNetworks ? " although the networks were saved" : ""}.`);
      else if ((await platformRows("SIGN_IN_NETWORKS_CHANGED", a.tenantId)).length === 0) issues.push(`${mode}: sign-in networks saved but no platform audit row was written.`);

      // 3. Impersonation start: the tenant copy used to be dropped silently.
      const copies = async () => Number((await one(`select count(*) n from "AuditLog" where "tenantId"=$1 and action='IMPERSONATE' and "entityId"=$2 and diff->>'platformAdminUserId'=$3`, [a.tenantId, a.id, adminId])).n);
      const priorCopies = await copies();
      try {
        await empty(() => impersonateTenantUser(adminId, a.tenantId, a.id, "Generated B21 probe"));
        if (await copies() === priorCopies) issues.push(`${mode}: impersonation started but its entry in the workspace's audit log was dropped.`);
        if ((await platformRows("IMPERSONATION_STARTED", a.tenantId)).length === 0) issues.push(`${mode}: impersonation started with no platform audit row.`);
      } catch (error) { issues.push(`${mode}: impersonation start failed with ${message(error)}.`); }
      await target.query('update "UserSession" set "revokedAt"=now() where "userId"=$1 and "isImpersonation" and "revokedAt" is null', [a.id]);

      // 4. The platform admin audit page: it read the tenant-only log with a null tenant.
      const legacyPage = await empty(() => tenantAuditGet(new Request("http://localhost/api/audit-logs?limit=50", { headers: { authorization: `Bearer ${token}` } })));
      const pageRows = legacyPage.status === 200 ? (await legacyPage.json()).data?.length ?? 0 : -1;
      const tenantRows = Number((await one('select count(*) n from "AuditLog"')).n);
      if (!platformReader) {
        issues.push(`${mode}: there is no platform audit reader; the platform admin page reads /api/audit-logs, which returned ${pageRows} rows while the audit table holds ${tenantRows} rows.`);
      } else {
        const read = await empty(() => platformReader.GET(new Request(`http://localhost/api/platform-admin/audit?targetTenantId=${a.tenantId}&limit=100`, { headers: { authorization: `Bearer ${token}` } })));
        const rows = read.status === 200 ? (await read.json()).data as { action: string }[] : [];
        if (!rows.some(row => row.action === "TENANT_SUSPENDED")) issues.push(`${mode}: the platform audit reader (${read.status}) does not show the workspace suspension.`);
      }
    }

    // 5. The table must exist and be append-only in the database, not only in TypeScript.
    if (!(await tableExists())) {
      issues.push("No platform-wide audit table exists: null-tenant platform actions, sign-ins and global settings have nowhere durable to be recorded.");
    } else {
      const owner = (await one(`select r.rolname from pg_roles r where r.rolname like 'comm_p0_owner_%' and has_table_privilege(r.oid, 'public."PlatformAuditLog"', 'UPDATE')`))?.rolname;
      if (owner) issues.push("The migration runner left UPDATE on the platform audit table to the application role.");
      const blocked = await target.query('update "PlatformAuditLog" set reason=reason where false or true').then(() => false, (error: Error) => /PLATFORM_AUDIT_APPEND_ONLY/.test(error.message));
      if (!blocked) issues.push("Updating a platform audit row is not refused by the database.");
    }
  } finally {
    await target.query("rollback").catch(() => undefined);
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
    await target.query('update "Tenant" set status=\'ACTIVE\',"suspendedAt"=null where id=$1', [a.tenantId]);
    if (policyBefore) {
      await target.query('update "SecurityPolicy" set "enforceIpRestrictions"=$2,"allowedIpRanges"=$3,"blockedIpRanges"=$4,"ipRestrictionsApplyToPartners"=$5 where id=$1',
        [policyBefore.id, policyBefore.enforceIpRestrictions, policyBefore.allowedIpRanges === null ? null : JSON.stringify(policyBefore.allowedIpRanges), policyBefore.blockedIpRanges === null ? null : JSON.stringify(policyBefore.blockedIpRanges), policyBefore.ipRestrictionsApplyToPartners]);
    } else await target.query('delete from "SecurityPolicy" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "UserSession" where id=any($1::text[]) or ("userId"=$2 and "isImpersonation")', [sessionIds, a.id]);
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "AuditLog" where "userId"=$1', [adminId]);
    await target.query('delete from "User" where id=$1', [adminId]).catch(() => undefined);
    await target.query('delete from "Role" where id=$1', [roleId]).catch(() => undefined);
  }
  if (strict) {
    assert.deepEqual(issues, [], `B21 platform audit:\n- ${issues.join("\n- ")}`);
  }
  return issues.length
    ? { passed: [] as string[], findings: [{ id: "B21", boundary: "Platform-wide audit trail for null-tenant platform actions", observed: issues.join(" ") }] }
    : { passed: ["B21 platform actions by a null-tenant admin commit with an append-only platform audit row and a correctly attributed workspace copy in both runtime modes; the platform reader shows them."], findings: [] };
}

// Default harness: the audit probe must report nothing, then the full B21 contract runs.
export async function checkPlatformAudit(input: Input) {
  await auditPlatformAudit(input, true);
  await strictPlatformAudit(input);
}

const code = (error: unknown) => (error as { code?: string; cause?: { error?: { code?: string } } })?.code ?? (error as { cause?: { error?: { code?: string } } })?.cause?.error?.code;
async function rejectsWith(work: () => Promise<unknown>, pattern: RegExp | string, label: string) {
  try { await work(); } catch (error) {
    const text = `${message(error)} ${code(error) ?? ""}`;
    if (typeof pattern === "string" ? code(error) === pattern || text.includes(pattern) : pattern.test(text)) return;
    throw new Error(`${label}: unexpected error ${text}`);
  }
  throw new Error(`${label}: expected a refusal, but it succeeded`);
}

async function strictPlatformAudit({ target, runtimeRole, a, b }: Input) {
  const { withPlatformAdminTransaction, writePlatformAuditRow, writePlatformAuditStandalone } = await import("../../src/lib/server/platform-audit");
  const { withRestrictedTenantTransaction, withTransaction } = await import("../../src/lib/db/transaction");
  const { getPool } = await import("../../src/lib/db/pool");
  const { writeAuditRow } = await import("../../src/lib/server/audit-write");
  const { setTenantModuleStatus } = await import("../../src/lib/server/module-entitlements");
  const { changeOwnPassword } = await import("../../src/lib/server/password-policy");
  const { issueSessionForUser } = await import("../../src/lib/server/login-flow");
  const { updatePlatformSecuritySettings } = await import("../../src/lib/server/privileged-actions");
  const { updateSecurityPolicy } = await import("../../src/lib/server/security-policy");
  const { markImpersonationSessionReviewed } = await import("../../src/lib/server/sessions");
  const { changeTenantEnvironment, upsertTenantMaintenanceBanner } = await import("../../src/lib/server/admin");
  const { saveModuleBundle } = await import("../../src/lib/server/module-access");
  const { updateDataRetentionPolicyForTenantId } = await import("../../src/lib/server/retention");
  const { GET: readerGet } = await import("../../src/app/api/platform-admin/audit/route");
  const bcrypt = (await import("bcryptjs")).default;

  const flag = process.env.ENFORCE_TENANT_RLS;
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const ownerRole = (await one("select current_user u")).u as string;
  const appOwner = (await one("select rolname from pg_roles where rolname like 'comm_p0_owner_%' order by rolname limit 1"))?.rolname as string;
  assert.match(appOwner, /^comm_p0_owner_[a-f0-9]+$/);
  const adminId = randomUUID(), roleId = randomUUID(), membership = randomUUID(), tempUser = randomUUID();
  const oldPassword = `Generated-B21-Old-Aa9!${randomUUID()}`;
  let currentPassword = oldPassword;
  const bundleKey = `B21_FIXTURE_${randomUUID().slice(0, 8).toUpperCase()}`;
  const marker = `b21-${randomUUID()}`;
  const sessionIds: string[] = [];
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: "B21-strict" }, work);
  const admin = { id: adminId, tenantId: null as string | null, isPlatformAdmin: true };
  const rows = async (where: string, args: unknown[] = []) => (await target.query(`select * from "PlatformAuditLog" where ${where} order by "occurredAt", id`, args)).rows;
  const count = async (where: string, args: unknown[] = []) => Number((await one(`select count(*) n from "PlatformAuditLog" where ${where}`, args)).n);
  const bearer = async (subject: { id: string; tenantId: string | null }) => {
    const sid = randomUUID(); sessionIds.push(sid);
    await target.query('insert into "UserSession" (id,"userId","tenantId","expiresAt") values ($1,$2,$3,now()+interval \'1 hour\')', [sid, subject.id, subject.tenantId]);
    return signAuthToken({ sub: subject.id, tenantId: subject.tenantId, email: `${subject.id}@test.invalid`, sid });
  };
  const read = async (token: string, query: string) => empty(() => readerGet(new Request(`http://localhost/api/platform-admin/audit?${query}`, { headers: { authorization: `Bearer ${token}` } })));
  const snapshot = {
    env: (await one('select environment from "Tenant" where id=$1', [a.tenantId])).environment,
    retention: (await target.query('select id from "DataRetentionPolicy" where "tenantId"=$1', [a.tenantId])).rowCount,
    config: (await target.query('select id from "TenantConfig" where "tenantId"=$1', [a.tenantId])).rowCount,
    platformSettings: (await target.query(`select "privilegedActionApprovalRequired" from "PlatformSecuritySettings" where id='singleton'`)).rows[0] ?? null,
    globalPolicy: (await target.query('select id,"maxLoginAttempts" from "SecurityPolicy" where "tenantId" is null')).rows[0] ?? null,
  };
  const failTrigger = `create function comm_p0_b21_fail() returns trigger language plpgsql as $$ begin raise exception 'injected B21 audit failure'; end $$;
    create trigger comm_p0_b21_fail before insert on "PlatformAuditLog" for each row execute function comm_p0_b21_fail()`;
  const dropFail = () => target.query('drop trigger if exists comm_p0_b21_fail on "PlatformAuditLog"; drop function if exists comm_p0_b21_fail()');
  const clearModules = async () => {
    for (const table of ["ModulePausedItem", "TenantModuleAuditLog", "TenantModuleEntitlement"]) await target.query(`delete from "${table}" where "tenantId"=any($1::text[])`, [[a.tenantId, b.tenantId]]);
  };

  try {
    await target.query(`grant select,insert,update,delete on "TenantModuleEntitlement","TenantModuleAuditLog","ModulePausedItem","TenantFeature","AutomationV2" to "${runtimeRole}"`);
    await target.query(`grant select on "PlatformModule","Tenant","ModuleBundle" to "${runtimeRole}"`);
    await target.query('insert into "Role" (id,name,permissions,"updatedAt") values ($1,\'Generated B21 strict\',\'{}\',now())', [roleId]);
    await target.query('insert into "User" (id,email,name,password,"roleId","mfaEnabled","passwordChangedAt","updatedAt") values ($1,$2,\'Generated B21 strict\',$3,$4,true,now(),now())',
      [adminId, `${adminId}@test.invalid`, await bcrypt.hash(oldPassword, 4), roleId]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"canImpersonate","updatedAt") values ($1,$2,\'{}\',true,now())', [membership, adminId]);
    // A password change below revokes the admin's sessions, so each section signs in afresh.
    const freshToken = () => bearer({ id: adminId, tenantId: null });

    // 1. Membership trigger: direct SQL insert / relevant update / no-op update / delete.
    await target.query('insert into "User" (id,email,name,password,"roleId","updatedAt") values ($1,$2,\'Generated B21 temp\',\'not-a-login-password\',$3,now())', [tempUser, `${tempUser}@test.invalid`, roleId]);
    const tempMembership = randomUUID();
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{"tenants":true}\',now())', [tempMembership, tempUser]);
    await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [tempMembership]);
    await target.query('update "PlatformAdmin" set "updatedAt"=now() where id=$1', [tempMembership]);
    await target.query("begin");
    await target.query("select set_config('app.audit_actor_type','BOOTSTRAP',true), set_config('app.user_id',$1,true)", [adminId]);
    await target.query('delete from "PlatformAdmin" where id=$1', [tempMembership]);
    await target.query("commit");
    const membershipRows = await rows(`action='PLATFORM_ADMIN_MEMBERSHIP_CHANGED' and "targetId"=$1`, [tempMembership]);
    assert.deepEqual(membershipRows.map(row => [row.metadata.operation, row.actorType, row.channel, row.actorLabel, row.actorUserId]), [
      ["INSERT", "DATABASE", "SQL", ownerRole, null], ["UPDATE", "DATABASE", "SQL", ownerRole, null], ["DELETE", "DATABASE", "SQL", ownerRole, null],
    ], "Direct SQL membership changes are DATABASE rows; a forged BOOTSTRAP claim for another user is ignored; no-op updates are skipped");
    assert.equal(membershipRows[1].before.isActive, true); assert.equal(membershipRows[1].after.isActive, false);

    // 2. Database-enforced append-only, insert stamps, runner revoke.
    const forged = randomUUID();
    await target.query(`insert into "PlatformAuditLog" (id,"occurredAt","actorType",channel,action,"targetType","dbRole") values ($1,'2000-01-01','SYSTEM','SQL','B21_FIXTURE_ROW','TENANT','forged-role')`, [forged]);
    const stamped = await one('select "occurredAt" > now() - interval \'5 minutes\' as fresh, "dbRole" from "PlatformAuditLog" where id=$1', [forged]);
    assert.equal(stamped.fresh, true, "occurredAt must ignore a supplied value"); assert.equal(stamped.dbRole, ownerRole, "dbRole must be the inserting role");
    for (const statement of [`update "PlatformAuditLog" set reason='x' where id='${forged}'`, `delete from "PlatformAuditLog" where id='${forged}'`, 'truncate "PlatformAuditLog"']) {
      await rejectsWith(() => target.query(statement), /PLATFORM_AUDIT_APPEND_ONLY/, `superuser ${statement.split(" ")[0]}`);
      await target.query("begin"); await target.query("set local session_replication_role = replica");
      await rejectsWith(() => target.query(statement), /PLATFORM_AUDIT_APPEND_ONLY/, `replica-mode ${statement.split(" ")[0]}`);
      await target.query("rollback");
    }
    const privileges = await one(`select has_table_privilege($1,'"PlatformAuditLog"','UPDATE') u, has_table_privilege($1,'"PlatformAuditLog"','DELETE') d, has_table_privilege($1,'"PlatformAuditLog"','TRUNCATE') t,
      has_table_privilege($1,'"PlatformAuditLog"','INSERT') i, has_table_privilege($1,'"PlatformAuditLog"','SELECT') s,
      has_table_privilege($2,'"PlatformAuditLog"','INSERT') ri, has_table_privilege($2,'"PlatformAuditLog"','SELECT') rs, has_table_privilege($2,'"PlatformAuditLog"','UPDATE') ru`, [appOwner, runtimeRole]);
    assert.deepEqual(privileges, { u: false, d: false, t: false, i: true, s: true, ri: true, rs: false, ru: false }, "Runner revoke and restricted INSERT-only grant");
    await target.query("begin"); await target.query(`set local role "${appOwner}"`);
    await rejectsWith(() => target.query(`update "PlatformAuditLog" set reason='x' where id=$1`, [forged]), /permission denied/, "app role update");
    await target.query("rollback");
    const definers = await one(`select count(*)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in ('platform_audit_stamp','platform_audit_append_only','platform_admin_membership_audit') and (p.prosecdef or has_function_privilege($1,p.oid,'EXECUTE'))`, [runtimeRole]);
    assert.equal(definers.n, 0, "B21 functions are invoker-only and not executable by the runtime role");

    // 3. Restricted runtime role: INSERT only, own target workspace, platform-admin rows only.
    process.env.ENFORCE_TENANT_RLS = "true";
    const rawInsert = (tx: { query: (sql: string, args: unknown[]) => Promise<unknown> }, tenant: string | null, actorType = "PLATFORM_ADMIN") =>
      tx.query(`insert into "PlatformAuditLog" (id,"actorType","actorUserId",channel,action,"targetType","targetTenantId") values ($1,$2,$3,'HTTP','B21_FIXTURE_ROW','TENANT',$4)`, [randomUUID(), actorType, actorType === "PLATFORM_ADMIN" ? adminId : null, tenant]);
    await withRestrictedTenantTransaction(a, async tx => { await rawInsert(tx, a.tenantId); });
    assert.equal((await one(`select "dbRole" from "PlatformAuditLog" where action='B21_FIXTURE_ROW' and "targetTenantId"=$1`, [a.tenantId])).dbRole, runtimeRole);
    for (const [label, work] of [
      ["select", (tx: any) => tx.query('select id from "PlatformAuditLog" limit 1')],
      ["foreign workspace", (tx: any) => rawInsert(tx, b.tenantId)],
      ["no workspace", (tx: any) => rawInsert(tx, null)],
      ["non-admin actor", (tx: any) => rawInsert(tx, a.tenantId, "SYSTEM")],
      ["update", (tx: any) => tx.query(`update "PlatformAuditLog" set reason='x'`)],
      ["delete", (tx: any) => tx.query('delete from "PlatformAuditLog"')],
      ["truncate", (tx: any) => tx.query('truncate "PlatformAuditLog"')],
    ] as const) await rejectsWith(() => withRestrictedTenantTransaction(a, work as (tx: unknown) => Promise<unknown>), "42501", `restricted ${label}`);
    await rejectsWith(() => withTransaction(null, tx => rawInsert(tx, a.tenantId)), "42501", "restricted blank workspace");

    // 4. Writer refusals: registry, reason, size, forged actors, client scope.
    const entry = (overrides: Record<string, unknown> = {}) => ({ actor: { kind: "PLATFORM_ADMIN" as const, userId: adminId }, action: "RETENTION_ENFORCED", target: { type: "DATA_RETENTION_RUN" }, channel: "HTTP" as const, metadata: { marker }, ...overrides });
    await rejectsWith(() => writePlatformAuditStandalone(entry({ action: "NOT_A_REGISTERED_ACTION" }) as never), "PLATFORM_AUDIT_ACTION_UNKNOWN", "unknown action");
    await rejectsWith(() => writePlatformAuditStandalone(entry({ action: "TENANT_SUSPENDED", target: { type: "TENANT", id: a.tenantId, tenantId: a.tenantId } }) as never), "PLATFORM_AUDIT_REASON_REQUIRED", "missing reason");
    await rejectsWith(() => writePlatformAuditStandalone(entry({ action: "SIGN_IN_NETWORKS_CHANGED", target: { type: "TENANT", id: a.tenantId, tenantId: a.tenantId }, after: { allowedIpRanges: Array.from({ length: 200 }, () => "x".repeat(120)) } }) as never), "PLATFORM_AUDIT_SNAPSHOT_TOO_LARGE", "oversize snapshot");
    await rejectsWith(() => writePlatformAuditStandalone(entry({ actor: { kind: "SYSTEM", job: "made-up-job" }, action: "TENANT_CREATED", target: { type: "TENANT", id: a.tenantId, tenantId: a.tenantId } }) as never), "PLATFORM_AUDIT_ACTOR_NOT_ALLOWED", "unknown job");
    await rejectsWith(() => writePlatformAuditStandalone(entry({ actor: { kind: "USER", userId: a.id }, action: "PLATFORM_SIGN_IN", target: { type: "USER", id: a.id } }) as never), "FORBIDDEN", "workspace user as platform account");
    for (const [label, forgedActor, change, undo] of [
      ["random id", randomUUID(), null, null],
      ["workspace user", a.id, null, null],
      ["revoked membership", adminId, 'update "PlatformAdmin" set "isActive"=false where id=$1', 'update "PlatformAdmin" set "isActive"=true where id=$1'],
      ["inactive user", adminId, 'update "User" set status=\'INACTIVE\' where id=(select "userId" from "PlatformAdmin" where id=$1)', 'update "User" set status=\'ACTIVE\' where id=(select "userId" from "PlatformAdmin" where id=$1)'],
      ["deleted user", adminId, 'update "User" set "deletedAt"=now() where id=(select "userId" from "PlatformAdmin" where id=$1)', 'update "User" set "deletedAt"=null where id=(select "userId" from "PlatformAdmin" where id=$1)'],
    ] as const) {
      if (change) await target.query(change, [membership]);
      try {
        for (const enforcement of ["false", "true"]) {
          process.env.ENFORCE_TENANT_RLS = enforcement;
          await rejectsWith(() => writePlatformAuditStandalone(entry({ actor: { kind: "PLATFORM_ADMIN", userId: forgedActor } }) as never), "FORBIDDEN", `forged actor (${label})`);
          await rejectsWith(() => empty(() => setTenantStatusForPlatformAdmin({ id: forgedActor }, a.tenantId, "SUSPENDED", { reason: "forged" })), "FORBIDDEN", `forged suspend (${label})`);
        }
      } finally { if (undo) await target.query(undo, [membership]); }
    }
    assert.equal((await one('select status from "Tenant" where id=$1', [a.tenantId])).status, "ACTIVE");
    await rejectsWith(() => writeAuditRow({ id: a.id, tenantId: b.tenantId, isPlatformAdmin: true }, { action: "UPDATE", entityType: "TENANT", entityId: b.tenantId }), "FORBIDDEN", "isPlatformAdmin flag alone");
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      await rejectsWith(() => withRestrictedTenantTransaction(a, tx => writePlatformAuditRow(tx, entry({ action: "PLATFORM_SECURITY_SETTINGS_CHANGED", target: { type: "PLATFORM_SETTINGS", id: "singleton" } }) as never)), "PLATFORM_AUDIT_SCOPE_INVALID", "global action on a workspace client");
      await rejectsWith(() => withRestrictedTenantTransaction(a, tx => writePlatformAuditRow(tx, entry({ action: "TENANT_ENVIRONMENT_CHANGED", target: { type: "TENANT", id: b.tenantId, tenantId: b.tenantId } }) as never)), "PLATFORM_AUDIT_SCOPE_INVALID", "foreign target on a workspace client");
      await rejectsWith(() => withPlatformAdminTransaction(admin, { tenantId: a.tenantId }, tx => writePlatformAuditRow(tx, entry({ action: "TENANT_ENVIRONMENT_CHANGED", target: { type: "TENANT", id: b.tenantId, tenantId: b.tenantId } }) as never)), "PLATFORM_AUDIT_SCOPE_INVALID", "foreign target on a scoped owner client");
    }
    assert.equal(await count('metadata->>\'marker\'=$1', [marker]), 0, "No refused write may leave a row");

    // 5. Redaction: secrets and unlisted fields never reach the table.
    const secretValues = ["pw-plain-B21", "$2b$10$hash-B21", "reset-token-B21", "mfa-secret-B21", "api-secret-B21", "unknown-B21", "nested-key-B21"]; // gitleaks:allow (made-up fixture value, no real secret)
    const redactedId = await writePlatformAuditStandalone({
      actor: { kind: "PLATFORM_ADMIN", userId: adminId }, action: "SECURITY_POLICY_CHANGED", target: { type: "GLOBAL_SECURITY_POLICY", id: "redaction" },
      before: { minPasswordLength: 8, mfaEnforcementMode: "OPTIONAL", password: secretValues[0], passwordHash: secretValues[1], resetToken: secretValues[2], mfaSecret: secretValues[3], apiSecret: secretValues[4], unknownField: secretValues[5] },
      after: { minPasswordLength: 12, mfaEnforcementMode: "REQUIRED_ALL", password: secretValues[0] },
      metadata: { marker: `${marker}-redaction`, token: secretValues[2], nested: { secretKey: secretValues[6], kept: 1 } }, channel: "HTTP",
    });
    const redacted = await one('select before,after,metadata,row_to_json(p)::text as raw from "PlatformAuditLog" p where id=$1', [redactedId]);
    assert.deepEqual(redacted.before, { minPasswordLength: 8, mfaEnforcementMode: "OPTIONAL" });
    assert.deepEqual(redacted.after, { minPasswordLength: 12, mfaEnforcementMode: "REQUIRED_ALL" });
    assert.deepEqual(redacted.metadata, { marker: `${marker}-redaction`, nested: { kept: 1 } });
    for (const value of secretValues) assert.ok(!redacted.raw.includes(value), "a secret value reached the platform audit");

    // 6. Positive callers, both runtime modes.
    const moduleKey = "AI_COPILOT";
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const mode = enforcement === "true" ? "restricted" : "legacy";
      const since = (await one("select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') t")).t as string;
      const mine = async (action: string) => rows(`action=$1 and "actorUserId"=$2 and "occurredAt">=$3`, [action, adminId, since]);

      // Suspend/reactivate: platform row and linked, correctly attributed workspace copy.
      await empty(() => setTenantStatusForPlatformAdmin(admin, a.tenantId, "SUSPENDED", { reason: `Generated B21 ${mode}` }));
      const [suspended] = await mine("TENANT_SUSPENDED");
      assert.ok(suspended, `${mode}: TENANT_SUSPENDED row`);
      assert.deepEqual([suspended.actorType, suspended.actorPlatformAdminId, suspended.targetTenantId, suspended.reason, suspended.channel, suspended.dbRole, suspended.requestId, suspended.outcome],
        ["PLATFORM_ADMIN", membership, a.tenantId, `Generated B21 ${mode}`, "HTTP", ownerRole, "B21-strict", "SUCCEEDED"]);
      assert.deepEqual([suspended.before, suspended.after], [{ status: "ACTIVE" }, { status: "SUSPENDED" }]);
      const copy = await one(`select "userId",metadata from "AuditLog" where "tenantId"=$1 and action='TENANT_SUSPENDED' order by "createdAt" desc limit 1`, [a.tenantId]);
      assert.equal(copy.userId, adminId); assert.equal(copy.metadata.platformAuditId, suspended.id);
      await empty(() => setTenantStatusForPlatformAdmin(admin, a.tenantId, "ACTIVE", {}));
      assert.equal((await mine("TENANT_REACTIVATED")).length, 1);

      // Module change through the restricted target client: the RLS insert path stamps the runtime role.
      await empty(() => setTenantModuleStatus(admin as never, a.tenantId, moduleKey, "TRIAL", "Generated B21", { trialEndsAt: new Date(Date.now() + 86400000).toISOString() }));
      const [moduleRow] = await mine("TENANT_MODULE_CHANGED");
      assert.equal(moduleRow?.dbRole, mode === "restricted" ? runtimeRole : ownerRole, `${mode}: module row role`);
      assert.equal(moduleRow.after.status, "TRIAL"); assert.equal(moduleRow.reason, "Generated B21");

      // Impersonation start and review.
      const started = await empty(() => impersonateTenantUser(adminId, a.tenantId, a.id, `Generated B21 ${mode}`));
      const [impersonation] = await mine("IMPERSONATION_STARTED");
      assert.equal(impersonation?.after.userId, a.id);
      const sessionId = impersonation.after.sessionId as string;
      assert.ok(started.token && sessionId);
      await empty(() => markImpersonationSessionReviewed(sessionId, adminId, "Generated B21 review"));
      assert.equal((await mine("IMPERSONATION_REVIEWED"))[0]?.targetTenantId, a.tenantId);
      await target.query('update "UserSession" set "revokedAt"=now() where id=$1', [sessionId]);

      // Settings and per-workspace configuration.
      await empty(() => updatePlatformSecuritySettings(admin, mode === "legacy"));
      const [settings] = await mine("PLATFORM_SECURITY_SETTINGS_CHANGED");
      assert.deepEqual(settings?.after, { privilegedActionApprovalRequired: mode === "legacy" });
      await empty(() => updatePlatformSecuritySettings(admin, false));
      await empty(() => updateSecurityPolicy("global", { maxLoginAttempts: mode === "legacy" ? 7 : 8 }, admin));
      const [globalPolicy] = await mine("SECURITY_POLICY_CHANGED");
      assert.equal(globalPolicy?.after.maxLoginAttempts, mode === "legacy" ? 7 : 8); assert.equal(globalPolicy.targetTenantId, null);
      await empty(() => changeTenantEnvironment(a.tenantId, mode === "legacy" ? "SANDBOX" : "TEST", admin));
      assert.equal((await mine("TENANT_ENVIRONMENT_CHANGED"))[0]?.after.environment, mode === "legacy" ? "SANDBOX" : "TEST");
      await empty(() => upsertTenantMaintenanceBanner(a.tenantId, { active: true, message: `B21 ${mode}` }, admin));
      assert.equal((await mine("TENANT_MAINTENANCE_BANNER_CHANGED"))[0]?.after.maintenanceMessage, `B21 ${mode}`);
      await empty(() => updateDataRetentionPolicyForTenantId(a.tenantId, { leadRetentionDays: mode === "legacy" ? 400 : 500 }, admin));
      assert.equal((await mine("RETENTION_POLICY_CHANGED"))[0]?.after.leadRetentionDays, mode === "legacy" ? 400 : 500);
      const core = (await target.query('select key from "PlatformModule" where "isCore" order by key')).rows.map(row => row.key);
      await empty(() => saveModuleBundle(admin as never, bundleKey, { name: `B21 ${mode}`, modules: core }));
      assert.equal((await mine("MODULE_BUNDLE_SAVED"))[0]?.after.name, `B21 ${mode}`);

      // B08: a platform account's own password change, in the private owner transaction.
      const newPassword = `Generated-B21-New-Aa9!${randomUUID()}`;
      await empty(() => changeOwnPassword({ id: adminId, tenantId: null } as never, currentPassword, newPassword));
      currentPassword = newPassword;
      const [password] = await mine("PLATFORM_PASSWORD_CHANGED");
      assert.equal(password?.actorType, "USER"); assert.equal(password.targetId, adminId);

      // Standalone sign-in record for a platform account.
      await empty(() => issueSessionForUser({ id: adminId, email: `${adminId}@test.invalid`, name: "B21", tenantId: null, roleId }, { isPlatformAdmin: true, platformAdminId: membership, userAgent: null, ipAddress: "203.0.113.9" }));
      const [signIn] = await mine("PLATFORM_SIGN_IN");
      assert.equal(signIn?.sourceIp, "203.0.113.9");

      // Workspace sign-in networks (handler) wrote both rows: covered by the audit probe above.
      assert.ok(await count(`action='SIGN_IN_NETWORKS_CHANGED' and "targetTenantId"=$1`, [a.tenantId]) >= 2);
    }

    // 7. Fault: an audit failure rolls each transactional caller back completely.
    process.env.ENFORCE_TENANT_RLS = "false";
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const fingerprint = async () => JSON.stringify([
        await one('select status,"suspendedAt",environment from "Tenant" where id=$1', [a.tenantId]),
        await one('select "allowedIpRanges" from "SecurityPolicy" where "tenantId"=$1', [a.tenantId]),
        (await target.query('select status,"trialEndsAt" from "TenantModuleEntitlement" where "tenantId"=$1 order by "moduleKey"', [a.tenantId])).rows,
        await one('select count(*)::int n from "UserSession" where "userId"=$1 and "isImpersonation"', [a.id]),
        await one('select count(*)::int n from "AuditLog" where "tenantId"=$1', [a.tenantId]),
        await one('select password from "User" where id=$1', [adminId]),
        (await target.query(`select "privilegedActionApprovalRequired" from "PlatformSecuritySettings" where id='singleton'`)).rows,
        await one('select count(*)::int n from "PlatformAuditLog"'),
      ]);
      const before = await fingerprint();
      const token = await freshToken();
      await target.query(failTrigger);
      try {
        await rejectsWith(() => empty(() => setTenantStatusForPlatformAdmin(admin, a.tenantId, "SUSPENDED", { reason: "fault" })), /injected B21 audit failure/, "suspend fault");
        await rejectsWith(() => empty(() => setTenantModuleStatus(admin as never, a.tenantId, moduleKey, "DISABLED")), /injected B21 audit failure/, "module fault");
        await rejectsWith(() => empty(() => impersonateTenantUser(adminId, a.tenantId, a.id, "fault")), /injected B21 audit failure/, "impersonation fault");
        await rejectsWith(() => empty(() => changeOwnPassword({ id: adminId, tenantId: null } as never, currentPassword, `Generated-B21-Fault-Aa9!${randomUUID()}`)), /injected B21 audit failure/, "password fault");
        await rejectsWith(() => empty(() => updatePlatformSecuritySettings(admin, true)), /injected B21 audit failure/, "settings fault");
        const { PUT: networksPut } = await import("../../src/app/api/platform-admin/security/policy/[tenantId]/networks/route");
        const response = await empty(() => networksPut(new Request(`http://localhost/api/platform-admin/security/policy/${a.tenantId}/networks`, {
          method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ enforceIpRestrictions: false, allowedIpRanges: ["198.51.100.0/24"] }),
        }), { params: Promise.resolve({ tenantId: a.tenantId }) }));
        assert.equal(response.status, 500, "networks fault answers 500");
        // A standalone sign-in record failing never blocks the sign-in; the failure is logged.
        const logged: string[] = []; const original = console.error;
        console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
        try {
          const issued = await empty(() => issueSessionForUser({ id: adminId, email: `${adminId}@test.invalid`, name: "B21", tenantId: null, roleId }, { isPlatformAdmin: true, platformAdminId: membership, userAgent: null, ipAddress: null }));
          assert.ok(issued.accessToken);
        } finally { console.error = original; }
        assert.ok(logged.some(line => line.includes("PLATFORM_AUDIT_WRITE_FAILED") && line.includes("PLATFORM_SIGN_IN")), "sign-in audit failure is logged");
        assert.ok(!logged.some(line => line.includes(adminId)), "the failure log carries no identifiers or values");
      } finally { await dropFail(); }
      await target.query('delete from "UserSession" where "userId"=$1 and "createdAt" > now() - interval \'1 minute\' and not "isImpersonation" and id<>all($2::text[])', [adminId, sessionIds]);
      assert.equal(await fingerprint(), before, `${enforcement}: an audit failure must leave every caller's state unchanged`);
      // A business failure after the audit insert leaves no audit row either.
      await rejectsWith(() => withPlatformAdminTransaction(admin, {}, async tx => {
        await writePlatformAuditRow(tx, entry({ metadata: { marker: `${marker}-after` } }) as never);
        throw new Error("injected business failure after audit");
      }), /injected business failure after audit/, "business failure after audit");
      assert.equal(await count('metadata->>\'marker\'=$1', [`${marker}-after`]), 0);
    }

    // 8. Concurrency and finite pools.
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      // Two workspaces at once: no shared audit lock, one owner connection each (pool max 2).
      await empty(() => Promise.all([a, b].map(subject => setTenantStatusForPlatformAdmin(admin, subject.tenantId, "SUSPENDED", { reason: "concurrent B21" }))));
      await empty(() => Promise.all([a, b].map(subject => setTenantStatusForPlatformAdmin(admin, subject.tenantId, "ACTIVE", {}))));
      // With one owner connection held elsewhere, the audited operation completes on its own.
      const held = await getPool().connect();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          empty(() => setTenantStatusForPlatformAdmin(admin, a.tenantId, "SUSPENDED", { reason: "held pool B21" })),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("audited operation needed a second owner connection")), 10000); }),
        ]);
      } finally { if (timer) clearTimeout(timer); held.release(); }
      await empty(() => setTenantStatusForPlatformAdmin(admin, a.tenantId, "ACTIVE", {}));
    }
    assert.deepEqual((await target.query('select status from "Tenant" where id=any($1::text[])', [[a.tenantId, b.tenantId]])).rows.map(row => row.status), ["ACTIVE", "ACTIVE"]);
    // Membership revoked while the module change waits on the module lock: denied, no SUCCEEDED row.
    process.env.ENFORCE_TENANT_RLS = "true";
    const beforeWaiting = await count(`action='TENANT_MODULE_CHANGED' and "actorUserId"=$1`, [adminId]);
    await target.query("begin");
    await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`tenant-modules:${a.tenantId}`]);
    let finished = false;
    const pending = empty(() => setTenantModuleStatus(admin as never, a.tenantId, moduleKey, "DISABLED")).then(() => { finished = true; return null; }, error => { finished = true; return error; });
    try {
      const deadline = Date.now() + 10000;
      for (;;) {
        await target.query("select pg_stat_clear_snapshot()");
        if ((await one("select exists(select 1 from pg_stat_activity where datname=current_database() and usename=$1 and wait_event='advisory') as waiting", [runtimeRole])).waiting) break;
        assert.ok(!finished && Date.now() < deadline, "the module change must wait on the module lock");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]);
      await target.query("commit");
    } catch (error) { await target.query("rollback"); await pending; throw error; }
    assert.match(String(await pending), /FORBIDDEN/);
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]);
    assert.equal(await count(`action='TENANT_MODULE_CHANGED' and "actorUserId"=$1`, [adminId]), beforeWaiting);

    // 9. Reader: platform admins only, filters, stable keyset pages while rows are added.
    const token = await freshToken();
    const pageMarker = `${marker}-pages`;
    const seeded: string[] = [];
    for (let i = 0; i < 5; i++) seeded.push(await writePlatformAuditStandalone(entry({ metadata: { marker: pageMarker, i } }) as never));
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const response = await read(token, `action=RETENTION_ENFORCED&actorUserId=${adminId}&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(response.status, 200);
      const body = await response.json() as { data: { id: string; actorName: string | null }[]; nextCursor: string | null };
      seen.push(...body.data.map(row => row.id));
      if (page === 0) await writePlatformAuditStandalone(entry({ metadata: { marker: pageMarker, late: true } }) as never);
      if (!body.nextCursor) break;
      cursor = body.nextCursor;
    }
    const inPages = seen.filter(id => seeded.includes(id));
    assert.deepEqual(inPages, [...seeded].reverse(), "every seeded row exactly once, newest first, despite a concurrent insert");
    assert.equal(new Set(seen).size, seen.length, "no row repeated across pages");
    const filtered = await (await read(token, `targetTenantId=${a.tenantId}&action=TENANT_SUSPENDED&outcome=SUCCEEDED&limit=100`)).json() as { data: { action: string; targetTenantId: string; actorName: string; targetTenantName: string }[] };
    assert.ok(filtered.data.length >= 2 && filtered.data.every(row => row.action === "TENANT_SUSPENDED" && row.targetTenantId === a.tenantId));
    assert.equal(filtered.data[0].actorName, "Generated B21 strict"); assert.ok(filtered.data[0].targetTenantName);
    assert.equal((await read(token, "limit=1000")).status, 400); assert.equal((await read(token, "cursor=not-a-cursor")).status, 400); assert.equal((await read(token, "outcome=MAYBE")).status, 400); // gitleaks:allow (made-up fixture value, no real secret)
    assert.equal((await read(await bearer(a), "limit=5")).status, 403, "a workspace user gets 403");
    await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]);
    assert.equal((await read(token, "limit=5")).status, 403, "a revoked platform admin gets 403");
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]);
    console.log("PASS: B21 platform audit — append-only table (update/delete/truncate refused, also in replica mode; runner revoke; stamped time and role), restricted INSERT-only own-workspace RLS, writer registry/reason/size/forged-actor/scope refusals, redaction, membership trigger, real suspend/reactivate/networks/impersonation/review/module/settings/policy/environment/banner/retention/bundle/B08 password/sign-in callers in both modes with linked workspace copies, full rollback on audit failure, no row after a business failure, logged non-blocking sign-in audit, concurrent workspaces, held-pool completion, revoked-while-waiting denial and a platform-only keyset reader. No provider called.");
  } finally {
    await dropFail().catch(() => undefined);
    await target.query("rollback").catch(() => undefined);
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
    await target.query('update "Tenant" set status=\'ACTIVE\',"suspendedAt"=null,environment=$2 where id=$1', [a.tenantId, snapshot.env]);
    await target.query('update "Tenant" set status=\'ACTIVE\',"suspendedAt"=null where id=$1', [b.tenantId]);
    if (!snapshot.retention) await target.query('delete from "DataRetentionPolicy" where "tenantId"=$1', [a.tenantId]);
    if (!snapshot.config) await target.query('delete from "TenantConfig" where "tenantId"=$1', [a.tenantId]);
    if (snapshot.platformSettings) await target.query(`update "PlatformSecuritySettings" set "privilegedActionApprovalRequired"=$1 where id='singleton'`, [snapshot.platformSettings.privilegedActionApprovalRequired]);
    else await target.query(`delete from "PlatformSecuritySettings" where id='singleton'`);
    if (snapshot.globalPolicy) await target.query('update "SecurityPolicy" set "maxLoginAttempts"=$2 where id=$1', [snapshot.globalPolicy.id, snapshot.globalPolicy.maxLoginAttempts]);
    else await target.query('delete from "SecurityPolicy" where "tenantId" is null');
    await target.query('delete from "ModuleBundle" where key=$1', [bundleKey]);
    await clearModules();
    await target.query('delete from "UserSession" where "userId"=any($1::text[]) or ("userId"=$2 and "isImpersonation")', [[adminId, tempUser], a.id]);
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "PasswordHistory" where "userId"=$1', [adminId]);
    await target.query('delete from "AuditLog" where "userId"=$1', [adminId]);
    await target.query('delete from "Notification" where "userId"=any($1::text[])', [[adminId, tempUser]]);
    await target.query('delete from "User" where id=any($1::text[])', [[adminId, tempUser]]);
    await target.query('delete from "Role" where id=$1', [roleId]);
  }
}
