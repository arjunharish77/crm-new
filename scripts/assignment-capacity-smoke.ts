/**
 * Local-only real-database check of whom the CRM chooses by itself (owner decisions, 27 Dec 2026):
 *   - "fewest open records" and the most open records per person count open records only: a lead in a
 *     status the workspace counts as closed, a closed stage, a merged and a deleted record don't count;
 *   - a person with no main team goes by the working hours of the teams they are listed in (any of
 *     them), and the team page shows both lists;
 *   - who can see which records doesn't change: a person listed in a second team sees the same leads
 *     before and after, and never that team's;
 *   - Agent capacity (working hours, most calls a day, most open tasks) is respected by assignment
 *     rules, a queue's auto-assign and incoming calls; when nobody is free the limits are ignored;
 *     assigning by hand never stops; another workspace's rows never count.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/assignment-capacity-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getTeamForTenant, listTeamsForTenant } from "../src/lib/repositories/admin-modules-postgres";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { getLeadForTenant, listLeadsForTenant } from "../src/lib/repositories/leads-postgres";
import { autoBalanceQueueForTenant } from "../src/lib/repositories/tasks-postgres";
import { distributeRecord, reassignRecordOwner, simulateDistribution } from "../src/lib/server/distribution-engine";
import { resolveInboundPopupRecipients } from "../src/lib/server/telephony-routing";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };

  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  try {
    for (const id of [tenantId, otherTenantId]) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Assignment smoke', now())`, [id]);
    const role = async (permissions: unknown) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Smoke ${id.slice(0, 6)}`, permissions]);
      return id;
    };
    const adminRole = await role({ recordAccess: "ALL", modules: { admin: "full" } });
    const teamRole = await role({ recordAccess: "TEAM" });
    const team = async (name: string, workingHours: unknown = null) => {
      const id = randomUUID();
      await q(`insert into "Team" (id, "tenantId", name, "workingHours", timezone) values ($1, $2, $3, $4, 'UTC')`, [id, tenantId, name, workingHours]);
      return id;
    };
    const person = async (name: string, teamId: string | null, roleId = teamRole) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, 'ACTIVE', now())`, [id, tenantId, `assign.${id.slice(0, 8)}@smoke.invalid`, name, roleId, teamId]);
      return id;
    };
    const list = (teamId: string, userId: string) => q(`insert into "TeamMember" (id, "tenantId", "teamId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, teamId, userId]);
    const adminId = await person("Demo Admin", null, adminRole);
    const as = <T>(userId: string, run: (user: any) => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId: null }, async () => run(await getCurrentUserById(userId)));
    const asAdmin = <T>(run: (user: any) => Promise<T>) => as(adminId, run);

    const objects: Record<string, string> = {};
    for (const [name, label] of [["lead", "Lead"], ["opportunity", "Opportunity"]]) {
      objects[name] = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $4, now())`, [objects[name], tenantId, name, label]);
    }
    for (const [key, category] of [["NEW", "OPEN"], ["GOING_WELL", "OPEN"], ["NOT_THIS_YEAR", "LOST"], ["JOINED", "CONVERTED"]]) {
      await q(`insert into "LeadStatusDefinition" (id, "tenantId", key, label, category) values ($1, $2, $3, $3, $4) on conflict ("tenantId", key) do update set category = excluded.category`, [randomUUID(), tenantId, key, category]);
    }
    const lead = async (ownerId: string | null, status = "NEW", extra: { mergedIntoId?: string; deleted?: boolean } = {}) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "mergedIntoId", "deletedAt", "updatedAt") values ($1, $2, $3, 'Demo Student', $4, $5, $6, $7, now())`, [id, tenantId, objects.lead, status, ownerId, extra.mergedIntoId ?? null, extra.deleted ? new Date().toISOString() : null]);
      return id;
    };
    const opportunityType = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [opportunityType, tenantId, objects.opportunity]);
    const stage = async (name: string, isClosed: boolean, order: number) => {
      const id = randomUUID();
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [id, tenantId, opportunityType, name, order, isClosed]);
      return id;
    };
    const openStage = await stage("Applied", false, 1);
    const closedStage = await stage("Enrolled", true, 2);
    const opportunity = async (ownerId: string | null, stageId: string) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "opportunityTypeId", title, "stageId", "ownerId", "leadId", "updatedAt") values ($1, $2, $3, $4, 'Demo application', $5, $6, $7, now())`, [id, tenantId, objects.opportunity, opportunityType, stageId, ownerId, kept]);
      return id;
    };
    // One rule at a time: the one before is switched off.
    const rule = async (entityType: "LEAD" | "OPPORTUNITY", strategy: string, userIds: string[], mostOpen: number | null = null) => {
      await q(`update "AssignmentRule" set "isActive" = false where "tenantId" = $1`, [tenantId]);
      const id = randomUUID();
      await q(`insert into "AssignmentRule" (id, "tenantId", name, "entityType", priority, strategy, "isActive", "updatedAt") values ($1, $2, $3, $4, 1, $5, true, now())`, [id, tenantId, `Smoke ${id.slice(0, 6)}`, entityType, strategy]);
      for (const userId of userIds) await q(`insert into "DistributionTarget" (id, "tenantId", "ruleId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, id, userId]);
      if (mostOpen !== null) await q(`insert into "DistributionQuota" (id, "tenantId", "ruleId", "maxAssignmentsPerUser") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, id, mostOpen]);
    };
    const chosenFor = async (entityType: "LEAD" | "OPPORTUNITY", id: string) => (await asAdmin((user) => distributeRecord(user, entityType, id, { id }))).assignedUserId;

    // 1. Only open records count.
    const [busy, light] = [await person("Demo Counsellor 1", null), await person("Demo Counsellor 2", null)];
    const kept = await lead(light);
    await lead(light, "GOING_WELL");
    await lead(busy); // one open lead, and four that don't count
    await lead(busy, "NOT_THIS_YEAR");
    await lead(busy, "JOINED");
    await lead(busy, "NEW", { mergedIntoId: kept });
    await lead(busy, "NEW", { deleted: true });
    await rule("LEAD", "LOAD_BASED", [busy, light]);
    equal(await chosenFor("LEAD", await lead(null)), busy, "fewest open leads: closed, merged and deleted leads don't count");
    // Now two open each; with at most 3, both may still take one, and at most 2 is reached by both.
    await lead(light);
    await rule("LEAD", "ROUND_ROBIN", [light, busy], 3);
    equal(await chosenFor("LEAD", await lead(null)), busy, "the most open records per person uses the same count");
    await opportunity(busy, closedStage);
    await opportunity(busy, closedStage);
    await opportunity(light, openStage);
    await rule("OPPORTUNITY", "LOAD_BASED", [light, busy]);
    equal(await chosenFor("OPPORTUNITY", await opportunity(null, openStage)), busy, "an opportunity in a closed stage doesn't count");

    // 2. Two team lists.
    const hour = new Date().getUTCHours();
    const at = (offset: number) => `${String((hour + offset + 24) % 24).padStart(2, "0")}:00`;
    const closedNow = { enabled: true, start: at(6), end: at(7) };
    const openNow = { enabled: true, start: at(-2), end: at(2) };
    const [day, evening, home] = [await team("Day team", closedNow), await team("Evening team", openNow), await team("Home team")];
    const [listedOnly, always] = [await person("Demo Counsellor 3", null), await person("Demo Counsellor 4", home)];
    const teamLead = await lead(await person("Demo Counsellor 5", day)); // a lead of the day team
    const homeLead = await lead(always);
    const sees = (userId: string) => as(userId, async (user) => ({
      list: ((await listLeadsForTenant(user, 1, 100)) as any).data.map((row: any) => row.id).sort(),
      dayTeamLead: Boolean(await getLeadForTenant(user, teamLead)),
    }));
    const before = [await sees(listedOnly), await sees(always)];
    await list(day, listedOnly);
    await list(day, always);
    equal([await sees(listedOnly), await sees(always)], before, "being listed in a team changes nothing about the records a person sees");
    equal([before[0].dayTeamLead, before[1].dayTeamLead, before[1].list.includes(homeLead)], [false, false, true], "they don't see that team's leads, and see their main team's");

    await rule("LEAD", "ROUND_ROBIN", [listedOnly, always]);
    equal(await chosenFor("LEAD", await lead(null)), always, "no main team: the listed team's hours count, and a main team's own hours stay the ones that count");
    await list(evening, listedOnly);
    await rule("LEAD", "ROUND_ROBIN", [listedOnly, always]);
    equal(await chosenFor("LEAD", await lead(null)), listedOnly, "in several teams: on duty while any of them is");

    const page = await asAdmin((user) => getTeamForTenant(user, day));
    equal(page!.members.map((member: any) => [member.user.name, member.isMainTeam, member.isListed]), [["Demo Counsellor 5", true, false], ["Demo Counsellor 3", false, true], ["Demo Counsellor 4", false, true]], "the team page shows main-team people and people also in the team");
    equal((await asAdmin((user) => listTeamsForTenant(user))).find((row: any) => row.id === day)?.memberCount, 3, "and the team list counts both");

    // 3. Agent capacity.
    const [a, b] = [await person("Demo Agent 1", home), await person("Demo Agent 2", home)];
    const limit = async (userId: string, values: { workingHours?: unknown; calls?: number; tasks?: number } | null) => {
      await q(`delete from "AgentAvailability" where "tenantId" = $1 and "userId" = $2`, [tenantId, userId]);
      if (values) await q(`insert into "AgentAvailability" (id, "tenantId", "userId", status, "workingHours", "dailyCallCap", "maxSimultaneousAssignments") values ($1, $2, $3, 'ONLINE', $4, $5, $6)`, [randomUUID(), tenantId, userId, values.workingHours ?? { enabled: false }, values.calls ?? null, values.tasks ?? null]);
    };
    // The workspace's own clock: its time zone is what these hours are read in.
    const { getTenantTimeZone, zonedWallClockParts } = await import("../src/lib/server/date-format");
    const localHour = zonedWallClockParts(new Date(), await asAdmin(() => getTenantTimeZone(tenantId))).hour;
    const local = (offset: number) => `${String((localHour + offset + 24) % 24).padStart(2, "0")}:00`;
    const offDuty = { enabled: true, start: local(6), end: local(7) };
    const next = async (label: string, expected: string) => {
      await rule("LEAD", "ROUND_ROBIN", [a, b]); // a new rule starts with the first person
      equal(await chosenFor("LEAD", await lead(null)), expected, label);
    };
    await next("no limits: the first person", a);
    await limit(a, { workingHours: offDuty });
    await next("outside their working hours: the next person", b);
    const tried = await asAdmin((user) => simulateDistribution(user, "LEAD", { id: randomUUID() }));
    assert.ok(JSON.stringify(tried.trace).includes("Outside working hours (Agent capacity)"), "a test run says why");
    checks++;
    await limit(b, { workingHours: offDuty });
    await next("everyone outside their hours: assigned as before", a);
    await limit(b, null);

    const call = (tenant: string, agentId: string, startedAt = "now()") => q(`insert into "TelephonyCallLog" (id, "tenantId", "callId", "agentId", status, "startedAt") values ($1, $2, $3, $4, 'completed', ${startedAt})`, [randomUUID(), tenant, `smoke-${randomUUID()}`, agentId]);
    await limit(a, { calls: 1 });
    await call(tenantId, a, "now() - interval '2 days'");
    await call(otherTenantId, a);
    await next("calls of another day or another workspace don't count", a);
    await call(tenantId, a);
    await next("at the most calls a day: the next person", b);

    const task = (ownerId: string | null, status: string, queueId: string | null = null) => q(`insert into "Task" (id, "tenantId", title, status, "ownerId", "queueId", "queuedAt", "createdBy", "updatedAt") values ($1, $2, 'Smoke task', $3, $4, $5, now(), $6, now())`, [randomUUID(), tenantId, status, ownerId ?? adminId, queueId, adminId]); // a queued task nobody claimed is its creator's
    await limit(a, { tasks: 1 });
    await task(a, "COMPLETED");
    await next("completed tasks don't count", a);
    await task(a, "OPEN");
    await next("at the most open tasks: the next person", b);
    const byHand = await lead(null);
    await asAdmin((user) => reassignRecordOwner(user, "LEAD", byHand, { newOwnerId: a, reason: "Asked for by name" }));
    equal((await q(`select "ownerId" from "Lead" where id = $1`, [byHand])).rows[0].ownerId, a, "a person can still assign to them by hand");

    // A task queue's auto-assign: c may hold 1, e has no limit and already 2 open tasks.
    const queueTeam = await team("Queue team");
    const [c, e] = [await person("Demo Agent 3", queueTeam), await person("Demo Agent 4", queueTeam)];
    await limit(c, { tasks: 1 });
    await task(e, "OPEN");
    await task(e, "OPEN");
    for (let n = 0; n < 3; n++) await task(null, "OPEN", queueTeam);
    const balanced = await asAdmin((user) => autoBalanceQueueForTenant(user, queueTeam));
    const got = (id: string) => balanced.assigned.filter((row: any) => row.ownerId === id).length;
    equal([got(c), got(e), balanced.remainingUnclaimed], [1, 2, 0], "auto-assign stops at a person's most open tasks and leaves nothing over");
    await limit(e, { tasks: 1 });
    await task(null, "OPEN", queueTeam);
    equal((await asAdmin((user) => autoBalanceQueueForTenant(user, queueTeam))).remainingUnclaimed, 0, "with everyone at their limit the tasks are still assigned");

    // Incoming calls, as the phone webhook asks: no signed-in person and no workspace on the context.
    const rings = async () => (await resolveInboundPopupRecipients(tenantId, { defaultCallQueueTeamId: queueTeam }, { agentUserId: null, leadId: null, toNumber: null })).userIds.sort();
    const ringsNow = () => runWithTenantContext({ tenantId, userId: null, roleId: null }, rings);
    equal(await ringsNow(), [c, e].sort(), "nobody free: an incoming call goes to the whole team");
    await limit(e, null);
    equal(await ringsNow(), [e], "one person free: it goes to them");
    // Settings nobody can open any more don't count.
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'DISABLED') on conflict ("tenantId", "moduleKey") do update set status = 'DISABLED'`, [randomUUID(), tenantId]);
    await next("with Telephony off the limits don't count", a);

    console.log(`assignment-capacity-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
    for (const id of [tenantId, otherTenantId]) {
      for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
