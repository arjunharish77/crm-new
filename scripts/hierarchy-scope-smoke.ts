/**
 * Local-only real-database check of the manager hierarchy (owner decision, 23 Dec 2026: "hierarchy
 * should work for everything, all modules"): a manager sees the records of everyone below them, at
 * every level, on top of their role's own/team access. Leads, opportunities, activities, tasks,
 * cases, applications' scope, calls and the task on a lead's row; not for partner logins or apps;
 * never upwards, sideways or into another workspace; and nobody can be made to manage someone above
 * them. Temporary tenants, removed afterwards.
 * Run: tsx scripts/hierarchy-scope-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { getCurrentUserById, updateTenantScopedUser } from "../src/lib/repositories/auth-admin-postgres";
import { buildLeadWhere, getLeadForTenant, listLeadsForTenant } from "../src/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere } from "../src/lib/repositories/opportunities-postgres";
import { buildWhere as buildActivityWhere } from "../src/lib/repositories/activities-postgres";
import { buildWhere as buildTaskWhere } from "../src/lib/repositories/tasks-postgres";
import { buildCaseWhere, caseAccessReasons } from "../src/lib/server/case-access";
import { getCallLogForUser } from "../src/lib/server/call-log-access";
import { reportsTo } from "../src/lib/server/reporting-line";
import { runWithTenantContext } from "../src/lib/db/tenant-context";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

type Where = { sql: string; values: unknown[] };

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: string[], expected: string[], label: string) => { assert.deepEqual([...actual].sort(), [...expected].sort(), label); checks++; };

  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  try {
    for (const id of [tenantId, otherTenantId]) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Hierarchy smoke', now())`, [id]);
    const teams = { a: randomUUID(), b: randomUUID() };
    for (const [name, id] of Object.entries(teams)) await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, $3)`, [id, tenantId, `Team ${name}`]);
    const role = async (tenant: string, permissions: object) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, `Smoke ${id.slice(0, 6)}`, JSON.stringify(permissions)]);
      return id;
    };
    const roles = {
      OWN: await role(tenantId, { recordAccess: "OWN" }),
      TEAM: await role(tenantId, { recordAccess: "TEAM" }),
      ALL: await role(tenantId, { recordAccess: "ALL" }),
      PARTNER: await role(tenantId, { recordAccess: "OWN", isPartnerRole: true }),
      FOREIGN: await role(otherTenantId, { recordAccess: "OWN" }),
    };
    const person = async (label: string, access: keyof typeof roles, managerId: string | null, teamId: string | null = null, tenant = tenantId) => {
      const id = randomUUID();
      await q(
        `insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`,
        [id, tenant, `hier.${label}.${id.slice(0, 6)}@smoke.invalid`, label, roles[access], teamId, managerId],
      );
      return id;
    };
    // head > lead > rep; head > peer; teamHead (team a) > outsider (team b); partnerBoss > partnerRep
    const head = await person("head", "OWN", null);
    const lead = await person("lead", "OWN", head);
    const rep = await person("rep", "OWN", lead);
    const peer = await person("peer", "OWN", head);
    const teamHead = await person("teamHead", "TEAM", null, teams.a);
    const mate = await person("mate", "OWN", null, teams.a);
    const outsider = await person("outsider", "OWN", teamHead, teams.b);
    const boss = await person("boss", "ALL", null);
    const partnerBoss = await person("partnerBoss", "PARTNER", null);
    const partnerRep = await person("partnerRep", "OWN", partnerBoss);
    // Same manager id, but in another workspace: must never leak across.
    const foreigner = await person("foreigner", "FOREIGN", head, null, otherTenantId);
    const everyone = { head, lead, rep, peer, teamHead, mate, outsider, boss, partnerBoss, partnerRep };

    const object = async (name: string, tenant = tenantId) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenant, name]);
      return id;
    };
    const [leadObject, opportunityObject, activityObject] = [await object("lead"), await object("opportunity"), await object("activity")];
    const typeId = randomUUID();
    const stageId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke', now())`, [typeId, tenantId, opportunityObject]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'Open', 1, now())`, [stageId, tenantId, typeId]);
    const activityTypeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke', now())`, [activityTypeId, tenantId, activityObject]);

    const leadOf: Record<string, string> = {};
    const callOf: Record<string, string> = {};
    const caseOf: Record<string, string> = {};
    let caseNumber = 0;
    const caseStatusId = randomUUID();
    await q(`insert into "CaseStatus" (id, "tenantId", name, category) values ($1, $2, 'Open', 'OPEN')`, [caseStatusId, tenantId]);
    const caseTypeId = randomUUID();
    const casePriorityId = randomUUID();
    await q(`insert into "CaseType" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [caseTypeId, tenantId]);
    await q(`insert into "CasePriority" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [casePriorityId, tenantId]);
    for (const id of Object.values(everyone)) {
      leadOf[id] = randomUUID();
      callOf[id] = randomUUID();
      caseOf[id] = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $4, 'Smoke lead', 'NEW', $3, now())`, [leadOf[id], tenantId, id, leadObject]);
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", title, "leadId", "ownerId", "opportunityTypeId", "stageId", "updatedAt") values ($1, $2, $7, 'Smoke deal', $3, $4, $5, $6, now())`, [randomUUID(), tenantId, leadOf[id], id, typeId, stageId, opportunityObject]);
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "updatedAt") values ($1, $2, $6, $3, $4, $5, now())`, [randomUUID(), tenantId, activityTypeId, leadOf[id], id, activityObject]);
      await q(`insert into "Task" (id, "tenantId", title, "ownerId", "leadId", "updatedAt") values ($1, $2, 'Smoke task', $3, $4, now())`, [randomUUID(), tenantId, id, leadOf[id]]);
      await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, "agentId", "startedAt") values ($1, $2, 'manual', $3, 'OUTBOUND', 'completed', $4, now())`, [callOf[id], tenantId, randomUUID(), id]);
      caseNumber += 1;
      await q(`insert into "Case" (id, "tenantId", "caseNumber", subject, "statusId", "ownerId", "typeId", "priorityId", "createdAt", "updatedAt") values ($1, $2, $3, 'Smoke case', $4, $5, $6, $7, now(), now())`, [caseOf[id], tenantId, caseNumber, caseStatusId, id, caseTypeId, casePriorityId]);
    }
    const foreignLead = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $4, 'Foreign', 'NEW', $3, now())`, [foreignLead, otherTenantId, foreigner, await object("lead", otherTenantId)]);

    const all = Object.values(everyone);
    const sees: Array<[string, string, string[]]> = [
      ["head: two levels down, and a peer of the lead", head, [head, lead, rep, peer]],
      ["lead: own and the rep, never the head or the peer", lead, [lead, rep]],
      ["rep: own only", rep, [rep]],
      ["peer: own only", peer, [peer]],
      ["team head: own team, plus a report in another team", teamHead, [teamHead, mate, outsider]],
      ["mate: own only", mate, [mate]],
      ["all records: everything", boss, all],
      ["a partner login gains nothing from the hierarchy", partnerBoss, [partnerBoss]],
    ];
    const inTenant = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, run);
    for (const [label, id, expected] of sees) {
      const user: any = await getCurrentUserById(id);
      await inTenant(async () => {
        const owners = async (table: string, column: string, where: Where) => (await q(`select ${column} as owner from "${table}" ${where.sql}`, where.values)).rows.map((row: any) => row.owner);
        same(await owners("Lead", '"ownerId"', buildLeadWhere(user, null)), expected, `${label} (leads)`);
        same(await owners("Opportunity", '"ownerId"', buildOpportunityWhere(user, null, null)), expected, `${label} (opportunities)`);
        same(await owners("Activity", '"createdBy"', buildActivityWhere(user, null)), expected, `${label} (activities)`);
        same(await owners("Task", '"ownerId"', buildTaskWhere(user, {})), expected, `${label} (tasks)`);
        // "All records" does not open cases without an openable lead (review Q1), so only their own here.
        same(await owners("Case", '"ownerId"', buildCaseWhere(user)), id === boss ? [boss] : id === teamHead ? [teamHead, outsider] : expected, `${label} (cases)`);
        for (const other of all) {
          const open = await getCallLogForUser(user, callOf[other]).then(() => true, () => false);
          const below = id === boss ? other === boss : id === teamHead ? [teamHead, outsider].includes(other) : expected.includes(other);
          check(open === below, `${label} (call of ${Object.entries(everyone).find(([, value]) => value === other)?.[0]})`);
        }
      });
    }

    const headUser: any = await getCurrentUserById(head);
    const repUser: any = await getCurrentUserById(rep);
    check(headUser.hasReports === true && repUser.hasReports === false, "hasReports marks people others report to");
    await inTenant(async () => {
      check(await getLeadForTenant(headUser, leadOf[rep]), "a manager opens a lead two levels down");
      check(!(await getLeadForTenant(repUser, leadOf[head])), "staff can't open their manager's lead");
      check(!(await getLeadForTenant(headUser, foreignLead)), "nothing from another workspace");
      const rows: any = await listLeadsForTenant(headUser, 1, 50);
      const row = rows.data.find((item: any) => item.id === leadOf[rep]);
      check(row?.nextTask, "the next task of a report's lead shows in the manager's list");
      const reasons = await caseAccessReasons(headUser, { ownerId: rep });
      check(reasons.manager && !reasons.owner, "the case page knows access comes from being the manager");
      check(!(await reportsTo(repUser, head)) && (await reportsTo(headUser, rep)) && !(await reportsTo(headUser, foreigner)), "reportsTo: downwards only, inside the workspace");
      const app = { ...headUser, id: "app-1", recordScopeActorId: head };
      const where = buildLeadWhere(app, null);
      same((await q(`select "ownerId" as owner from "Lead" ${where.sql}`, where.values)).rows.map((item: any) => item.owner), [head], "an app acting as a manager sees only that person's own records");
    });

    const loop = (userId: string, managerId: string, label: string) => assert.rejects(inTenant(() => updateTenantScopedUser(tenantId, userId, { managerId }, { id: boss, tenantId })), (error: any) => error?.message === "MANAGER_LOOP", label).then(() => { checks++; });
    await loop(head, rep, "the head can't report to someone two levels below");
    await loop(head, head, "nobody reports to themselves");
    await inTenant(() => updateTenantScopedUser(tenantId, peer, { managerId: lead }, { id: boss, tenantId }));
    check((await q(`select "managerId" from "User" where id = $1`, [peer])).rows[0].managerId === lead, "an ordinary manager change still saves");

    // A loop that already exists in the data must end, not hang.
    await q(`update "User" set "managerId" = $1 where id = $2`, [rep, head]);
    const looped: any = await getCurrentUserById(rep);
    await inTenant(async () => {
      const where = buildLeadWhere(looped, null);
      check((await q(`select id from "Lead" ${where.sql}`, where.values)).rows.length >= 1, "an old loop in the data still answers");
    });
    console.log(`hierarchy-scope-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["CaseAssignmentLog", "Case", "CaseStatus", "CaseType", "CasePriority", "TelephonyCallLog", "Task", "Activity", "Opportunity", "Lead", "ActivityType"]) {
      await q(`delete from "${table}" where "tenantId" = any($1::text[])`, [[tenantId, otherTenantId]]).catch(() => undefined);
    }
    await q(`delete from "StageDefinition" where "opportunityTypeId" in (select id from "OpportunityType" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    await q(`delete from "OpportunityType" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    for (const table of ["ObjectDefinition", "AuditLog", "User", "Role", "Team"]) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [[tenantId, otherTenantId]]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [[tenantId, otherTenantId]]).catch(() => undefined);
    await pool.end();
  }
}

// Ends the process itself: with Redis on (CI), the rate limiter and job queues keep a connection open.
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
