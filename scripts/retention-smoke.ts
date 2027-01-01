/**
 * Local-only real-database check for data retention (decisions confirmed 2026-10-01):
 *   - a new policy anonymizes nothing (lead/opportunity/activity periods are off until set);
 *     empty / 0 switches a period off;
 *   - with periods set, only closed/inactive records are anonymized: open leads/opportunities
 *     and activities on them are never touched, however old;
 *   - the preview counts exactly what enforcement then changes;
 *   - audit-log clean-up respects legal hold;
 *   - the audit log is kept (owner, 1 Jan 2027, ENT-05): with no end date while a workspace has no policy, 400 days
 *     once any rule is saved, never under 365 (refused by the route and by the database), and migration 0236 raises
 *     an older 90 (tried in a transaction that is rolled back);
 *   - the worker enforces never/least-recently enforced policies first, once a day.
 * Temporary tenants and one temporary platform admin, removed afterwards.
 * Run: tsx scripts/retention-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { PATCH as savePolicy } from "../src/app/api/platform-admin/retention/policy/[tenantId]/route";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { listAuditLogOptions } from "../src/lib/server/audit-log-list";
import { signAuthToken } from "../src/lib/server/auth";
import { enforceDataRetentionForTenant, getOrCreateDataRetentionPolicyForTenantId, previewDataRetentionForTenant, processDueDataRetentionEnforcement, updateDataRetentionPolicyForTenantId } from "../src/lib/repositories/retention-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const one = async (sql: string, args: unknown[] = []) => (await q(sql, args)).rows[0];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenants: string[] = [];
  const [platformUser, platformRole] = [randomUUID(), randomUUID()];
  const old = "now() - interval '3 years'";

  try {
    const tenant = randomUUID();
    const other = randomUUID();
    tenants.push(tenant, other);
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Retention smoke', now())`, [id]);
    const [object, role, user, type, openStage, closedStage, activityType] = Array.from({ length: 7 }, () => randomUUID());
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [object, tenant]);
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'R', '{}', now())`, [role, tenant]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [user, tenant, `r-${randomUUID()}@example.invalid`, role]);
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'T', now())`, [type, tenant, object]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $3, $4, 'Open', 1, false, now()), ($2, $3, $4, 'Won', 2, true, now())`, [openStage, closedStage, tenant, type]);
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Call', now())`, [activityType, tenant, object]);

    const lead = async (status: string, when: string, deleted = false) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, phone, status, "updatedAt", "deletedAt") values ($1, $2, $3, 'Real Person', 'p@example.invalid', '+910000000000', $4, ${when}, ${deleted ? "now() - interval '3 years'" : "null"})`, [id, tenant, object, status]);
      return id;
    };
    const opportunity = async (leadId: string, stage: string) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Real deal', ${old})`, [id, tenant, object, leadId, type, stage]);
      return id;
    };
    const activity = async (leadId: string | null, opportunityId: string | null, when: string) => {
      const id = randomUUID();
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", notes, "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Private notes', $7, ${when})`, [id, tenant, object, activityType, leadId, opportunityId, user]);
      return id;
    };
    const openOld = await lead("NEW", old);
    const qualifiedOld = await lead("Qualified", old);
    const lostOld = await lead("LOST", old);
    const convertedOld = await lead("converted", old);
    const deletedOpenOld = await lead("NEW", old, true);
    const lostRecent = await lead("LOST", "now()");
    const openOpp = await opportunity(openOld, openStage);
    const closedOpp = await opportunity(lostOld, closedStage);
    const actOnLost = await activity(lostOld, null, old);
    const actOnOpen = await activity(openOld, null, old);
    const actUnlinked = await activity(null, null, old);
    const actRecentOnLost = await activity(lostOld, null, "now()");
    const actOnClosedOppOpenLead = await activity(openOld, closedOpp, old);
    const actOnClosedOpp = await activity(lostOld, closedOpp, old);
    for (const [hold, when] of [[false, old], [true, old], [false, "now()"]] as const) {
      await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", "legalHold", "createdAt") values ($1, $2, $3, 'X', 'Lead', 'x', $4, ${when})`, [randomUUID(), tenant, user, hold]);
    }
    const leadName = async (id: string) => (await one(`select name from "Lead" where id = $1`, [id])).name;
    const notes = async (id: string) => (await one(`select notes from "Activity" where id = $1`, [id])).notes;

    // A new policy (e.g. created by saving one setting) anonymizes nothing.
    const created = await updateDataRetentionPolicyForTenantId(tenant, { auditLogRetentionDays: 400 }) as Record<string, unknown>;
    check(created.leadRetentionDays === null && created.opportunityRetentionDays === null && created.activityRetentionDays === null && created.deletedRecordsRetentionDays === 30, "a new policy has lead/opportunity/activity anonymization off");
    const first = await enforceDataRetentionForTenant(tenant);
    check(first.leadsAnonymized === 0 && first.opportunitiesAnonymized === 0 && first.activitiesAnonymized === 0 && (await leadName(lostOld)) === "Real Person", "enforcing a new policy anonymizes nothing");
    check(first.auditLogsDeleted === 1 && (await one(`select count(*)::int as n from "AuditLog" where "tenantId" = $1`, [tenant])).n === 2, "audit clean-up deletes old entries but keeps legal holds and recent ones");

    // Periods set: preview matches enforcement exactly; only closed/inactive records change.
    await updateDataRetentionPolicyForTenantId(tenant, { leadRetentionDays: 365, opportunityRetentionDays: 730, activityRetentionDays: 180 });
    const preview = await previewDataRetentionForTenant(tenant);
    check(preview.leadsAnonymized === 3 && preview.opportunitiesAnonymized === 1 && preview.activitiesAnonymized === 2, `preview counts closed records only (${JSON.stringify(preview)})`);
    const enforced = await enforceDataRetentionForTenant(tenant);
    check(JSON.stringify(enforced) === JSON.stringify({ ...preview, auditLogsDeleted: 0 }), "enforcement changes exactly what the preview counted");
    check((await leadName(lostOld)) === "[Retained data purged]" && (await leadName(convertedOld)) === "[Retained data purged]" && (await leadName(deletedOpenOld)) === "[Retained data purged]", "lost, converted (any case) and deleted leads anonymized");
    check((await one(`select email, phone from "Lead" where id = $1`, [lostOld])).email === null, "contact details removed");
    check((await leadName(openOld)) === "Real Person" && (await leadName(qualifiedOld)) === "Real Person" && (await leadName(lostRecent)) === "Real Person", "open leads (however old) and recently updated closed leads untouched");
    check((await one(`select title from "Opportunity" where id = $1`, [openOpp])).title === "Real deal" && (await one(`select title from "Opportunity" where id = $1`, [closedOpp])).title === "[Retained data purged]", "only the opportunity in a closed stage anonymized");
    check((await notes(actOnLost)) === null && (await notes(actOnClosedOpp)) === null, "notes on activities of closed records removed");
    check((await notes(actOnOpen)) === "Private notes" && (await notes(actUnlinked)) === "Private notes" && (await notes(actRecentOnLost)) === "Private notes" && (await notes(actOnClosedOppOpenLead)) === "Private notes",
      "notes kept on open records, unlinked activities, recent activities, and activities that also link an open lead");
    const again = await previewDataRetentionForTenant(tenant);
    check(again.leadsAnonymized === 0 && again.opportunitiesAnonymized === 0 && again.activitiesAnonymized === 0, "a second run has nothing left to do");

    // Empty / 0 switch a period off; negative or fractional values are refused.
    const off = await updateDataRetentionPolicyForTenantId(tenant, { leadRetentionDays: 0, opportunityRetentionDays: "" as never, auditLogRetentionDays: null }) as Record<string, unknown>;
    check(off.leadRetentionDays === null && off.opportunityRetentionDays === null && off.auditLogRetentionDays === null, "0, empty and null switch a period off");
    await assert.rejects(updateDataRetentionPolicyForTenantId(tenant, { leadRetentionDays: -5 }), /INVALID_LEADRETENTIONDAYS/);
    await assert.rejects(updateDataRetentionPolicyForTenantId(tenant, { leadRetentionDays: 1.5 }), /INVALID_LEADRETENTIONDAYS/);
    checks++;

    // Worker: never-enforced first, recently enforced skipped.
    await getOrCreateDataRetentionPolicyForTenantId(other);
    const due = await processDueDataRetentionEnforcement(1);
    check(due.processed[0]?.tenantId === other || (await one(`select "lastEnforcedAt" from "DataRetentionPolicy" where "tenantId" = $1`, [other])).lastEnforcedAt, "a never-enforced policy is picked before ones enforced today");
    const later = await processDueDataRetentionEnforcement(100000);
    check(!later.processed.some((row) => tenants.includes(row.tenantId)), "policies enforced within the last day are not run again");

    // How long the audit log is kept (ENT-05).
    const [noPolicy, withPolicy] = [randomUUID(), randomUUID()];
    tenants.push(noPolicy, withPolicy);
    const people: Record<string, string> = {};
    for (const id of [noPolicy, withPolicy]) {
      const [tenantRole, person] = [randomUUID(), randomUUID()];
      people[id] = person;
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Retention smoke', now())`, [id]);
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'R', '{}', now())`, [tenantRole, id]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [person, id, `r-${person}@example.invalid`, tenantRole]);
    }
    const line = (id: string, daysOld: number, hold = false) =>
      q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", "legalHold", "createdAt") values ($1, $2, $3, 'X', 'Lead', $4, $5, now() - $6 * interval '1 day')`, [randomUUID(), id, people[id], `${daysOld}${hold ? " held" : ""}`, hold, daysOld]);
    const lines = async (id: string) => (await q(`select "entityId" from "AuditLog" where "tenantId" = $1 and action = 'X' order by "createdAt", "entityId"`, [id])).rows.map((row) => row.entityId as string).sort();
    const policy = (id: string) => one(`select * from "DataRetentionPolicy" where "tenantId" = $1`, [id]);
    const shown = (id: string, isTenantAdmin: boolean) => runWithTenantContext({ tenantId: id, userId: people[id], roleId: null }, () => listAuditLogOptions({ id: people[id], tenantId: id, isTenantAdmin })) as Promise<Record<string, unknown>>;
    await line(noPolicy, 500);
    await line(withPolicy, 300);
    await line(withPolicy, 450);
    await line(withPolicy, 450, true);

    await q(`insert into "Role" (id, name, permissions, "updatedAt") values ($1, 'Retention smoke platform', '{}', now())`, [platformRole]);
    await q(`insert into "User" (id, email, name, password, "roleId", "mfaEnabled", "updatedAt") values ($1, $2, 'Retention smoke platform', 'x', $3, true, now())`, [platformUser, `r-${platformUser}@example.invalid`, platformRole]);
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "isActive", "updatedAt") values ($1, $2, '{}', true, now())`, [randomUUID(), platformUser]);
    const session = randomUUID();
    await q(`insert into "UserSession" (id, "userId", "expiresAt") values ($1, $2, now() + interval '1 hour')`, [session, platformUser]);
    const token = await signAuthToken({ sub: platformUser, tenantId: null, sid: session } as never, { expiresIn: "1h" });
    const save = async (id: string, body: unknown) => {
      const response = await runWithTenantContext({ tenantId: null, userId: null, roleId: null }, () => savePolicy(new Request(`http://localhost/api/platform-admin/retention/policy/${id}`, {
        method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
      }), { params: Promise.resolve({ tenantId: id }) }));
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };

    const firstRule = await save(withPolicy, { leadRetentionDays: 700 });
    check(firstRule.status === 200 && firstRule.body.auditLogRetentionDays === 400, `saving any rule keeps the audit log 400 days (${firstRule.status}, ${firstRule.body.auditLogRetentionDays})`);
    check((await policy(withPolicy)).deletedRecordsRetentionDays === 30 && (await policy(withPolicy)).marketplaceAppLogRetentionDays === 90, "the two other starting periods are as before");
    const nightly = await processDueDataRetentionEnforcement(100000);
    check(nightly.processed.some((row) => row.tenantId === withPolicy && !row.failed && row.auditLogsDeleted === 1), "the nightly run takes one audit line");
    assert.deepEqual(await lines(withPolicy), ["300", "450 held"], "300 days stays, 450 goes, 450 on legal hold stays"); checks++;
    check(!nightly.processed.some((row) => row.tenantId === noPolicy), "the nightly run leaves a workspace without a policy alone");
    assert.deepEqual(await lines(noPolicy), ["500"], "without a policy a line of 500 days stays"); checks++;

    const short = await save(withPolicy, { leadRetentionDays: 800, auditLogRetentionDays: 364 });
    check(short.status === 400 && short.body.message === "Keep the audit log for at least 365 days." && (await policy(withPolicy)).leadRetentionDays === 700, `364 days refused by the route, and nothing of that save is kept (${short.status} ${short.body.message})`);
    await assert.rejects(q(`update "DataRetentionPolicy" set "auditLogRetentionDays" = 364 where "tenantId" = $1`, [withPolicy]), /DataRetentionPolicy_audit_log_days_check/, "364 days refused by the database"); checks++;
    const newShort = await save(noPolicy, { auditLogRetentionDays: 364 });
    check(newShort.status === 400 && !(await policy(noPolicy)), "a refused first rule leaves no policy behind");
    check((await save(withPolicy, { auditLogRetentionDays: 365 })).body.auditLogRetentionDays === 365, "365 days is taken");

    check((await shown(withPolicy, true)).keptForDays === 365 && (await shown(noPolicy, true)).keptForDays === null, "a workspace admin sees the period of their own workspace");
    check(!("keptForDays" in (await shown(withPolicy, false))), "somebody who isn't an admin doesn't");
    check((await save(withPolicy, { auditLogRetentionDays: null })).body.auditLogRetentionDays === null && (await shown(withPolicy, true)).keptForDays === null, "the clean-up can still be switched off: kept with no end date");

    // Migration 0236 on rows as the older version left them.
    await d.withClient(d.directDatabaseUrl(), async (owner: { query: (sql: string, args?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }) => {
      await owner.query("begin");
      try {
        await owner.query(`alter table "DataRetentionPolicy" drop constraint if exists "DataRetentionPolicy_audit_log_days_check"`);
        for (const [before, after] of [[90, 400], [364, 400], [365, 365], [1000, 1000], [null, null]] as const) {
          await owner.query(`update "DataRetentionPolicy" set "auditLogRetentionDays" = $2 where "tenantId" = $1`, [withPolicy, before]);
          for (const run of ["first", "second"]) {
            await owner.query(readFileSync("migrations/0236_audit_log_period.sql", "utf8"));
            const row = (await owner.query(`select * from "DataRetentionPolicy" where "tenantId" = $1`, [withPolicy])).rows[0];
            check(row.auditLogRetentionDays === after && row.leadRetentionDays === 700 && row.deletedRecordsRetentionDays === 30, `migration 0236, ${run} run: ${before} becomes ${after}`);
          }
          await owner.query(`alter table "DataRetentionPolicy" drop constraint "DataRetentionPolicy_audit_log_days_check"`);
        }
      } finally {
        await owner.query("rollback");
      }
    });

    console.log(JSON.stringify({ status: "passed", checks }));
  } finally {
    await q(`delete from "UserSession" where "userId" = $1`, [platformUser]);
    await q(`delete from "PlatformAdmin" where "userId" = $1`, [platformUser]);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (const id of tenants) {
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
    await q(`delete from "User" where id = $1`, [platformUser]).catch(() => undefined);
    await q(`delete from "Role" where id = $1`, [platformRole]).catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
