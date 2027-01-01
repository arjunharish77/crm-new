/**
 * Local-only real-database check that a list never has two defaults (docs/crm/modules/service-desk.md): case statuses and
 * priorities, assignment rules, dashboard tabs and senders, chosen many times at the same moment; a failed choice leaves the
 * old default; restoring an archived default rule. Temporary workspaces, removed afterwards. Also with row security on.
 * Run: npx tsx scripts/one-default-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import * as cases from "../src/lib/repositories/cases-postgres";
import * as tabs from "../src/lib/repositories/dashboard-tabs-postgres";
import { createAssignmentRuleForTenant, deleteAssignmentRuleForTenant, updateAssignmentRuleForTenant } from "../src/lib/server/admin-modules";
import { restoreItemForTenant } from "../src/lib/server/archive-items";
import { upsertSenderIdentityForTenant } from "../src/lib/server/communications";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const ROUNDS = 12;

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspace was not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg");
  const direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `od.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  const { tenantId, userId } = await workspace("One default");
  const fresh = await workspace("One default new");
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  const as = <T>(work: (user: any) => Promise<T>, t = tenantId, u = userId): Promise<T> => runWithTenantContext({ tenantId: t, userId: u, roleId: null }, async () => work(await getCurrentUserById(u)));
  const defaults = (table: string, t = tenantId, more = "") => q(`select id from "${table}" where "tenantId" = $1 and "isDefault" ${more} order by id`, [t]).then((rows) => rows.map((row) => row.id));
  /** Everybody chooses a different one at the same moment, several times. Nobody gets an error, and one is left. */
  const race = async (label: string, count: () => Promise<string[]>, choices: Array<() => Promise<unknown>>) => {
    const left = new Set<number>(), failed: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      for (const result of await Promise.allSettled(choices.map((choose) => choose()))) if (result.status === "rejected") failed.push(String(result.reason?.message));
      left.add((await count()).length);
    }
    equal([[...left], failed], [[1], []], label);
  };
  try {
    // ---- Cases: the starter lists, also when several people open the module for the first time together
    await Promise.all(Array.from({ length: 6 }, () => as((user) => cases.listCaseStatusesForTenant(user), fresh.tenantId, fresh.userId)));
    for (const table of ["CaseStatus", "CasePriority", "CaseQueue", "CaseSlaPolicy"]) equal((await defaults(table, fresh.tenantId)).length, 1, `${table}: one default in a new workspace opened by six at once`);
    equal((await q(`select count(*)::int as n from "CaseSlaPolicy" where "tenantId" = $1`, [fresh.tenantId]))[0].n, 1, "and one starter response-time policy");

    const statuses = await as((user) => cases.listCaseStatusesForTenant(user)), priorities = await as((user) => cases.listCasePrioritiesForTenant(user));
    await race("case statuses", () => defaults("CaseStatus"), statuses.map((row: any) => () => as((user) => cases.updateCaseStatusForTenant(user, row.id, { isDefault: true }))));
    await race("case priorities", () => defaults("CasePriority"), priorities.map((row: any) => () => as((user) => cases.updateCasePriorityForTenant(user, row.id, { isDefault: true }))));
    const made = await as((user) => cases.createCaseStatusForTenant(user, { name: "Waiting", category: "PENDING", isDefault: true }));
    equal(await defaults("CaseStatus"), [made.id], "a new status made the default takes the place of the old one");
    const urgent = await as((user) => cases.createCasePriorityForTenant(user, { name: "Today", level: 9, isDefault: true }));
    equal(await defaults("CasePriority"), [urgent.id], "and a new priority");
    await assert.rejects(as((user) => cases.createCaseStatusForTenant(user, { name: "Open", category: "OPEN", isDefault: true }))); checks++;
    await assert.rejects(as((user) => cases.createCasePriorityForTenant(user, { name: "Low", isDefault: true }))); checks++;
    await as((user) => cases.updateCaseStatusForTenant(user, randomUUID(), { isDefault: true }));
    await as((user) => cases.updateCasePriorityForTenant(user, randomUUID(), { isDefault: true }));
    equal([await defaults("CaseStatus"), await defaults("CasePriority")], [[made.id], [urgent.id]], "a choice that can't be saved leaves the default as it was");

    // ---- Assignment rules
    const rule = (input: object) => as((user) => createAssignmentRuleForTenant(user, { type: "ROUND_ROBIN", config: { userPool: [userId] }, ...input })) as Promise<any>;
    const live = (type: string) => defaults("AssignmentRule", tenantId, `and "deletedAt" is null and "entityType" = '${type}'`);
    const rules: any[] = [];
    for (const name of ["North", "South", "East", "West"]) rules.push(await rule({ name }));
    const deal = await rule({ name: "Deals", entityType: "OPPORTUNITY", isDefault: true });
    await race("assignment rules", () => live("LEAD"), rules.map((row) => () => as((user) => updateAssignmentRuleForTenant(user, row.id, { isDefault: true }))));
    equal(await live("OPPORTUNITY"), [deal.id], "opportunities keep their own default");
    const [old] = await live("LEAD");
    await as((user) => deleteAssignmentRuleForTenant(user, old));
    await as((user) => restoreItemForTenant(user, "assignment-rule", old));
    equal([await live("LEAD"), (await q(`select "isActive" from "AssignmentRule" where id = $1`, [old]))[0].isActive], [[old], true], "a default rule restored while there is no other is the default again");
    await as((user) => deleteAssignmentRuleForTenant(user, old));
    const next = await rule({ name: "Everyone", isDefault: true });
    const restored: any = await as((user) => restoreItemForTenant(user, "assignment-rule", old));
    equal(await live("LEAD"), [next.id], "restored beside a newer default: the newer one stays the default");
    equal((await q(`select "isActive", "isDefault" from "AssignmentRule" where id = $1`, [old]))[0], { isActive: false, isDefault: false }, "and the restored rule is paused, because it would take every record");
    assert.match(String(restored.notice), /another default assignment rule/i); checks++;

    // ---- Dashboard tabs
    const own = () => defaults("DashboardTab", tenantId, `and "userId" = '${userId}'`);
    await q(`delete from "DashboardTab" where "tenantId" = $1`, [tenantId]);
    await Promise.all(["A", "B", "C", "D"].map((name) => as((user) => tabs.createDashboardTabForTenant(user, name))));
    equal((await own()).length, 1, "four first tabs made at once: one default");
    const list = await as((user) => tabs.listDashboardTabsForTenant(user));
    equal(list.map((tab) => tab.order), [0, 1, 2, 3], "each with its own place");
    await race("dashboard tabs", own, list.map((tab) => () => as((user) => tabs.setDefaultDashboardTabForTenant(user, tab.id))));
    await assert.rejects(as((user) => tabs.setDefaultDashboardTabForTenant(user, randomUUID())), /DASHBOARD_TAB_NOT_FOUND/); checks++;
    equal((await own()).length, 1, "a tab that isn't there leaves the default");
    const [current] = await own();
    await Promise.all([as((user) => tabs.deleteDashboardTabForTenant(user, current)), as((user) => tabs.setDefaultDashboardTabForTenant(user, list.find((tab) => tab.id !== current)!.id))]);
    equal((await own()).length, 1, "the default deleted while another is chosen");
    const colleague = randomUUID();
    await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, status, "updatedAt") select $1, "tenantId", "roleId", $2, 'Asha Agent', 'x', 'ACTIVE', now() from "User" where id = $3`, [colleague, `asha.${colleague.slice(0, 8)}@smoke.invalid`, userId]);
    const theirs = () => defaults("DashboardTab", tenantId, `and "userId" = '${colleague}'`);
    const [given] = await own();
    await as((user) => tabs.transferDashboardTabOwnerForTenant(user, given, colleague));
    equal([await theirs(), (await own()).length], [[given], 1], "a default tab given away: their only tab is their default, and the giver gets another");
    const [second] = await own();
    await as((user) => tabs.transferDashboardTabOwnerForTenant(user, second, colleague));
    equal(await theirs(), [given], "a second one doesn't replace the default they have");

    // ---- Senders
    const senders = ["one", "two", "three"].map((name) => `${name}@smoke.invalid`);
    await race("senders", () => defaults("SenderIdentity"), senders.map((address) => () => as((user) => upsertSenderIdentityForTenant(user, { channel: "EMAIL", name: "Desk", address, isDefault: true } as any))));
    console.log(`One default smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    await removeWorkspaces(q, [tenantId, fresh.tenantId]);
    await direct.end();
    await closePool();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
