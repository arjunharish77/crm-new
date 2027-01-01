/**
 * Local-only real-database check that Smart View filters run on the server:
 *   - with 6,000 leads, the five that match are older than the newest 5,000 (where the browser
 *     filtering used to stop) and are still found, with the exact total;
 *   - "owner: someone else" includes unowned leads, "owner: me" doesn't;
 *   - a filter the server can't apply is refused (strict), never skipped;
 *   - "last activity" in the last / not in the last … days finds the right leads and opportunities;
 *   - activities search and sort on the server;
 *   - % and _ in a "contains" filter are literal characters.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/smart-view-server-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { listLeadsForTenant } from "../src/lib/repositories/leads-postgres";
import { listOpportunitiesForTenantByType } from "../src/lib/repositories/opportunities-postgres";
import { listActivitiesForTenant } from "../src/lib/repositories/activities-postgres";
import { toServerQuery } from "../src/components/views/smart-view-server-query";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try { await runInWorkspace(tenantId, async () => {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Smart View smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Manager', '{"recordAccess":"ALL"}', now())`, [roleId, tenantId]);
    const person = async () => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`, [id, tenantId, `views.${id.slice(0, 8)}@smoke.invalid`, roleId]);
      return { id, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } } as any;
    };
    const me = await person();
    const colleague = await person();
    const leadObject = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [leadObject, tenantId]);
    // 6,000 leads: every third mine, every third a colleague's, every third unowned. The five
    // "Partner" leads are the oldest, so they sit past the newest 5,000.
    await q(
      `insert into "Lead" (id, "tenantId", "objectId", name, source, "ownerId", "createdAt", "updatedAt")
       select gen_random_uuid()::text, $1, $2, 'Lead ' || n, case when n <= 5 then 'Partner' else 'Web' end,
              case n % 3 when 0 then $3 when 1 then $4 else null end,
              now() - make_interval(mins => 6001 - n) - interval '1 day' * (case when n <= 5 then 30 else 0 end), now()
       from generate_series(1, 6000) as n`,
      [tenantId, leadObject, me.id, colleague.id],
    );
    const list = async (filters: any, options: any = {}, limit = 50) => listLeadsForTenant(me, 1, limit, filters, { strictFilters: true, ...options });

    const partner = toServerQuery("LEADS", { logic: "AND", conditions: [{ id: "c", field: "source", operator: "equals", value: "Partner" }] });
    assert.ok(partner.ok);
    const partners = await list([partner.group]);
    check(partners.meta.total === 5 && partners.data.length === 5, "matches older than the newest 5,000 leads are found, with the exact total");

    const counts = (await q(`select count(*) filter (where "ownerId" = $2)::int as mine, count(*) filter (where "ownerId" is distinct from $2)::int as others from "Lead" where "tenantId" = $1`, [tenantId, me.id])).rows[0];
    const segment = (value: string) => toServerQuery("LEADS", { logic: "AND", conditions: [{ id: "s", field: "ownerSegment", operator: "equals", value }] }) as any;
    check((await list([segment("CURRENT_USER").group], {}, 1)).meta.total === counts.mine, "owner: me counts only my leads");
    check((await list([segment("OTHER").group], {}, 1)).meta.total === counts.others && counts.others === 4000, "owner: someone else includes unowned leads");

    await assert.rejects(() => list([{ logic: "AND", conditions: [{ field: "pendingNbaCount", operator: "greater_than", value: 0 }] }]), (error: any) => error?.message === "FILTER_UNSUPPORTED" && error.field === "pendingNbaCount");
    checks++; // a filter the server can't apply is refused, not skipped
    await assert.rejects(() => listLeadsForTenant(me, 1, 1, [{ logic: "AND", conditions: [{ field: "pendingNbaCount", operator: "greater_than", value: 0 }] } as any]), /FILTER_UNSUPPORTED/);
    check((await listLeadsForTenant(me, 1, 1, [{ logic: "AND", conditions: [{ field: "score", operator: "greater_than", value: "" }] } as any])).meta.total === 6000, "(without strict, only a filter with no value yet is left out)");
    await q(`update "Lead" set "createdAt" = date_trunc('day', now()) where "tenantId" = $1`, [tenantId]);
    const seen = new Set<string>();
    for (let page = 1; page <= 12; page++) for (const lead of (await listLeadsForTenant(me, page, 500, null)).data) seen.add(lead.id);
    check(seen.size === 6000, "with one time on every lead, the pages still show each lead once");

    const searched = await list([partner.group], { search: "Lead 3" });
    check(searched.meta.total === 1 && searched.data[0].name === "Lead 3", "search narrows the server result");

    for (const name of ["Promo 50% off", "Promo 500 off"]) {
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, $4, now())`, [randomUUID(), tenantId, leadObject, name]);
    }
    const percent = await list([{ logic: "AND", conditions: [{ field: "name", operator: "contains", value: "50%" }] }]);
    check(percent.meta.total === 1 && percent.data[0].name === "Promo 50% off", "a % in \"contains\" is a literal character, not a wildcard");

    const typeId = randomUUID();
    const activityObject = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'activity', 'Activity', now())`, [activityObject, tenantId]);
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Call', now())`, [typeId, tenantId, activityObject]);
    for (const [notes, days] of [["Called about pricing", 3], ["Sent brochure", 1], ["Pricing follow-up", 2]] as const) {
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", notes, "dueAt", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, now() + make_interval(days => $6), $7, now())`,
        [randomUUID(), tenantId, activityObject, typeId, notes, days, me.id]);
    }
    const activities = await listActivitiesForTenant(me, 50, null, 1, { search: "pricing", sort: { id: "dueAt", desc: false }, strictFilters: true });
    check(activities.meta.total === 2 && activities.data.map((row: any) => row.notes).join("|") === "Pricing follow-up|Called about pricing", "activities search and sort on the server");

    // Last activity: one lead today, one 20 days ago, everyone else never.
    const [recent, old] = (await q(`select id from "Lead" where "tenantId" = $1 and name in ('Lead 100', 'Lead 101') order by name`, [tenantId])).rows.map((row) => row.id as string);
    const opportunityObject = randomUUID(), opportunityType = randomUUID(), stageId = randomUUID(), opportunityId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'opportunity', 'Opportunity', now())`, [opportunityObject, tenantId]);
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Course', now())`, [opportunityType, tenantId, opportunityObject]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [stageId, tenantId, opportunityType]);
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'MBA', $7, now())`, [opportunityId, tenantId, opportunityObject, old, opportunityType, stageId, me.id]);
    for (const [leadId, opportunity, days] of [[recent, null, 0], [recent, null, 40], [old, opportunityId, 20]] as const) {
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(days => $8), now())`, [randomUUID(), tenantId, activityObject, typeId, leadId, opportunity, me.id, days]);
    }
    const quiet = (operator: string, value: unknown) => [{ logic: "AND", conditions: [{ field: "lastActivityAt", operator, value }] }] as any;
    const total = (await list([], {}, 1)).meta.total;
    const active = await list(quiet("in_last_days", 7));
    check(active.meta.total === 1 && active.data[0].id === recent, "last activity in the last 7 days: only the lead with one");
    check((await list(quiet("in_last_days", "30"))).meta.total === 2, "last activity in the last 30 days: both");
    check((await list(quiet("not_in_last_days", 7), {}, 1)).meta.total === total - 1, "not in the last 7 days: the quiet lead and every lead that never had an activity");
    check((await list([{ logic: "AND", conditions: [{ field: "lastActivityAt", operator: "is_not_empty" }, { field: "lastActivityAt", operator: "not_in_last_days", value: 7 }] }])).data.map((row: any) => row.id).join() === old, "together with \"is not empty\": only the quiet one");
    await assert.rejects(() => list(quiet("not_in_last_days", "soon")), (error: any) => error?.message === "FILTER_UNSUPPORTED");
    checks++; // a number that isn't one is refused, not skipped
    // Is a follow-up planned? A finished task and another person's plans: only open tasks count, whoever has them.
    const task = (leadId: string, status: string, days: number | null, opportunity: string | null = null) => q(
      `insert into "Task" (id, "tenantId", title, status, "ownerId", "leadId", "opportunityId", "dueAt") values ($1, $2, 'Call back', $3, $4, $5, $6, now() + make_interval(days => $7::int))`,
      [randomUUID(), tenantId, status, me.id, leadId, opportunity, days]);
    const planned = async (value: string, viewer = me) => (await listLeadsForTenant(viewer, 1, 5, [{ logic: "AND", conditions: [{ field: "nextTaskState", operator: "equals", value }] }] as any));
    const none = (await planned("NONE")).meta.total;
    await task(recent, "COMPLETED", -3);
    check((await planned("NONE")).meta.total === none, "a finished task plans nothing");
    await task(recent, "OPEN", null);
    await task(old, "IN_PROGRESS", 4, opportunityId);
    check((await planned("NONE")).meta.total === none - 2 && (await planned("PLANNED")).data.map((row: any) => `${row.id} ${row.nextTaskState}`).sort().join() === [recent, old].map((id) => `${id} PLANNED`).sort().join(), "an open task, with or without a date, is a plan");
    await task(old, "OPEN", -1);
    check((await planned("OVERDUE")).data.map((row: any) => row.id).join() === old, "one late task makes it overdue");
    const nextOfDeals = async (value: string) => (await listOpportunitiesForTenantByType(me, 10, null, [{ logic: "AND", conditions: [{ field: "nextTaskState", operator: "equals", value }] }] as any, 1, { strictFilters: true })).data.map((row: any) => row.nextTaskState).join();
    check(await nextOfDeals("PLANNED") === "PLANNED" && await nextOfDeals("OVERDUE") === "", "an opportunity is judged by its own tasks, not by its lead's");
    const withoutTasks = { ...me, isTenantAdmin: false, isPlatformAdmin: false, role: { permissions: { modules: { leads: "full", tasks: "none" }, dataScopes: { records: "ALL" } } } } as any;
    const blind = await listLeadsForTenant(withoutTasks, 1, 200, null);
    check(blind.data.every((row: any) => row.nextTaskState === null) && (await planned("OVERDUE", withoutTasks)).meta.total === 0, "a role without Tasks learns nothing from it");
    const deals = async (operator: string, value: number) => (await listOpportunitiesForTenantByType(me, 10, null, quiet(operator, value), 1, { strictFilters: true })).meta.total;
    check(await deals("in_last_days", 7) === 0 && await deals("in_last_days", 30) === 1 && await deals("not_in_last_days", 7) === 1, "opportunities filter on their own last activity");

    console.log(`smart-view-server-smoke: ${checks} checks passed`);
  }); } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
