import { auditApiKeyAdministration } from "./api-key-administration-check";
import { auditApiKeyCrud } from "./api-key-crud-check";
import { auditCommunicationProducers } from "./communication-producer-check";
import { auditSystemAutomations } from "./system-automation-check";
import { auditVoiceKnowledge } from "./voice-knowledge-check";
import { auditPlatformAudit } from "./platform-audit-check";
// Used only by the opt-in disposable-database harness. These probes document release blockers;
// they never change the configured development/production database, send through a provider
// or start the CRM app/worker process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { getCurrentUserById, getLoginUserByEmail, updateTenantScopedUser } from "../../src/lib/repositories/auth-admin-postgres";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { withRestrictedTenantTransaction, withTransaction } from "../../src/lib/db/transaction";
import { getEffectiveSecurityPolicy, getEffectiveSecurityPolicyForAuthUser } from "../../src/lib/server/security-policy";
import { createUserNotification, createUserNotificationForActor } from "../../src/lib/server/notifications";
import { evaluateSeatUsageThresholds, reserveMonthlyMessage } from "../../src/lib/server/usage-limits";
import { processModuleTrials } from "../../src/lib/server/module-entitlements";
import { auditScimMutations } from "./scim-mutation-audit";
import { auditApiKeyTransition } from "./api-key-transition-check";
import { auditWorkerIngress } from "./communication-worker-ingress-check";
import { auditAuthPlatformTransition } from "./auth-platform-transition-check";

type FixtureUser = { id: string; tenantId: string };
type Finding = { id: string; boundary: string; observed: string };

