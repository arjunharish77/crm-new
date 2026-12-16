/**
 * Local-only real-database check of call dispositions (owner decisions, 16 Dec 2026):
 *   - an outcome with its own sub-outcomes, per-outcome field rules and lead status / stage mapping;
 *   - an added field that writes into a lead field;
 *   - logging creates a "Call Disposition" activity on the lead (and opportunity) timeline;
 *   - with the workspace switch on, the lead status, the opportunity stage and the mapped field are
 *     updated; off, nothing but the outcome is recorded;
 *   - a missing mandatory field and a missing required sub-outcome are refused;
 *   - recent outcomes carry the lead's name (was "Unlinked").
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/call-disposition-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import {
  createDispositionFieldForTenant,
  createDispositionGroupForTenant,
  createDispositionOutcomeForTenant,
  listCallDispositionsForTenant,
  logCallDispositionForTenant,
  updateDispositionSettingsForTenant,
} from "../src/lib/server/dispositions";
import { listLeadStatusesForTenant } from "../src/lib/repositories/lead-statuses-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const rejects = async (run: () => Promise<unknown>, test: (error: any) => boolean, label: string) => {
    await assert.rejects(run, test, label);
    checks++;
  };

  const tenantId = randomUUID();
  const now = new Date().toISOString();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Disposition smoke', now())`, [tenantId]);
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, $4, $4)`, [id, tenantId, name, now]);
      return id;
    };
    const leadObject = await object("lead");
    const opportunityObject = await object("opportunity");
    await object("activity");
    const permissions = { recordAccess: "ALL", modules: { leads: "full", opportunities: "full" } };
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke rep', $3, now())`, [roleId, tenantId, permissions]);
    const userId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Rep', 'x', $4, now())`, [userId, tenantId, `cd.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    const user = { id: userId, tenantId, role: { permissions } } as any;
    const admin = { ...user, isTenantAdmin: true };
    await listLeadStatusesForTenant(user);

    const leadId = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $3, 'Asha', 'NEW', $4, now())`, [leadId, tenantId, leadObject, userId]);
    const opportunityType = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'MBA', now())`, [opportunityType, tenantId, opportunityObject]);
    const [stageNew, stageApplied] = [randomUUID(), randomUUID()];
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now()), ($4, $2, $3, 'Applied', 2, now())`, [stageNew, tenantId, opportunityType, stageApplied]);
    const opportunityId = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Asha MBA', $7, $7, now())`, [opportunityId, tenantId, opportunityObject, leadId, opportunityType, stageNew, userId]);

    // Setup: an added field that writes into the lead's company, an outcome with its own sub-outcome.
    const field: any = await createDispositionFieldForTenant(admin, { label: "Employer", type: "TEXT", targetEntity: "LEAD", targetField: "company" });
    check(field.key === "employer", "an added field gets a key from its name");
    const group: any = await createDispositionGroupForTenant(admin, { name: "Sales" });
    const interested: any = await createDispositionOutcomeForTenant(admin, group.id, {
      name: "Interested",
      fieldSettings: { employer: "REQUIRED", notes: "SHOWN" },
      leadStatusKey: "QUALIFIED",
      opportunityStages: { [opportunityType]: stageApplied },
      subOutcomeRequired: true,
    });
    const fees: any = await createDispositionOutcomeForTenant(admin, group.id, { name: "Wants fee details", parentOutcomeId: interested.id, fieldSettings: null, leadStatusKey: null, opportunityStages: null });
    check(interested.leadStatusKey === "QUALIFIED" && interested.fieldSettings.employer === "REQUIRED", "the outcome keeps its field rules and mapping");
    check(JSON.stringify(interested.requiredFields) === "[]", "requiredFields follows the built-in mandatory ones (none here)");

    // Refusals.
    await rejects(() => logCallDispositionForTenant(user, { dispositionOutcomeId: interested.id, leadId }), (error) => error.message === "DISPOSITION_SUB_OUTCOME_REQUIRED", "an outcome with sub-outcomes needs one picked");
    await rejects(() => logCallDispositionForTenant(user, { dispositionOutcomeId: fees.id, leadId }), (error) => error.userMessage === "Employer is required for this outcome.", "a missing mandatory added field is refused");

    // Switch off: recorded, nothing updated.
    const quiet: any = await logCallDispositionForTenant(user, { dispositionOutcomeId: fees.id, leadId, notes: "Call me tomorrow", fieldValues: { employer: "Infosys" } });
    const leadAfterQuiet = (await q(`select status, company from "Lead" where id = $1`, [leadId])).rows[0];
    check(leadAfterQuiet.status === "NEW" && !leadAfterQuiet.company, "with the switch off the lead is not changed");
    check(quiet.mapping.lead === "off", "and the answer says so");
    const quietActivity = (await q(`select a.notes, t.name, t."isSystem" from "CallDisposition" cd join "Activity" a on a.id = cd."dispositionActivityId" join "ActivityType" t on t.id = a."typeId" where cd.id = $1`, [quiet.id])).rows[0];
    check(quietActivity?.name === "Call Disposition" && quietActivity.isSystem, "a Call Disposition activity is created");
    check(String(quietActivity.notes).includes("Outcome: Interested > Wants fee details") && String(quietActivity.notes).includes("Employer: Infosys"), "with the outcome and answers in it");
    check((await q(`select "fieldValues" from "CallDisposition" where id = $1`, [quiet.id])).rows[0].fieldValues.employer === "Infosys", "the added field's answer is stored");

    // Switch on, logged from the opportunity: stage moves, the lead gets the status and the field.
    await updateDispositionSettingsForTenant(admin, { mappingEnabled: true });
    const mapped: any = await logCallDispositionForTenant(user, { dispositionOutcomeId: fees.id, opportunityId, fieldValues: { employer: "Wipro" } });
    const leadAfter = (await q(`select status, company from "Lead" where id = $1`, [leadId])).rows[0];
    check(leadAfter.status === "QUALIFIED", "the opportunity's lead gets the outcome's status (sub-outcome uses its outcome's)");
    check(leadAfter.company === "Wipro", "and the mapped field");
    check((await q(`select "stageId" from "Opportunity" where id = $1`, [opportunityId])).rows[0].stageId === stageApplied, "the opportunity moves to the mapped stage for its type");
    check(mapped.mapping.lead === "updated" && mapped.mapping.opportunity === "updated", "the answer reports both updates");
    const mappedActivity = (await q(`select "leadId", "opportunityId" from "Activity" where id = (select "dispositionActivityId" from "CallDisposition" where id = $1)`, [mapped.id])).rows[0];
    check(mappedActivity.leadId === leadId && mappedActivity.opportunityId === opportunityId, "the activity shows on both the lead and the opportunity");

    // Recent outcomes carry names.
    const recent: any[] = await listCallDispositionsForTenant(user, { createdBy: userId });
    check(recent.length === 2 && recent.every((row) => row.leadName === "Asha" && row.parentOutcomeName === "Interested"), "recent outcomes name the lead and the parent outcome");

    console.log(`call-disposition-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
