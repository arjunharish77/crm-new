/**
 * Local-only real-database check of the owner rule (owner decision, 16 Dec 2026):
 *   - a lead a signed-in user creates in the CRM is owned by them, even when an assignment rule
 *     matches, and an "Own records" rep can see the lead they just created;
 *   - a lead created without that (public forms, API keys, website push, imports) still goes
 *     through assignment rules;
 *   - the same for opportunities.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/creator-owner-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createLeadForTenant, getLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { createOpportunityForTenant, getOpportunityForTenant } from "../src/lib/repositories/opportunities-postgres";
import { searchTenantData } from "../src/lib/server/crm";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const ownerOf = async (table: "Lead" | "Opportunity", id: string) => (await q(`select "ownerId" from "${table}" where id = $1`, [id])).rows[0]?.ownerId ?? null;

  const tenantId = randomUUID();
  const now = new Date().toISOString();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Creator owner smoke', now())`, [tenantId]);
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, $4, $4)`, [id, tenantId, name, now]);
      return id;
    };
    await object("lead");
    const opportunityObject = await object("opportunity");
    const opportunityType = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [opportunityType, tenantId, opportunityObject]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [randomUUID(), tenantId, opportunityType]);

    const permissions = { recordAccess: "OWN", modules: { leads: "write", opportunities: "write" } };
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke own', $3, now())`, [roleId, tenantId, permissions]);
    const person = async (label: string) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `${label}.${id.slice(0, 8)}@smoke.invalid`, label, roleId]);
      return { id, tenantId, role: { permissions } } as any;
    };
    const rep = await person("rep");
    const colleague = await person("colleague");

    // An assignment rule that sends every lead and opportunity to the colleague.
    for (const entityType of ["LEAD", "OPPORTUNITY"]) {
      const ruleId = randomUUID();
      await q(`insert into "AssignmentRule" (id, "tenantId", name, "entityType", priority, strategy, "isActive", "updatedAt") values ($1, $2, $3, $4, 1, 'ROUND_ROBIN', true, now())`, [ruleId, tenantId, `All to colleague (${entityType})`, entityType]);
      await q(`insert into "DistributionTarget" (id, "tenantId", "ruleId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, ruleId, colleague.id]);
    }

    // Leads.
    const inCrm: any = await createLeadForTenant(rep, { name: "Created in the CRM" }, null, undefined, { creatorOwns: true });
    check((await ownerOf("Lead", inCrm.id)) === rep.id, "a lead created in the CRM is owned by its creator");
    check(inCrm.ownerId === rep.id, "the created lead comes back with its owner");
    check(!!(await getLeadForTenant(rep, inCrm.id)), "an Own-records rep can open the lead they just created");
    const fromForm: any = await createLeadForTenant(rep, { name: "Arrived without a user" });
    check((await ownerOf("Lead", fromForm.id)) === colleague.id, "a lead created without creatorOwns still goes through assignment rules");
    check(!(await getLeadForTenant(rep, fromForm.id)), "and the rep (Own records) doesn't see a lead the rule gave to someone else");

    // Opportunities.
    const opportunity: any = await createOpportunityForTenant(rep, { title: "Created in the CRM", leadId: inCrm.id, opportunityTypeId: opportunityType }, undefined, { creatorOwns: true });
    check((await ownerOf("Opportunity", opportunity.id)) === rep.id, "an opportunity created in the CRM is owned by its creator");
    const ruled: any = await createOpportunityForTenant(rep, { title: "Arrived without a user", leadId: inCrm.id, opportunityTypeId: opportunityType });
    check((await ownerOf("Opportunity", ruled.id)) === colleague.id, "an opportunity created without creatorOwns still goes through assignment rules");

    // Permission template actions: an opportunity type whose View isn't allowed is left out (real SQL).
    const allPermissions = { recordAccess: "ALL", modules: { leads: "write", opportunities: "write" } };
    const viewer = { id: colleague.id, tenantId, role: { permissions: allPermissions } } as any;
    const blind = { ...viewer, permissionTemplates: [{ permissions: { actions: { [`opportunity:${opportunityType}`]: { view: false } } } }] };
    check(!!(await getOpportunityForTenant(viewer, opportunity.id)), "All-records access opens the opportunity");
    check(!(await getOpportunityForTenant(blind, opportunity.id)), "a template without View for its type hides it");
    const found: any = await searchTenantData(viewer, "Created in the CRM");
    const hidden: any = await searchTenantData(blind, "Created in the CRM");
    check(found.opportunities.some((row: any) => row.id === opportunity.id) && !hidden.opportunities.some((row: any) => row.id === opportunity.id), "and global search leaves it out too");

    console.log(`creator-owner-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