export async function auditCommunicationsP0Boundaries(input: {
  target: Client;
  runtimeUrl: URL;
  runtimeRole: string;
  a: FixtureUser;
  b: FixtureUser;
}) {
  const { target, runtimeRole, a, b } = input;
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  const passed: string[] = [];
  const findings: Finding[] = [];
  const scoped = <T>(user: FixtureUser, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, work);
  const withoutContext = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  // Explicit fixture-only grants distinguish an RLS/context problem from an absent SQL grant.
  // This is not the service's proposed grant list or a role provisioning command.
  await target.query(`grant select, insert, update, delete on "User", "Role", "Notification", "SecurityPolicy", "TenantModuleEntitlement", "TenantUsageLimit" to "${runtimeRole}"`);
  await target.query(`grant select on "DomainEventOutbox" to "${runtimeRole}"`);

  assert.equal((await withoutContext(() => getLoginUserByEmail(`${a.id}@test.invalid`)))?.id, a.id);
  assert.equal((await withoutContext(() => getCurrentUserById(a.id)))?.tenantId, a.tenantId);
  passed.push("Existing pre-auth identity/session-bootstrap repository reads still resolve the requested user through the legacy system pool; no credentials printed.");

  await target.query('insert into "SecurityPolicy" (id,"tenantId","minPasswordLength","updatedAt") values ($1,$2,14,now())', [randomUUID(), a.tenantId]);
  assert.equal((await scoped(a, () => getEffectiveSecurityPolicy(a.tenantId))).minPasswordLength, 14);
  const preauthPolicy = await withoutContext(() => getEffectiveSecurityPolicyForAuthUser(a));
  if (preauthPolicy.minPasswordLength !== 14) findings.push({ id: "B01", boundary: "Pre-auth shared security policy", observed: "A tenant-specific password policy is visible with tenant context but falls back to a different default before context is established." });
  else passed.push("Pre-auth tenant security-policy lookup preserves the tenant-specific policy.");

  let statusUpdated = false;
  try {
    statusUpdated = !!(await scoped(a, () => updateTenantScopedUser(a.tenantId, a.id, { status: "INACTIVE" }, a)));
  } catch (error) {
    assert.equal((error as Error).message, "USER_NOT_FOUND");
  }
  if (!statusUpdated) findings.push({ id: "B02", boundary: "Tenant user seat/status transaction", observed: "A legitimate scoped user status update cannot find/update its own user because its explicit transaction supplies null context." });
  else passed.push("Tenant user status transaction preserves its tenant context.");
  await target.query('update "User" set status=\'ACTIVE\' where id=$1', [a.id]);

  try {
    await scoped(a, () => withTransaction(null, async tx => {
      await tx.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,\'Fixture role\',\'{}\',now())', [randomUUID(), a.tenantId]);
    }));
    findings.push({ id: "B03", boundary: "Null transaction scope", observed: "A null-context restricted transaction unexpectedly inserted a tenant role; this requires separate investigation." });
  } catch (error) {
    assert.equal((error as { code?: string }).code, "42501");
    passed.push("A null-context restricted transaction refuses tenant writes even when ambient context exists; platform transactions need an explicit reviewed path.");
  }

  await scoped(a, () => createUserNotification({ tenantId: a.tenantId, userId: a.id, title: "Scoped fixture", message: "Generated fixture", category: "SECURITY" }));
  passed.push("Tenant notification insertion works with an explicit ambient tenant scope.");
  await assert.rejects(withoutContext(() => createUserNotification({ tenantId: a.tenantId, userId: a.id, title: "Worker fixture", message: "Generated fixture", category: "SECURITY" })), /TENANT_CONTEXT_REQUIRED/);
  await withoutContext(() => createUserNotificationForActor(a, { tenantId: a.tenantId, userId: a.id, title: "Resolved worker fixture", message: "Generated fixture", category: "SECURITY" }));
  passed.push("B04 writer foundation: raw unscoped tenant input fails closed; a resolved actor establishes the intended tenant scope.");
  // Keep B04 open on an actual remaining effect boundary. A plain target is not authority;
  // resolved headless seat checks now pass, but limited-message alerts can escape rollback.
  const usageRole = (await target.query('select "roleId" from "User" where id=$1', [a.id])).rows[0].roleId;
  const priorPermissions = (await target.query('select permissions from "Role" where id=$1', [usageRole])).rows[0].permissions;
  await target.query('update "Role" set permissions=$2 where id=$1', [usageRole, { modules: { admin: "full" } }]);
  await target.query('insert into "TenantUsageLimit" ("tenantId","maxActiveUsers","maxMonthlyMessages") values ($1,1,1)', [a.tenantId]);
  try {
    await assert.rejects(withoutContext(() => evaluateSeatUsageThresholds(a.tenantId)), /TENANT_CONTEXT_REQUIRED/);
    await withoutContext(() => evaluateSeatUsageThresholds(a.tenantId, a));
    assert.equal(Number((await target.query('select count(*) as n from "TenantUsageAlert" where "tenantId"=$1 and metric=\'ACTIVE_USERS\'', [a.tenantId])).rows[0].n), 2);
    passed.push("B04-B: headless seat checks require a resolved actor and produce the intended scoped notices.");
    await assert.rejects(scoped(a, () => withTransaction(a, async tx => {
      assert.equal(await reserveMonthlyMessage(a.tenantId, "INDIVIDUAL", tx), true);
      throw new Error("injected monthly rollback");
    })), /injected monthly rollback/);
    assert.equal(Number((await target.query('select count(*) as n from "TenantUsageCounter" where "tenantId"=$1', [a.tenantId])).rows[0].n), 0);
    const alerts = Number((await target.query('select count(*) as n from "TenantUsageAlert" where "tenantId"=$1 and metric=\'MONTHLY_MESSAGES\'', [a.tenantId])).rows[0].n);
    const notices = Number((await target.query('select count(*) as n from "Notification" where "tenantId"=$1 and data->>\'metric\'=\'MONTHLY_MESSAGES\'', [a.tenantId])).rows[0].n);
    const intents = Number((await target.query('select count(*) as n from "DomainEventOutbox" where "tenantId"=$1 and "eventType"=\'crm.platform_admin_notification.requested\' and payload->\'data\'->>\'metric\'=\'MONTHLY_MESSAGES\'', [a.tenantId])).rows[0].n);
    if (alerts || notices || intents) findings.push({ id: "B04", boundary: "Usage alert effects escape the reservation transaction", observed: `The monthly counter rolls back, but ${alerts} threshold markers and ${notices} tenant notices and ${intents} platform intents remain committed. Threshold/delivery effects still use separate connections; durable post-commit platform fan-out needs an approved internal event contract.` });
    else passed.push("A03: limited-message counter, threshold markers, tenant notices and platform intents roll back together; scoped trial effects pass the default A03 fixture.");
  } finally {
    await target.query('delete from "TenantUsageAlert" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "TenantUsageLimit" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "Notification" where "tenantId"=$1 and data->>\'metric\' in (\'ACTIVE_USERS\',\'MONTHLY_MESSAGES\')', [a.tenantId]);
    await target.query('update "Role" set permissions=$2 where id=$1', [usageRole, priorPermissions]);
  }

  const moduleKey = (await target.query<{ key: string }>('select key from "PlatformModule" where not "isCore" order by key limit 1')).rows[0]?.key;
  assert.ok(moduleKey, "Real schema must contain a non-core module for the expiry fixture");
  const trialId = randomUUID();
  await target.query('insert into "TenantModuleEntitlement" (id,"tenantId","moduleKey",status,"trialEndsAt") values ($1,$2,$3,\'TRIAL\',now()-interval \'1 day\')', [trialId, a.tenantId, moduleKey]);
  await withoutContext(() => processModuleTrials());
  const trialStatus = (await target.query<{ status: string }>('select status from "TenantModuleEntitlement" where id=$1', [trialId])).rows[0]?.status;
  if (trialStatus === "TRIAL") findings.push({ id: "B05", boundary: "Headless trial-expiry discovery", observed: "An overdue trial remains TRIAL because its context-free discovery query sees no tenant rows under restricted RLS." });
  else {
    assert.equal(trialStatus, "SUSPENDED", "Headless expiry must suspend the saved due trial");
    passed.push("B05: bounded headless discovery and explicit tenant execution suspend the overdue fixture; race/lifecycle/atomicity checks pass in the default fixture.");
  }

  const functions = (await target.query<{
    name: string; arguments: string; ownerPrivileged: boolean; executable: boolean; configuration: string[] | null;
  }>(`select p.proname as name, pg_get_function_identity_arguments(p.oid) as arguments,
            (r.rolsuper or r.rolbypassrls) as "ownerPrivileged",
            has_function_privilege($1,p.oid,'EXECUTE') as executable, p.proconfig as configuration
       from pg_proc p join pg_namespace n on n.oid=p.pronamespace
       join pg_roles r on r.oid=p.proowner
       where n.nspname='public' and p.prosecdef order by p.proname`, [runtimeRole])).rows;
  const ack = (await target.query<{ executable: boolean }>(
    "select has_function_privilege($1,'public.ack_domain_event(text)','EXECUTE') as executable", [runtimeRole],
  )).rows[0];
  assert.ok(ack, "Real schema must retain the legacy signature being audited");
  if (functions.some(row => row.executable)) findings.push({ id: "B06", boundary: "Callable public-schema definer", observed: "A public-schema SECURITY DEFINER function is executable by the restricted role; permission transition is unsafe." });
  if (ack.executable) {
    const eventId = randomUUID();
    await target.query('insert into "DomainEventOutbox" (id,"tenantId","eventType",payload) values ($1,$2,\'fixture\',\'{}\')', [eventId, b.tenantId]);
    await withRestrictedTenantTransaction(a, async tx => {
      assert.equal((await tx.query('select id from "DomainEventOutbox" where id=$1', [eventId])).rowCount, 0);
      await tx.query('select public.ack_domain_event($1)', [eventId]);
    });
    const status = (await target.query<{ status: string }>('select status from "DomainEventOutbox" where id=$1', [eventId])).rows[0]?.status;
    if (status === "PROCESSED") findings.push({ id: "B06", boundary: "Callable owner-privileged SQL function", observed: "A restricted tenant-A transaction cannot read tenant B's generated event but can mark it PROCESSED via ack_domain_event. Role-attribute checks alone do not cover callable SECURITY DEFINER functions." });
    else passed.push("Legacy domain-event function does not mutate the foreign tenant fixture.");
  } else passed.push("Restricted role cannot execute the legacy domain-event acknowledgement function.");

  const listener = new Client({ connectionString: input.runtimeUrl.toString() });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await listener.connect();
    const notificationId = randomUUID();
    const received = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Fixture notification did not arrive")), 5000);
      listener.on("notification", message => {
        if (message.channel !== "crm_notifications" || !message.payload) return;
        const payload = JSON.parse(message.payload);
        if (payload.id === notificationId) resolve(message.payload);
      });
    });
    // Register the failure handler before issuing SQL so timeout rejection is never unhandled.
    const notification = received.then(payload => JSON.parse(payload) as { message?: string });
    void notification.catch(() => undefined);
    await listener.query('listen crm_notifications');
    await target.query('insert into "Notification" (id,"tenantId","userId",title,message,data) values ($1,$2,$3,\'Foreign fixture\',\'Foreign tenant fixture body\',\'{}\')', [notificationId, b.tenantId, b.id]);
    const payload = await notification;
    if (payload.message === "Foreign tenant fixture body") findings.push({ id: "B07", boundary: "Database notification side channel", observed: "The restricted database role receives another tenant's notification body through the shared LISTEN channel. Table RLS and browser subscriber filtering do not restrict database channel payload access." });
    else passed.push("Database notification payload does not expose the foreign fixture message body.");
  } finally {
    if (timer) clearTimeout(timer);
    await listener.end();
  }
  const keys = await auditApiKeyAdministration(input);
  passed.push(...keys.passed); findings.push(...keys.findings);
  const keyCrud = await auditApiKeyCrud(input);
  passed.push(...keyCrud.passed); findings.push(...keyCrud.findings);
  const producers = await auditCommunicationProducers(input);
  passed.push(...producers.passed); findings.push(...producers.findings);
  const systemAutomations = await auditSystemAutomations(input);
  passed.push(...systemAutomations.passed); findings.push(...systemAutomations.findings);
  const voiceKnowledge = await auditVoiceKnowledge(input);
  passed.push(...voiceKnowledge.passed); findings.push(...voiceKnowledge.findings);
  const platformAudit = await auditPlatformAudit(input);
  passed.push(...platformAudit.passed); findings.push(...platformAudit.findings);
  const scim = await auditScimMutations(input);
  passed.push(...scim.passed);
  findings.push(...scim.findings);
  const delegated = await auditApiKeyTransition(input);
  passed.push(...delegated.passed);
  findings.push(...delegated.findings);
  const workerIngress = await auditWorkerIngress(input);
  passed.push(...workerIngress.passed);
  findings.push(...workerIngress.findings);
  const transition = await auditAuthPlatformTransition(input);
  passed.push(...transition.passed);
  findings.push(...transition.findings);
  return { status: findings.length ? "BLOCKED" : "NO_BLOCKERS_IN_TESTED_BOUNDARIES", scope: "Generated disposable database only; no full API/auth/worker/service certification", passed, findings, securityDefinerFunctions: functions, permissionCatalog: transition.catalog };
}
