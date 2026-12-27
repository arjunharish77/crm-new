/**
 * Local-only real-database check for adding team members (Settings › Teams):
 *   - someone from this workspace can be added once; adding them again is refused clearly;
 *   - adding and removing is in the audit log, with the person's name and the team;
 *   - a view shared with the team, a form for it, a metric shared with it and its task queue reach
 *     people on either of the team's two lists, and which records a person sees doesn't change;
 *   - a change of someone's main team is in the audit log, once;
 *   - a user or a team from another workspace is refused (foreign keys alone don't check that).
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/team-members-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { addTeamMemberForTenant, removeTeamMemberForTenant } from "../src/lib/repositories/admin-modules-postgres";
import { updateTenantScopedUser } from "../src/lib/server/admin";
import { getCalculatedMetricForTenant, listCalculatedMetricsForTenant } from "../src/lib/server/calculated-metrics";
import { getMetricForTenant, listMetricsForTenant } from "../src/lib/server/metrics";
import { autoBalanceQueueForTenant, claimTaskForTenant, listQueueTasksForTenant, listTasksPageForTenant, reassignQueueTaskForTenant } from "../src/lib/repositories/tasks-postgres";
import { getDashboardWidgetForTenant, listDashboardWidgetsForTenant } from "../src/lib/repositories/reports-dashboards-postgres";
import { listAvailableFormsForPlacement } from "../src/lib/repositories/forms-postgres";
import { canOpenSavedView, resolveSavedViewShareTargets } from "../src/lib/repositories/views-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  // Each call runs in its caller's workspace context, as a real request does (row security needs it).
  const as = <T>(user: { id: string; tenantId: string }, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, run);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const rejects = async (run: () => Promise<unknown>, code: string, label: string) => {
    await assert.rejects(run, (error: any) => error?.message === code, `${label} (expected ${code})`);
    checks++;
  };
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  try {
    const setUp = async (id: string) => {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Team members smoke', now())`, [id]);
      const roleId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL"}', now())`, [roleId, id]);
      const userId = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`, [userId, id, `team.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
      const teamId = randomUUID();
      await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Smoke team')`, [teamId, id]);
      return { admin: { id: userId, tenantId: id, isTenantAdmin: true } as any, userId, teamId };
    };
    const a = await setUp(tenantId);
    const b = await setUp(otherTenantId);

    const added = await as(a.admin, () => addTeamMemberForTenant(a.admin, a.teamId, { userId: a.userId }));
    check(added?.userId === a.userId, "someone from this workspace can be added to its team");
    await rejects(() => as(a.admin, () => addTeamMemberForTenant(a.admin, a.teamId, { userId: a.userId })), "ALREADY_TEAM_MEMBER", "adding them again is refused clearly");
    await rejects(() => as(a.admin, () => addTeamMemberForTenant(a.admin, a.teamId, { userId: b.userId })), "USER_NOT_FOUND", "a user from another workspace can't be added");
    await rejects(() => as(a.admin, () => addTeamMemberForTenant(a.admin, b.teamId, { userId: a.userId })), "TEAM_NOT_FOUND", "another workspace's team can't be used");
    check(Number((await q(`select count(*)::int n from "TeamMember" where "teamId"::text = $1`, [b.teamId])).rows[0].n) === 0, "the other workspace's team is untouched");

    const audits = async () => (await q(`select "userId", action, "entityId", before, after from "AuditLog" where "tenantId" = $1 and "entityType" = 'TEAM_MEMBER' order by "createdAt"`, [tenantId])).rows;
    assert.deepEqual(await audits(), [{ userId: a.userId, action: "TEAM_MEMBER_ADDED", entityId: a.userId, before: null, after: { name: "Smoke", teamId: a.teamId } }], "adding is in the audit log once; refused adds are not");
    checks++;

    // The team's two lists: someone whose main team it is, someone added to it, and someone in neither.
    const person = async (mainTeamId: string | null) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "updatedAt") select $1, $2, $3, 'Smoke', 'x', "roleId", $4, now() from "User" where id = $5`, [id, tenantId, `team.${id.slice(0, 8)}@smoke.invalid`, mainTeamId, a.userId]);
      return { id, tenantId } as any;
    };
    const main = await person(a.teamId);
    const outside = await person(null);
    const viewId = randomUUID();
    await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "createdBy", "updatedAt") values ($1, $2, 'Team view', 'LEADS', $3, 'SAVED_VIEW', true, $4, now())`,
      [viewId, tenantId, { scope: "SHARED", sharedTeamIds: [a.teamId], tabs: [{ id: "t", name: "Leads", module: "LEADS", filters: { logic: "AND", conditions: [] } }] }, outside.id]);
    const opens = (user: any) => as(user, () => canOpenSavedView(user, viewId));
    check(await opens(main) && await opens({ id: a.userId, tenantId }), "a view shared with the team opens for both kinds of member");
    check((await as(outside, () => resolveSavedViewShareTargets(tenantId, { sharedTeamIds: [a.teamId] }))).length === 2, "and the people told about it are the same ones");
    const objectId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    await q(`insert into "Form" (id, "tenantId", "objectId", name, fields, "isActive", config, "updatedAt") values ($1, $2, $3, 'Team form', '[]', true, $4, now())`,
      [randomUUID(), tenantId, objectId, { placements: ["LEAD_DETAIL"], visibilityMode: "TEAMS", visibleTeamIds: [a.teamId] }]);
    const forms = async (user: any) => (await as(user, () => listAvailableFormsForPlacement(user, "LEAD_DETAIL"))).length;
    assert.deepEqual([await forms(main), await forms({ id: a.userId, tenantId }), await forms(outside)], [1, 1, 0], "a form for the team shows to both kinds of member, and to nobody else");
    checks++;

    // Metrics shared with the team, and its task queue.
    const listedMember = await person(null);
    await as(a.admin, () => addTeamMemberForTenant(a.admin, a.teamId, { userId: listedMember.id }));
    const [metricId, calculatedId] = [randomUUID(), randomUUID()];
    await q(`insert into "Metric" (id, "tenantId", name, root, aggregation, filters, "ownerId", visibility, "sharedWithTeamId", "createdBy", "updatedAt") values ($1, $2, 'Team metric', 'lead', 'COUNT', '[]', $3, 'TEAM', $4, $3, now())`, [metricId, tenantId, a.userId, a.teamId]);
    await q(`insert into "CalculatedMetric" (id, "tenantId", name, steps, "ownerId", visibility, "sharedWithTeamId", "createdBy", "updatedAt") values ($1, $2, 'Team calculation', '[]', $3, 'TEAM', $4, $3, now())`, [calculatedId, tenantId, a.userId, a.teamId]);
    const rep = (user: any) => ({ ...user, role: { permissions: { recordAccess: "OWN", modules: { metrics: { read: true } } } } });
    const metrics = (user: any) => as(user, async () => [(await listMetricsForTenant(rep(user))).length, !!(await getMetricForTenant(rep(user), metricId)), (await listCalculatedMetricsForTenant(rep(user))).length, !!(await getCalculatedMetricForTenant(rep(user), calculatedId))]);
    assert.deepEqual([await metrics(main), await metrics(listedMember), await metrics(outside)], [[1, true, 1, true], [1, true, 1, true], [0, false, 0, false]], "metrics shared with the team show to both kinds of member, and to nobody else");
    checks++;

    const widgetId = randomUUID();
    await q(`insert into "DashboardWidget" (id, "tenantId", "userId", title, type, config, w, h, x, y, visibility, "sharedWithTeamId", "updatedAt") values ($1, $2, $3, 'Team widget', 'COUNT', '{}', 4, 3, 0, 0, 'TEAM', $4, now())`, [widgetId, tenantId, a.userId, a.teamId]);
    const widgets = (user: any) => as(user, async () => [(await listDashboardWidgetsForTenant(rep(user))).length, !!(await getDashboardWidgetForTenant(rep(user), widgetId))]);
    assert.deepEqual([await widgets(main), await widgets(listedMember), await widgets(outside)], [[1, true], [1, true], [0, false]], "and so does a dashboard widget shared with it");
    checks++;

    const task = async () => { const id = randomUUID(); await q(`insert into "Task" (id, "tenantId", title, status, "queueId", "queuedAt", "ownerId", "createdBy", "updatedAt") values ($1, $2, 'Queued', 'OPEN', $3, now(), $4, $4, now())`, [id, tenantId, a.teamId, a.userId]); return id; };
    const [first, second] = [await task(), await task()];
    check((await as(listedMember, () => listQueueTasksForTenant(rep(listedMember), a.teamId))).length === 2, "someone added to the team sees its queue");
    await rejects(() => as(outside, () => listQueueTasksForTenant(rep(outside), a.teamId)), "FORBIDDEN", "someone outside it doesn't");
    check((await as(listedMember, () => listTasksPageForTenant(rep(listedMember), {} as any, 1, 50))).data.length === 0, "which records they see otherwise stays with their main team");
    check((await as(listedMember, () => claimTaskForTenant(rep(listedMember), first))).ownerId === listedMember.id, "they can take a task from it");
    const boss = { ...a.admin, role: { permissions: { recordAccess: "ALL" } } };
    check((await as(boss, () => reassignQueueTaskForTenant(boss, second, listedMember.id))).ownerId === listedMember.id, "and be given one");
    await rejects(() => as(boss, () => reassignQueueTaskForTenant(boss, second, outside.id)), "TARGET_NOT_QUEUE_MEMBER", "someone outside can't");
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [main.id]);
    for (let i = 0; i < 4; i++) await task();
    const shared = await as(boss, () => autoBalanceQueueForTenant(boss, a.teamId));
    check(shared.assigned.length === 4 && shared.assigned.every((row: any) => row.ownerId !== main.id && row.ownerId !== outside.id) && shared.assigned.some((row: any) => row.ownerId === listedMember.id), "sharing out reaches people added to the team, not outsiders or switched-off accounts");

    // A new main team is on record; saving the same one again isn't.
    const move = (teamId: string | null) => as(a.admin, () => updateTenantScopedUser(tenantId, outside.id, { teamId } as any, { ...a.admin, changeSource: { kind: "AI_APP", label: "Demo app" } }));
    await move(a.teamId);
    await move(a.teamId);
    await as(a.admin, () => updateTenantScopedUser(tenantId, outside.id, { name: "Smoke" }, a.admin));
    await move(null);
    const moves = (await q(`select "userId", "entityType", "entityId", before, after, metadata from "AuditLog" where "tenantId" = $1 and action = 'MAIN_TEAM_CHANGED' order by "createdAt"`, [tenantId])).rows;
    assert.deepEqual(moves.map((row: any) => [row.userId, row.entityType, row.entityId, row.before, row.after]), [
      [a.userId, "USER", outside.id, { name: "Smoke", teamId: null }, { name: "Smoke", teamId: a.teamId }],
      [a.userId, "USER", outside.id, { name: "Smoke", teamId: a.teamId }, { name: "Smoke", teamId: null }],
    ], "each change of the main team is in the audit log once, with the team before and after");
    checks++;
    check(moves[0].metadata?.source?.kind === "AI_APP", "with what made the change");
    await as(a.admin, () => removeTeamMemberForTenant(a.admin, a.teamId, listedMember.id));

    await as(a.admin, () => removeTeamMemberForTenant(a.admin, a.teamId, a.userId));
    await as(a.admin, () => removeTeamMemberForTenant(a.admin, a.teamId, a.userId));
    const removals = (await audits()).filter((row: any) => row.action === "TEAM_MEMBER_REMOVED" && row.entityId === a.userId);
    assert.deepEqual(removals.map((row: any) => [row.entityId, row.before, row.after]), [[a.userId, { name: "Smoke", teamId: a.teamId }, null]], "removing is in the audit log, once");
    checks++;
    check(!(await opens({ id: a.userId, tenantId })), "and the team's view no longer opens for them");

    console.log(`team-members-smoke: ${checks} checks passed`);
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
