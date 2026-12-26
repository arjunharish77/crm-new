/**
 * Local-only real-database check of handing over a person's records (ADM-3; src/lib/server/user-handover.ts):
 *   - leads and open work move, finished work stays; more than one batch; nothing of others moves;
 *   - people whose account is on are told once; the assignment history and an audit line are written;
 *   - parts of the CRM that are switched off are left out; the choice of kinds is kept;
 *   - a switched-off person can't receive, another workspace's people don't exist;
 *   - with approval of owner changes on, leads wait for approval and nothing moves.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/user-handover-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { listStagesForType } from "../src/lib/repositories/stages-postgres";
import { createCaseForTenant, listCaseStatusesForTenant } from "../src/lib/repositories/cases-postgres";
import { handOverRecords, handoverCounts } from "../src/lib/server/user-handover";
import { HANDOVER_KINDS, type HandoverCursor, type HandoverKind } from "../src/lib/user-handover";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => pattern.test(String(error?.message)), label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Handover smoke', now())`, [id]);
    const person = async (tenant: string, name: string, recordAccess = "OWN", status = "ACTIVE") => {
      const roleId = randomUUID(); const id = randomUUID();
      const permissions = { recordAccess, modules: { admin: recordAccess === "ALL" ? "full" : "none" } };
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Role ${name}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`, [id, tenant, `hand.${id.slice(0, 8)}@smoke.invalid`, name, roleId, status]);
      return { id, tenantId: tenant, roleId, isTenantAdmin: recordAccess === "ALL", role: { permissions } } as any;
    };
    const admin = await person(tenantId, "Admin", "ALL");
    const [leaver, next, other, off] = [await person(tenantId, "Leaver", "OWN", "INACTIVE"), await person(tenantId, "Next"), await person(tenantId, "Other"), await person(tenantId, "Off", "OWN", "INACTIVE")];
    const stranger = await person(otherTenantId, "Stranger", "ALL");
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId }, run);
    const insert = async (table: string, values: Record<string, unknown>) => {
      const all: Record<string, unknown> = { id: randomUUID(), tenantId, ...values }; const columns = Object.keys(all);
      await q(`insert into "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return all.id as string;
    };
    const now = new Date().toISOString();
    const leadObject = await insert("ObjectDefinition", { name: "lead", label: "Lead", updatedAt: now });
    const opportunityObject = await insert("ObjectDefinition", { name: "opportunity", label: "Opportunity", updatedAt: now });
    const type = await as(admin, () => createOpportunityTypeConfigForTenant(admin, { name: "Smoke type" }));
    const stages = await as(admin, () => listStagesForType(admin, type.id));
    const [open, closed] = [stages.find((stage: any) => !stage.isClosed)!, stages.find((stage: any) => stage.isClosed)!];
    assert.ok(open && closed, "the type has an open and a closed stage");

    const lead = (ownerId: string, name: string) => insert("Lead", { objectId: leadObject, name, ownerId, createdBy: admin.id, updatedAt: now });
    const leads: string[] = [];
    for (let index = 0; index < 103; index++) leads.push(await lead(leaver.id, `Lead ${index}`));
    const kept = await lead(other.id, "Somebody else's");
    const opportunity = (stageId: string, title: string) => insert("Opportunity", { objectId: opportunityObject, leadId: leads[0], opportunityTypeId: type.id, stageId, title, ownerId: leaver.id, createdBy: admin.id, updatedAt: now });
    const [openOpportunity, wonOpportunity] = [await opportunity(open.id, "Open"), await opportunity(closed.id, "Closed")];
    const task = (status: string) => insert("Task", { title: `Task ${status}`, status, ownerId: leaver.id, createdBy: admin.id });
    const [openTask, doneTask] = [await task("OPEN"), await task("COMPLETED")];
    const statuses = await as(admin, () => listCaseStatusesForTenant(admin));
    const newCase = (statusId?: string) => as(admin, () => createCaseForTenant(admin, { subject: "Fee question", ownerId: leaver.id, statusId }));
    const openCase = await newCase(); const closedCase = await newCase(statuses.find((status: any) => status.isClosedStatus)!.id);
    const catalogId = await insert("ProductCatalog", { name: "Catalog" });
    const universityId = await insert("University", { catalogId, name: "University" });
    const programId = await insert("Program", { universityId, name: "MBA" });
    const [appOpen, appClosed] = [await insert("ApplicationStage", { programId, name: "Applied" }), await insert("ApplicationStage", { programId, name: "Enrolled", isClosed: true, isWon: true })];
    const application = (stageId: string, number: string) => insert("Application", { applicationNumber: number, programId, stageId, ownerId: leaver.id, createdBy: admin.id });
    const [openApplication, closedApplication] = [await application(appOpen, "A-1"), await application(appClosed, "A-2")];
    const ownerOf = async (table: string, id: string) => (await q(`select "ownerId"::text as owner from "${table}" where id::text = $1`, [id])).rows[0].owner;
    const run = async (kinds: HandoverKind[], from = leaver.id, to = next.id) => {
      const total = { moved: 0, pendingApproval: 0, failures: [] as unknown[], steps: 0 }; let cursor: HandoverCursor | null = null;
      do { const step: any = await as(admin, () => handOverRecords(admin, from, { newOwnerId: to, kinds, cursor })); total.moved += step.moved; total.pendingApproval += step.pendingApproval; total.failures.push(...step.failures); total.steps++; cursor = step.next; } while (cursor);
      return total;
    };

    // ---- who may give and receive
    equal(await as(admin, () => handoverCounts(admin, leaver.id)), { leads: 103, opportunities: 1, tasks: 1, cases: 1, applications: 1 }, "leads and open work are counted, finished work isn't");
    await refused(run(["leads"], leaver.id, off.id), /HANDOVER_TARGET_INACTIVE/, "a switched-off person can't receive");
    await refused(run(["leads"], leaver.id, stranger.id), /HANDOVER_TARGET_INACTIVE/, "nor someone of another workspace");
    await refused(run(["leads"], leaver.id, leaver.id), /HANDOVER_SAME_PERSON/, "nor the person themselves");
    await refused(as(stranger, () => handoverCounts(stranger, leaver.id)), /USER_NOT_FOUND/, "another workspace's admin doesn't see this person");
    await refused(as(stranger, () => handOverRecords(stranger, leaver.id, { newOwnerId: stranger.id, kinds: ["leads"] })), /USER_NOT_FOUND/, "and can't take their records");

    // ---- owner changes that need approval
    await insert("SecurityPolicy", { reassignmentApprovalRequired: true, updatedAt: now });
    equal(await run(["opportunities"]), { moved: 0, pendingApproval: 1, failures: [], steps: 1 }, "with approval on, it waits");
    equal(await run(["opportunities"]), { moved: 0, pendingApproval: 1, failures: [], steps: 1 }, "still so when it is run again");
    equal(await ownerOf("Opportunity", openOpportunity), leaver.id, "and nothing moved yet");
    const requests = (await q(`select payload from "PrivilegedActionRequest" where "tenantId"::text = $1`, [tenantId])).rows;
    equal(requests.map((row: any) => row.payload.tellPreviousOwner), [false], "one request, which won't tell the previous owner about every record");
    equal((await q(`select distinct title from "Notification" where "tenantId"::text = $1 and "userId"::text = $2 and category = 'REASSIGNMENT'`, [tenantId, next.id])).rows.map((row: any) => row.title), ["Leaver's records are being handed over to you"], "nobody is told that they have them already");
    await q(`delete from "PrivilegedActionRequest" where "tenantId"::text = $1`, [tenantId]);
    await q(`delete from "SecurityPolicy" where "tenantId"::text = $1`, [tenantId]);
    await q(`delete from "Notification" where "tenantId"::text = $1`, [tenantId]);

    // ---- a part that is switched off is left out
    const entitlement = await insert("TenantModuleEntitlement", { moduleKey: "SERVICE_DESK", status: "DISABLED" });
    equal("cases" in await as(admin, () => handoverCounts(admin, leaver.id)), false, "cases aren't offered while the service desk is off");
    equal(await run(["cases"]), { moved: 0, pendingApproval: 0, failures: [], steps: 1 }, "and don't move");
    await q(`delete from "TenantModuleEntitlement" where id::text = $1`, [entitlement]);

    // ---- everything but the tasks, then the tasks
    equal(await run(HANDOVER_KINDS.filter((kind) => kind !== "tasks")), { moved: 106, pendingApproval: 0, failures: [], steps: 5 }, "103 leads in two batches, and one of each other kind");
    equal((await q(`select count(*)::int as n from "Lead" where "ownerId"::text = $1`, [next.id])).rows[0].n, 103, "every lead has the new owner");
    equal([await ownerOf("Opportunity", openOpportunity), await ownerOf("Case", openCase.id), await ownerOf("Application", openApplication)], [next.id, next.id, next.id], "so has the open work");
    equal([await ownerOf("Opportunity", wonOpportunity), await ownerOf("Case", closedCase.id), await ownerOf("Application", closedApplication), await ownerOf("Task", doneTask)], Array(4).fill(leaver.id), "finished work stays with who did it");
    equal([await ownerOf("Task", openTask), await ownerOf("Lead", kept)], [leaver.id, other.id], "what wasn't chosen, and other people's records, stay");
    const told = (await q(`select "userId"::text as who, message from "Notification" where "tenantId"::text = $1 and category = 'REASSIGNMENT' order by title`, [tenantId])).rows;
    equal(told.map((row: any) => row.who), [next.id], "the new owner is told once; someone whose account is off isn't");
    equal(told.every((row: any) => row.message.includes("103 leads, 1 open opportunity, 1 open case, 1 open application")), true, "with the numbers");
    equal((await q(`select count(*)::int as n from "AssignmentLog" where "tenantId"::text = $1`, [tenantId])).rows[0].n, 104, "each lead and opportunity has its line in the assignment history");
    equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId"::text = $1 and "entityType" = 'APPLICATION' and "entityId" = $2 and action = 'UPDATE'`, [tenantId, openApplication])).rows[0].n, 1, "the application's change is in the audit log");
    equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId"::text = $1 and "entityType" = 'USER' and "entityId" = $2 and action = 'HANDOVER'`, [tenantId, leaver.id])).rows[0].n, 3, "the handovers are in the audit log (the two that waited, and this one)");
    equal((await run(["tasks"])).moved, 1, "the open task can follow later");
    equal(await as(admin, () => handoverCounts(admin, leaver.id)), { leads: 0, opportunities: 0, tasks: 0, cases: 0, applications: 0 }, "nothing is left");
    equal(await run([...HANDOVER_KINDS]), { moved: 0, pendingApproval: 0, failures: [], steps: 1 }, "again: nothing to do, nobody told");
    await q(`delete from "Notification" where "tenantId"::text = $1`, [tenantId]);
    equal((await run(["leads"], other.id)).moved, 1, "someone who still works here can hand over too");
    equal((await q(`select "userId"::text as who from "Notification" where "tenantId"::text = $1`, [tenantId])).rows.map((row: any) => row.who).sort(), [other.id, next.id].sort(), "then both are told, once");
    console.log(`user-handover-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 5; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1)`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
