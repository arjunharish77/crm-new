/**
 * Local-only real-database check of contextual prefill (C3, C5, C10):
 *   - an application started by an all-records user for a counsellor's student is owned by the counsellor;
 *   - options imply the program from the opportunity's type;
 *   - a case from an opportunity gets the lead and the lead's contact details; a foreign case type is refused;
 *   - an unmatched call can be seen by the agent, not by another rep, links to a lead with a Call activity,
 *     and an outcome logged for the call takes the call's lead and activity.
 * Temporary workspace, removed afterwards. Run: npx tsx scripts/contextual-prefill-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createTenantRole, createTenantScopedUser } from "../src/lib/server/admin";
import { createLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { createOpportunityForTenant } from "../src/lib/repositories/opportunities-postgres";
import { createCatalogEntityForTenant } from "../src/lib/repositories/catalog-postgres";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { applicationOptions, createApplication } from "../src/lib/repositories/applications-postgres";
import { createCaseForTenant } from "../src/lib/repositories/cases-postgres";
import { createTelephonyCallLogForTenant } from "../src/lib/server/crm";
import { getCallLogForUser, linkCallLogToLead } from "../src/lib/server/call-log-access";
import { createDispositionGroupForTenant, createDispositionOutcomeForTenant, logCallDispositionForTenant } from "../src/lib/server/dispositions";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const stamp = randomUUID().slice(0, 8);
  const { tenantId, userId: adminId } = await createTenantWithAdmin({ name: `Prefill smoke ${stamp}`, adminName: "Smoke Admin", adminEmail: `prefill.${stamp}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  try {
    const admin: any = await getCurrentUserById(adminId);
    const counsellorRole = await createTenantRole(tenantId, { name: "Counsellor", permissions: { recordAccess: "OWN", modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", applications: { read: true, create: true, update: true } } } } as any);
    const mkUser = async (name: string) => ((await createTenantScopedUser(tenantId, { name, email: `${name.toLowerCase()}.${stamp}@smoke.invalid`, password: "Smoke-Pass-2026!", roleId: counsellorRole.id } as any)) as any).id as string;
    const priyaId = await mkUser("Priya");
    const otherId = await mkUser("Other");
    const priya: any = await getCurrentUserById(priyaId);
    const other: any = await getCurrentUserById(otherId);

    const university = await createCatalogEntityForTenant(admin, "universities", { name: "University 3" });
    const program = await createCatalogEntityForTenant(admin, "programs", { name: "MBA", level: "POSTGRADUATE", parentId: university.id });
    await createCatalogEntityForTenant(admin, "application-stages", { name: "Application started", order: 1, parentId: program.id });
    const type = await createOpportunityTypeConfigForTenant(admin, { name: "University 3 – MBA", programId: program.id });

    const lead = await createLeadForTenant({ ...admin, bulkCreate: true }, { name: "Aarav Sharma", email: `aarav.${stamp}@x.example`, phone: "+919812345678" });
    await q(`update "Lead" set "ownerId" = $1 where id = $2`, [priyaId, lead.id]);
    const opportunity: any = await createOpportunityForTenant(admin, { leadId: lead.id, opportunityTypeId: type.id, title: "University 3 – MBA 2026" });
    // Created by the admin it has no owner; give it to the counsellor so an own-records user can see it.
    await q(`update "Opportunity" set "ownerId" = $1 where id = $2`, [priyaId, opportunity.id]);

    // C5
    const options = await applicationOptions(admin, "", null, lead.id, opportunity.id);
    check(options.implied.programId === program.id && options.implied.opportunityId === opportunity.id, "options imply the program from the opportunity's type");
    const fromLead = await applicationOptions(priya, "", null, lead.id, null);
    check(fromLead.implied.opportunityId === opportunity.id, "a lead with one open opportunity implies it");
    const stageId = (await q(`select id from "ApplicationStage" where "programId" = $1`, [program.id])).rows[0].id;
    const created = await createApplication(admin, { leadId: lead.id, programId: program.id, stageId, opportunityId: opportunity.id, requestKey: randomUUID() });
    check(created.record?.ownerId === priyaId, "the counsellor who owns the lead owns the application");
    check(created.record?.opportunityTitle === "University 3 – MBA 2026", "the application carries the opportunity title");
    const own = await createApplication(priya, { leadId: lead.id, programId: program.id, stageId, requestKey: randomUUID() });
    check(own.record?.ownerId === priyaId, "an own-records counsellor owns what they start");

    // C10
    const theCase: any = await createCaseForTenant(admin, { subject: "Fee receipt", relatedOpportunityId: opportunity.id });
    check(theCase.relatedLeadId === lead.id, "a case from an opportunity is linked to its lead");
    check(theCase.requesterName === "Aarav Sharma" && theCase.requesterPhone === "+919812345678", "the lead is the requester (name and E.164 phone)");
    const parent: any = await createCaseForTenant(admin, { subject: "Hostel", relatedLeadId: lead.id, requesterName: "Mr Sharma" });
    check(parent.requesterName === "Mr Sharma" && !parent.requesterEmail, "a named requester gets nothing copied");
    const foreignType = (await q(`select id from "CaseType" where "tenantId" <> $1 limit 1`, [tenantId])).rows[0]?.id;
    if (foreignType) {
      await assert.rejects(createCaseForTenant(admin, { subject: "x", typeId: foreignType }), /CASE_CONFIG_INVALID/);
      checks++;
    }

    // C3
    const call: any = await createTelephonyCallLogForTenant(admin, { direction: "INBOUND", fromNumber: "+919898989898", status: "missed", agentId: priyaId, callId: `smoke-${stamp}` });
    check((await getCallLogForUser(priya, call.id)).terminal, "the agent sees the call and that it ended");
    await assert.rejects(getCallLogForUser(other, call.id), /FORBIDDEN/); checks++;
    const linked = await linkCallLogToLead(priya, call.id, lead.id);
    check(linked.leadId === lead.id && linked.activityId, "the unmatched call is linked and gets a Call activity");
    const group = await createDispositionGroupForTenant(admin, { name: "Admissions" });
    const noAnswer = await createDispositionOutcomeForTenant(admin, group.id, { name: "No answer" });
    const disposition = await logCallDispositionForTenant(priya, { callLogId: call.id, dispositionOutcomeId: noAnswer.id });
    check(disposition.leadId === lead.id && disposition.activityId === linked.activityId, "the outcome takes the call's lead and activity");

    console.log(`contextual-prefill-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    await q(`delete from "UserSession" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    await q(`delete from "PasswordHistory" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
