/**
 * Local-only real-database check that a lead can only be given to an active person of its own workspace, and
 * that an owner's name is never read across workspaces (audit of January 2027, AUTHZ-04). Two temporary
 * workspaces. A person who may edit leads sets the owner of a lead to: a user of the other workspace, a
 * deactivated colleague, a deleted colleague, an id nobody has (all refused, with a sentence for the person),
 * a colleague (saved), nobody (saved). Then an owner id of the other workspace is put on a lead, an
 * opportunity and a task directly in the database, as an older version could have left it, and the lists and
 * the record pages are read: the other workspace's name and email never come back.
 *
 * Run it on a DISPOSABLE cluster:   tsx scripts/lead-owner-workspace-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { FieldRuleError } from "../src/lib/field-rules";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createLeadForTenant, getLeadForTenant, listLeadsForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { getOpportunityForTenant, listOpportunitiesForTenant } from "../src/lib/repositories/opportunities-postgres";
import { listTasksForTenant } from "../src/lib/repositories/tasks-postgres";
import { serverError } from "../src/lib/server/http";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspaces were not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    // On GitHub Actions the default port is CI's own throwaway database (the "Database smoke tests" step).
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };

  const [tenantId, otherTenantId] = [randomUUID(), randomUUID()];
  const n = String(Date.now()).slice(-6) + String(process.pid % 100).padStart(2, "0");
  // Words nobody would write by chance: finding one in an answer is a finding.
  const OTHER_NAME = `Zeno Otherside ${n}`, OTHER_EMAIL = `zeno.otherside.${n}@smoke.invalid`;
  try {
    for (const [id, name] of [[tenantId, `Owner smoke ${n}`], [otherTenantId, `Owner smoke other ${n}`]]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata" }, opportunityEnabled: true }]);
    }
    const person = async (tenant: string, name: string, email: string, permissions: Record<string, unknown>, more: { status?: string; deleted?: boolean } = {}) => {
      const [id, roleId] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `${name} role ${id.slice(0, 4)}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "deletedAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`, [id, tenant, email, name, roleId, more.status ?? "ACTIVE", more.deleted ? new Date() : null]);
      return id;
    };
    const ALL = { modules: { admin: "full", leads: "full", opportunities: "full", tasks: "full" }, recordAccess: "ALL", isTenantAdmin: true };
    const admin = (await getCurrentUserById(await person(tenantId, "Asha Admin", `asha.${n}@smoke.invalid`, ALL))) as any;
    const colleague = await person(tenantId, "Kiran Colleague", `kiran.${n}@smoke.invalid`, { modules: { leads: "full" }, recordAccess: "OWN" });
    const left = await person(tenantId, "Left Colleague", `left.${n}@smoke.invalid`, { modules: { leads: "full" }, recordAccess: "OWN" }, { status: "INACTIVE" });
    const removed = await person(tenantId, "Removed Colleague", `removed.${n}@smoke.invalid`, { modules: { leads: "full" }, recordAccess: "OWN" }, { deleted: true });
    const outsider = await person(otherTenantId, OTHER_NAME, OTHER_EMAIL, ALL);
    const as = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: admin.id, roleId: admin.roleId ?? null }, run);
    const ownerOf = async (id: string) => (await q(`select "ownerId" from "Lead" where id = $1`, [id]))[0].ownerId as string | null;

    const lead = await as(() => createLeadForTenant(admin, { name: `Owner smoke lead ${n}` }, null, undefined, { ownerId: admin.id }));

    // ---- The owner of a lead can only become an active person of the same workspace ----
    const SENTENCE = "Choose an active person of this workspace as the owner.";
    for (const [who, label] of [[outsider, "a user of another workspace"], [left, "a deactivated colleague"], [removed, "a deleted colleague"], [randomUUID(), "an id nobody has"]] as const) {
      const error = await as(() => updateLeadForTenant(admin, lead.id, { ownerId: who })).then(() => null, (caught) => caught);
      ok(error instanceof FieldRuleError, `${label} is refused as the owner`);
      equal([error.message, error.fieldErrors], [SENTENCE, { ownerId: SENTENCE }], `${label}: the refusal says what to do, beside the Owner field`);
      equal(await ownerOf(lead.id), admin.id, `${label}: the lead keeps its owner`);
    }
    // What the address PATCH /api/leads/{id} answers with for that refusal.
    const answer = serverError("Failed to update lead", new FieldRuleError({ ownerId: SENTENCE }));
    equal([answer.status, (await answer.json()).message], [400, SENTENCE], "the address answers 400 with that sentence");
    // Nothing else of the same request is saved either.
    await as(() => updateLeadForTenant(admin, lead.id, { company: "Should not be saved", ownerId: outsider })).catch(() => undefined);
    equal((await q(`select company from "Lead" where id = $1`, [lead.id]))[0].company, null, "a refused owner saves nothing else of the request");

    const given = await as(() => updateLeadForTenant(admin, lead.id, { ownerId: colleague }));
    equal([given?.ownerId, await ownerOf(lead.id)], [colleague, colleague], "a colleague becomes the owner");
    equal((await as(() => updateLeadForTenant(admin, lead.id, { ownerId: colleague, company: "Rao Traders" })))?.company, "Rao Traders", "the same owner sent again is fine");
    await as(() => updateLeadForTenant(admin, lead.id, { ownerId: null }));
    equal(await ownerOf(lead.id), null, "a lead can be left without an owner");
    // A form that sends the whole lead back doesn't fail because its owner has left since.
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [lead.id, left]);
    equal((await as(() => updateLeadForTenant(admin, lead.id, { ownerId: left, company: "Rao and Sons" })))?.company, "Rao and Sons", "an owner who has left since stays until someone changes the owner");

    // ---- An owner id of another workspace, left by an older version, never brings that user's name or email ----
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [lead.id, outsider]);
    const objectId = randomUUID(), typeId = randomUUID(), stageId = randomUUID(), opportunityId = randomUUID(), taskId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'opportunity', 'opportunity', now()) on conflict do nothing`, [objectId, tenantId]);
    const opportunityObject = (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = 'opportunity'`, [tenantId]))[0].id;
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, opportunityObject]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'Applied', 1, now())`, [stageId, tenantId, typeId]);
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now())`, [opportunityId, tenantId, opportunityObject, lead.id, typeId, stageId, `Owner smoke deal ${n}`, outsider]);
    await q(`insert into "Task" (id, "tenantId", title, "ownerId", "createdBy", "leadId", "updatedAt") values ($1, $2, $3, $4, $4, $5, now())`, [taskId, tenantId, `Owner smoke task ${n}`, outsider, lead.id]);

    const answers = {
      "the lead list": await as(() => listLeadsForTenant(admin, 1, 50)),
      "the lead page": await as(() => getLeadForTenant(admin, lead.id)),
      "the opportunity list": await as(() => listOpportunitiesForTenant(admin, 50)),
      "the opportunity page": await as(() => getOpportunityForTenant(admin, opportunityId)),
      "the task list": await as(() => listTasksForTenant(admin, {})),
    };
    for (const [place, answer] of Object.entries(answers)) {
      const text = JSON.stringify(answer);
      ok(text.includes(`Owner smoke ${place.includes("task") ? "task" : place.includes("opportunity") ? "deal" : "lead"} ${n}`), `${place} holds the record`);
      equal([text.includes(OTHER_NAME), text.includes(OTHER_EMAIL)], [false, false], `${place} never names a user of another workspace`);
    }
    // A colleague's name still comes back.
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [lead.id, colleague]);
    await q(`update "Opportunity" set "ownerId" = $2 where id = $1`, [opportunityId, colleague]);
    await q(`update "Task" set "ownerId" = $2 where id = $1`, [taskId, colleague]);
    ok(JSON.stringify(await as(() => listLeadsForTenant(admin, 1, 50))).includes("Kiran Colleague"), "the lead list names an owner of this workspace");
    ok(JSON.stringify(await as(() => listOpportunitiesForTenant(admin, 50))).includes("Kiran Colleague"), "the opportunity list names an owner of this workspace");
    ok(JSON.stringify(await as(() => listTasksForTenant(admin, {}))).includes("Kiran Colleague"), "the task list names an owner of this workspace");

    console.log(`Lead owner workspace smoke: ${checks} checks passed.`);
  } finally {
    await removeWorkspaces(q, [tenantId, otherTenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
