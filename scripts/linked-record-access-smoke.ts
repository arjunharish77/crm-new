/**
 * Local-only real-database check (26 Dec 2026, owner decision P2 of the MCP design): what a person may
 * see also decides what they may link to and read through a link.
 *   - call outcomes: only the person's own, their reports', and those on records they can open;
 *   - tasks: a lead, opportunity, activity, parent task, owner or queue they can't use is refused, and an
 *     unchanged link they already had is not.
 * Two temporary tenants, removed afterwards. Run: tsx scripts/linked-record-access-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { listCallDispositionsForTenant } from "../src/lib/server/dispositions";
import { assertTaskLinksAllowed } from "../src/lib/server/task-links";
import { createTaskForTenant, getTaskForTenant } from "../src/lib/server/tasks";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (run: () => Promise<unknown>, label: string) => {
    await assert.rejects(run, (error: any) => String(error?.message).startsWith("TASK_LINK_NOT_ALLOWED:"), label);
    checks++;
  };
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  try {
    const objects: Record<string, string> = { [tenantId]: randomUUID(), [otherTenantId]: randomUUID() };
    for (const id of [tenantId, otherTenantId]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Linked record smoke', now())`, [id]);
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objects[id], id]);
    }
    const team = randomUUID();
    const foreignTeam = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'A'), ($3, $4, 'B')`, [team, tenantId, foreignTeam, otherTenantId]);
    const makeUser = async (label: string, permissions: Record<string, unknown>, tenant = tenantId, managerId: string | null = null) => {
      const id = randomUUID();
      const roleId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${label} ${roleId.slice(0, 6)}`, JSON.stringify(permissions)]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`,
        [id, tenant, `linked.${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, roleId, managerId]);
      return { id, tenantId: tenant, teamId: null, role: { permissions } } as any;
    };
    const manager = await makeUser("manager", { recordAccess: "OWN" });
    const rep = await makeUser("rep", { recordAccess: "OWN" }, tenantId, manager.id);
    const other = await makeUser("other", { recordAccess: "OWN" });
    const everyone = await makeUser("everyone", { recordAccess: "ALL" });
    const noLeads = await makeUser("no-leads", { recordAccess: "ALL", modules: { leads: "none", opportunities: "none" } });
    const foreign = await makeUser("foreign", { recordAccess: "ALL" }, otherTenantId);

    const makeLead = async (tenant: string, ownerId: string, name: string) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", status, "updatedAt") values ($1, $2, $6, $3, $4, $5, 'NEW', now())`, [id, tenant, name, `${id.slice(0, 8)}@smoke.invalid`, ownerId, objects[tenant]]);
      return id;
    };
    const repLead = await makeLead(tenantId, rep.id, "Rep Lead");
    const otherLead = await makeLead(tenantId, other.id, "Other Lead");
    const foreignLead = await makeLead(otherTenantId, foreign.id, "Foreign Lead");

    // Call outcomes.
    const group = randomUUID();
    const outcome = randomUUID();
    await q(`insert into "DispositionGroup" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [group, tenantId]);
    await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name, category) values ($1, $2, $3, 'Interested', 'POSITIVE')`, [outcome, tenantId, group])
      .catch(() => q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name) values ($1, $2, $3, 'Interested')`, [outcome, tenantId, group]));
    const makeOutcome = async (leadId: string | null, createdBy: string, notes: string) => {
      const id = randomUUID();
      await q(`insert into "CallDisposition" (id, "tenantId", "leadId", "dispositionOutcomeId", notes, "createdBy") values ($1, $2, $3, $4, $5, $6)`, [id, tenantId, leadId, outcome, notes, createdBy]);
      return id;
    };
    const onRep = await makeOutcome(repLead, rep.id, "rep note");
    const onOther = await makeOutcome(otherLead, other.id, "private note");
    const unlinked = await makeOutcome(null, other.id, "no lead");
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, run);
    const ids = async (user: any, filter = {}) => new Set((await as(user, () => listCallDispositionsForTenant(user, filter))).map((row: any) => row.id));
    const same = (set: Set<string>, expected: string[]) => set.size === expected.length && expected.every((id) => set.has(id));
    check(same(await ids(rep), [onRep]), "own access: only outcomes on their own records");
    check(same(await ids(rep, { leadId: otherLead }), []), "asking for a lead they can't open gives nothing");
    check(same(await ids(other), [onOther, unlinked]), "the author keeps their own, also without a lead");
    check(same(await ids(manager), [onRep]), "a manager sees their report's");
    check(same(await ids(everyone), [onRep, onOther, unlinked]), "all access: every outcome of the workspace");
    check(same(await ids(noLeads), []), "a role without leads and opportunities sees none");
    check(same(await ids(foreign), []), "another workspace sees none");

    // Tasks.
    const links = (user: any, input: any, existing?: any) => as(user, () => assertTaskLinksAllowed(user, input, existing));
    await links(rep, { leadId: repLead, ownerId: rep.id }); checks++;
    await refused(() => links(rep, { leadId: otherLead }), "a lead they can't open");
    await refused(() => links(everyone, { leadId: foreignLead }), "a lead of another workspace, even with all access");
    await refused(() => links(noLeads, { leadId: repLead }), "a lead when the role has no leads");
    await refused(() => links(rep, { opportunityId: randomUUID() }), "an opportunity that doesn't exist");
    await refused(() => links(rep, { activityId: randomUUID() }), "an activity that doesn't exist");
    await refused(() => links(everyone, { ownerId: foreign.id }), "an owner from another workspace");
    await refused(() => links(everyone, { escalateToUserId: foreign.id }), "escalation to another workspace");
    await refused(() => links(everyone, { queueId: foreignTeam }), "a queue of another workspace");
    await links(everyone, { queueId: team, ownerId: rep.id, leadId: otherLead }); checks++;
    const parent = await as(other, () => createTaskForTenant(other, { title: "Parent" }));
    await refused(() => links(rep, { parentTaskId: parent.id }), "a parent task they can't open");
    const given = await as(everyone, () => createTaskForTenant(everyone, { title: "Call them", ownerId: rep.id, leadId: otherLead }));
    const mine = await as(rep, () => getTaskForTenant(rep, given.id));
    check(mine && mine.leadId === otherLead, "a task given to someone stays readable with its link");
    await links(rep, { leadId: otherLead, title: "Same link" }, mine); checks++;
    await refused(() => links(rep, { leadId: foreignLead }, mine), "changing that link to one they can't open");
    await links(rep, { leadId: null }, mine); checks++;

    console.log(`linked-record-access-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (const id of [tenantId, otherTenantId]) {
      for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
