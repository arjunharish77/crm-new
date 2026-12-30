/**
 * Local-only real-database check of the list, export and widget gaps closed on 23 Dec 2026: the
 * applications of one lead or opportunity (merged ones too), the team, closed date and case filters,
 * lead sources, the duplicate check while typing, widget totals and funnel flags, a partner's own
 * commission, and report and list files. Temporary tenants, removed afterwards.
 * Run: tsx scripts/list-export-widget-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { listApplications } from "../src/lib/repositories/applications-postgres";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { listCasesForTenant } from "../src/lib/repositories/cases-postgres";
import { listLeadsForTenant } from "../src/lib/repositories/leads-postgres";
import { listOpportunitiesForTenantByType } from "../src/lib/repositories/opportunities-postgres";
import { getDashboardWidgetDataForTenant } from "../src/lib/server/crm";
import { createExportRequestForUser, fetchExportRows, processExportRequest } from "../src/lib/server/exports";
import { checkDuplicateLead } from "../src/lib/server/lead-duplicate-check";
import { listLeadSourcesForTenant } from "../src/lib/server/lead-sources";
import { EXPORTABLE_REPORTS, reportExportSheets } from "../src/lib/server/report-export";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ids = (rows: any[]) => rows.map((row) => row.id).sort();
  const sorted = (...values: string[]) => [...values].sort();

  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const both = [tenantId, otherTenantId];
  try {
    for (const id of both) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'List smoke', now())`, [id]);
    // Dubai is UTC+4, so its days start at another time than India's or the server's.
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, JSON.stringify({ advancedReporting: true, payoutsEnabled: true, partnerPortalEnabled: true, opportunityEnabled: true, generalSettings: { timezone: "Asia/Dubai" } })]);
    // Off until a workspace has it; a report of a switched-off module can't be written to a file.
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'INTERNAL_TICKETS', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PORTALS', 'ENABLED')`, [randomUUID(), tenantId]);
    const teams = { a: randomUUID(), b: randomUUID() };
    for (const [name, id] of Object.entries(teams)) await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, $3)`, [id, tenantId, `Team ${name}`]);
    const role = async (permissions: object, tenant = tenantId) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, `Smoke ${id.slice(0, 6)}`, JSON.stringify(permissions)]);
      return id;
    };
    const roles = { OWN: await role({ recordAccess: "OWN", modules: { applications: { read: true } } }), ALL: await role({ recordAccess: "ALL", modules: { applications: { read: true } } }), PARTNER: await role({ recordAccess: "OWN", isPartnerRole: true }) };
    const person = async (label: string, access: keyof typeof roles, managerId: string | null, teamId: string | null) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`, [id, tenantId, `gap.${label}.${id.slice(0, 6)}@smoke.invalid`, label, roles[access], teamId, managerId]);
      return id;
    };
    // manager > repA (team a), repB (team b); stranger (team a) reports to nobody.
    const boss = await person("boss", "ALL", null, null);
    const manager = await person("manager", "OWN", null, null);
    const repA = await person("repA", "OWN", manager, teams.a);
    const repB = await person("repB", "OWN", manager, teams.b);
    const stranger = await person("stranger", "OWN", null, teams.a);
    const partner = await person("partner", "PARTNER", null, null);
    const partner2 = await person("partner2", "PARTNER", null, null);
    await q(`update "User" set "isPartner" = true where id = any($1::text[])`, [[partner, partner2]]).catch(() => undefined);

    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, opportunityObject] = [await object("lead"), await object("opportunity")];
    const typeId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, opportunityObject]);
    // "Parked" closes a deal without a win: no word in its name says lost.
    const stage = async (name: string, order: number, isWon: boolean, isClosed: boolean) => {
      const id = randomUUID();
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isWon", "isClosed", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [id, tenantId, typeId, name, order, isWon, isClosed]);
      return id;
    };
    const stages = { open: await stage("Counselling", 1, false, false), won: await stage("Enrolled", 2, true, true), lost: await stage("Parked", 3, false, true) };

    const lead = async (name: string, ownerId: string, extra: { email?: string; phone?: string; source?: string; mergedIntoId?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", email, phone, source, "mergedIntoId", "updatedAt") values ($1, $2, $3, $4, 'NEW', $5, $6, $7, $8, $9, now())`, [id, tenantId, leadObject, name, ownerId, extra.email ?? null, extra.phone ?? null, extra.source ?? null, extra.mergedIntoId ?? null]);
      return id;
    };
    const leadA = await lead("Asha", repA, { email: "asha@example.invalid", source: "Website" });
    const mergedA = await lead("Asha old", repA, { mergedIntoId: leadA, source: "Website" });
    const leadB = await lead("Bilal", repB, { email: "bilal@example.invalid", source: "website " });
    const leadS = await lead("Sana", stranger, { email: "sana@example.invalid", source: "Referral" });

    const deal = async (title: string, leadId: string, ownerId: string, stageId: string, closedAt: string | null) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", title, "leadId", "ownerId", "opportunityTypeId", "stageId", amount, "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, 1000, now())`, [id, tenantId, opportunityObject, title, leadId, ownerId, typeId, stageId]);
      // The database stamps the moment a deal closes; the test needs its own.
      await q(`update "Opportunity" set "closedAt" = $2 where id = $1`, [id, closedAt]);
      return id;
    };
    const dealOpen = await deal("Open deal", leadA, repA, stages.open, null);
    // 21:00 UTC on 9 Dec is already 01:00 on 10 Dec in Dubai.
    const dealWon = await deal("Won deal", leadB, repB, stages.won, "2026-12-09T21:00:00Z");
    const dealLost = await deal("Lost deal", leadS, stranger, stages.lost, "2026-12-11T10:00:00Z");

    const users: Record<string, any> = {};
    for (const [name, id] of Object.entries({ boss, manager, repA, repB, stranger, partner, partner2 })) users[name] = { ...(await getCurrentUserById(id)) };
    const group = (...conditions: any[]) => [{ logic: "AND", conditions }];

    await runWithTenantContext({ tenantId, userId: null, roleId: null }, async () => {
      // --- 1. Applications of one record ---
      const [catalog, university, program, appStage] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [catalog, tenantId]);
      await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'Smoke university')`, [university, tenantId, catalog]);
      await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, 'Smoke program')`, [program, tenantId, university]);
      await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name) values ($1, $2, $3, 'New')`, [appStage, tenantId, program]);
      let number = 0;
      const application = async (leadId: string, ownerId: string, opportunityId: string | null = null) => {
        const id = randomUUID();
        await q(`insert into "Application" (id, "tenantId", "applicationNumber", "programId", "stageId", "leadId", "opportunityId", "ownerId") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, tenantId, `GAP-${++number}`, program, appStage, leadId, opportunityId, ownerId]);
        return id;
      };
      const appOwn = await application(leadA, repA, dealOpen);
      const appMerged = await application(mergedA, repA);
      const appOther = await application(leadA, stranger);
      await application(leadB, repB);
      const apps = async (user: any, options: object) => { const result: any = await listApplications(user, "", 1, options); return [ids(result.data), result.total]; };
      same(await apps(users.boss, { leadId: leadA }), [sorted(appOwn, appMerged, appOther), 3], "a lead's applications, with those of a lead merged into it");
      same(await apps(users.repA, { leadId: leadA }), [sorted(appOwn, appMerged), 2], "only applications in the person's own scope");
      same(await apps(users.manager, { leadId: leadA }), [sorted(appOwn, appMerged), 2], "a manager sees those of the people below them");
      same(await apps(users.boss, { opportunityId: dealOpen }), [[appOwn], 1], "an opportunity's applications");
      same(await apps(users.repB, { leadId: leadA }), [[], 0], "nothing through a lead they can't open");
      same((await apps(users.boss, { leadId: leadA, limit: 1 }))[1], 3, "the filter is applied before the limit");

      // --- 2 and 4. Closed date and owner's team ---
      const deals = async (user: any, filters: any) => ids(((await listOpportunitiesForTenantByType(user, 50, null, filters)) as any).data);
      same(await deals(users.boss, group({ field: "closedAt", operator: "between", value: ["2026-12-10", "2026-12-10"] })), [dealWon], "a closed day is the workspace's own day");
      same(await deals(users.boss, group({ field: "closedAt", operator: "between", value: ["2026-12-09", "2026-12-09"] })), [], "and not the server's or India's");
      same(await deals(users.boss, group({ field: "closedAt", operator: "between", value: ["2026-12-01", "2026-12-31"] })), sorted(dealWon, dealLost), "open deals have no closed date");
      const inTeam = (teamId: string) => group({ field: "ownerTeamId", operator: "equals", value: teamId });
      const leads = async (user: any, filters: any) => ids(((await listLeadsForTenant(user, 1, 50, filters)) as any).data);
      same(await leads(users.boss, inTeam(teams.a)), sorted(leadA, leadS), "all records: the whole team");
      same(await leads(users.manager, inTeam(teams.a)), [leadA], "a manager: only their own people in that team");
      same(await leads(users.repA, inTeam(teams.a)), [], "staff can't use the team filter");
      same(await deals(users.manager, inTeam(teams.b)), [dealWon], "the same for opportunities");
      same(await deals(users.boss, inTeam(randomUUID())), [], "an unknown team matches nothing");

      // --- 3. Cases ---
      const [openStatus, closedStatus, caseType, casePriority] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await q(`insert into "CaseStatus" (id, "tenantId", name, category) values ($1, $3, 'Open', 'OPEN'), ($2, $3, 'Closed', 'CLOSED')`, [openStatus, closedStatus, tenantId]);
      await q(`insert into "CaseType" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [caseType, tenantId]);
      await q(`insert into "CasePriority" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [casePriority, tenantId]);
      let caseNumber = 0;
      const makeCase = async (ownerId: string | null, createdAt: string, closed: boolean, relatedLeadId: string) => {
        const id = randomUUID();
        await q(`insert into "Case" (id, "tenantId", "caseNumber", subject, "statusId", "ownerId", "typeId", "priorityId", "relatedLeadId", "closedAt", "createdAt", "updatedAt") values ($1, $2, $3, 'Smoke', $4, $5, $6, $7, $8, $9, $10, now())`, [id, tenantId, ++caseNumber, closed ? closedStatus : openStatus, ownerId, caseType, casePriority, relatedLeadId, closed ? "2026-12-20T10:00:00Z" : null, createdAt]);
        return id;
      };
      const caseA = await makeCase(repA, "2026-12-09T21:00:00Z", false, leadA);
      const caseB = await makeCase(repB, "2026-12-15T10:00:00Z", true, leadB);
      const caseNone = await makeCase(null, "2026-12-15T10:00:00Z", false, leadA);
      const cases = async (user: any, filters: object) => ids(((await listCasesForTenant(user, filters)) as any).data);
      same(await cases(users.boss, {}), sorted(caseA, caseB, caseNone), "every case about a lead they can open");
      same(await cases(users.boss, { state: "open" }), sorted(caseA, caseNone), "open cases");
      same(await cases(users.boss, { state: "closed" }), [caseB], "closed cases");
      same(await cases(users.boss, { ownerId: "none" }), [caseNone], "cases nobody owns");
      same(await cases(users.repA, { ownerId: "me" }), [caseA], "my cases");
      same(await cases(users.boss, { queueId: "none" }), sorted(caseA, caseB, caseNone), "cases in no queue");
      same(await cases(users.boss, { createdFrom: "2026-12-10", createdTo: "2026-12-10" }), [caseA], "a created day is the workspace's own day");
      same(await cases(users.boss, { createdFrom: "2026-12-11" }), sorted(caseB, caseNone), "from a day on");
      same(await cases(users.manager, { teamId: teams.b }), [caseB], "the team filter for a manager");
      same(await cases(users.repA, { teamId: teams.a }), [], "not for staff");

      // --- 5. Sources ---
      same(await listLeadSourcesForTenant(users.boss), ["Website", "Referral"], "different sources, most used first, one spelling each");
      same(await listLeadSourcesForTenant(users.stranger), ["Referral"], "only from leads they can see");

      // --- 6. Duplicate check while typing ---
      await q(`insert into "DuplicateRule" (id, "tenantId", entity, name, fields, action) values ($1, $2, 'Lead', 'Same email', $3, 'BLOCK')`, [randomUUID(), tenantId, ["email"]]);
      const own = await checkDuplicateLead(users.repA, { name: "New", email: " ASHA@example.invalid " });
      same([own.rules, own.leads.map((item) => [item.name, item.ownerName, item.same]), own.hiddenMatch], [[{ name: "Same email", blocks: true }], [["Asha", "repA", "email"]], false], "a lead they can open is named");
      const hidden = await checkDuplicateLead(users.repA, { name: "New", email: "sana@example.invalid" });
      same([hidden.rules, hidden.leads, hidden.hiddenMatch], [[{ name: "Same email", blocks: true }], [], true], "a lead they can't open is only that there is one");
      check(!JSON.stringify(hidden).includes("Sana") && !JSON.stringify(hidden).includes(leadS) && !JSON.stringify(hidden).includes("stranger"), "no name, id or owner of it");
      same((await checkDuplicateLead(users.repA, { name: "New", email: "nobody@example.invalid" })).rules, [], "no match, no rule");
      await assert.rejects(lead("Copy", repA, { email: "sana@example.invalid" }), /DUPLICATE_RULE_BLOCK/, "the save says the same"); checks++;

      // --- 7. Widgets ---
      const widget = async (owner: any, type: string, config: object) => {
        const id = randomUUID();
        await q(`insert into "DashboardWidget" (id, "tenantId", "userId", title, type, config, "updatedAt") values ($1, $2, $3, 'Smoke', $4, $5, now())`, [id, tenantId, owner.id, type, JSON.stringify(config)]);
        return getDashboardWidgetDataForTenant(owner, id) as Promise<any>;
      };
      const funnel = await widget(users.boss, "FUNNEL", {});
      same(funnel.map((row: any) => [row.stage, row.count, row.isWon, row.isClosed, row.isLost]), [["Counselling", 1, false, false, false], ["Enrolled", 1, true, true, false], ["Parked", 1, false, true, true]], "stages say themselves whether they are won or lost");
      // Three people with leads; one lead of the three (merged ones apart) has a won deal.
      const share = await widget(users.boss, "STAT", { reportKey: "rep_performance", metric: "conversionRate" });
      check(share > 0 && share < 1, `the share of all leads that converted, not the people's shares added (${share})`);
      const people = await widget(users.boss, "BAR", { reportKey: "rep_performance", metric: "conversionRate", limit: 5 });
      check(people[0].group === "repB" && people[0].value === 1, "bars are ranked by the measure shown");
      const impact = await widget(users.boss, "BAR", { reportKey: "reassignment_impact", metric: "wonConversionRate" });
      check(impact.length > 0 && impact.every((row: any) => row.value === null || (row.value >= 0 && row.value <= 1)), "Reassignment Impact gives shares, not counts");

      // --- A partner's own commission ---
      const cycle = randomUUID();
      await q(`insert into "PayoutCycle" (id, "tenantId", "cycleLabel", "startDate", "endDate") values ($1, $2, 'Dec 2026', '2026-12-01', '2026-12-31')`, [cycle, tenantId]);
      for (const [who, amount, status] of [[partner, 500, "PAID"], [partner2, 9000, "DRAFT"]] as const) {
        await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, who, `Business ${amount}`]);
        await q(`insert into "CommissionLedger" (id, "tenantId", "partnerId", "entryType", "commissionAmount") values ($1, $2, $3, 'EARNED', $4)`, [randomUUID(), tenantId, who, amount]);
        await q(`insert into "Payout" (id, "tenantId", "payoutCycleId", "partnerId", "totalCommissionAmount", status) values ($1, $2, $3, $4, $5, $6)`, [randomUUID(), tenantId, cycle, who, amount, status]);
      }
      const commission = { reportKey: "commission_payout_summary", metric: "totals.netCommission" };
      same(await widget(users.partner, "STAT", commission), 500, "a partner's own commission");
      same(await widget(users.partner2, "STAT", commission), 9000, "and the other partner's own");
      same(await widget(users.partner, "BAR", { ...commission, metric: "payoutStatusCounts" }), [{ group: "PAID", value: 1 }], "own payouts only");
      same(await widget(users.partner, "BAR", { ...commission, metric: "netCommission" }), [{ group: "Business 500", value: 500 }], "one row, their own");
      await assert.rejects(widget(users.partner, "STAT", { reportKey: "rep_performance", metric: "wonOpportunities" }), (error: any) => error?.name === "AccessDeniedError", "no other report opens for a partner"); checks++;

      // --- Report and list files ---
      const admin = { ...users.boss, isTenantAdmin: true };
      for (const key of EXPORTABLE_REPORTS) {
        try {
          for (const mode of ["data", "words"] as const) {
            const { title, sheets } = await reportExportSheets(admin, key, { from: "2026-12-01", to: "2026-12-31" }, "Asia/Dubai", mode);
            assert.ok(title && title !== "Report", `${key}: a title`);
            for (const sheet of sheets) for (const heading of Object.keys(sheet.rows[0] ?? {})) assert.ok(!/^[a-z]+[A-Z]|_/.test(heading), `${key}: "${heading}" is not a readable column name`);
            assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(JSON.stringify(sheets)), `${key}: no ids in the file`);
          }
        } catch (error) {
          // A module that is off in this build refuses; anything else is a failure.
          if (!(error instanceof Error && /^(MODULE_DISABLED|FEATURE_DISABLED)/.test(error.message))) throw error;
          console.log(`  ${key}: ${error.message}`);
        }
        checks++;
      }
      await assert.rejects(createExportRequestForUser(users.repA, { moduleName: "REPORTS", filters: { reportKind: "INBUILT", reportKey: "lead_source_roi" } }), (error: any) => error?.name === "AccessDeniedError", "a refused report is refused at once"); checks++;
      same(Number((await q(`select count(*) from "ExportRequest" where "tenantId" = $1`, [tenantId])).rows[0].count), 0, "and leaves no export behind");
      const files = async (module: any, filters: any) => (await fetchExportRows(users.boss, module, { urlFilters: JSON.stringify(filters) })).map((row: any) => row["Lead Name"] ?? row.Opportunity).sort();
      same(await files("OPPORTUNITIES", group({ field: "closedAt", operator: "between", value: ["2026-12-10", "2026-12-10"] })), ["Won deal"], "the file has the rows the closed date filter shows");
      same(await files("LEADS", inTeam(teams.b)), ["Bilal"], "and the team filter's");
      same(await files("OPPORTUNITIES", group({ field: "stageCategory", operator: "equals", value: "WON" })), ["Won deal"], "and the outcome filter's");
    });
    // A list longer than one file holds: the file, its record and the message say it stopped.
    await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "createdBy", "isPublic", "updatedAt") select gen_random_uuid(), $1, 'Long ' || n, 'LEADS', '{}', $2, true, now() from generate_series(1, 25001) n`, [tenantId, boss]);
    const waiting = { id: randomUUID() }; // not queued: this check needs no Redis
    await q(`insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", "exportType", status, filters, columns, metadata, "queuedAt", "updatedAt") values ($1, $2, $3, 'REPORTS', 'CSV', 'QUEUED', '{}', '[]', '{}', now(), now())`, [waiting.id, tenantId, boss]);
    const done: any = await processExportRequest(waiting.id);
    same([done.status, Number(done.recordCount), done.metadata.cut], ["COMPLETED", 25_000, { kind: "rows", most: 25_000 }], "a file that stopped at the limit is marked");
    const file = (await q(`select "originalFilename" from "FileObject" where id = $1`, [done.fileObjectId])).rows[0];
    check(file.originalFilename.includes("-first-25000-rows-"), "its name says so");
    const message = (await q(`select message from "Notification" where "tenantId" = $1 and data->>'exportRequestId' = $2`, [tenantId, waiting.id])).rows[0];
    check(message.message.includes("Only the first 25,000 rows"), "and so does the message");
    console.log(`list-export-widget-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["ExportRequest", "DashboardWidget", "Payout", "CommissionLedger", "PartnerProfile", "PayoutCycle", "Application", "ApplicationStage", "Program", "University", "ProductCatalog", "CaseAssignmentLog", "Case", "CaseStatus", "CaseType", "CasePriority", "DuplicateRule", "OpportunityStageHistory", "Opportunity"]) {
      await q(`delete from "${table}" where "tenantId" = any($1::text[])`, [both]).catch(() => undefined);
    }
    await q(`update "Lead" set "mergedIntoId" = null where "tenantId" = any($1::text[])`, [both]).catch(() => undefined);
    await q(`delete from "Lead" where "tenantId" = any($1::text[])`, [both]).catch(() => undefined);
    await q(`delete from "StageDefinition" where "opportunityTypeId" in (select id from "OpportunityType" where "tenantId" = any($1::text[]))`, [both]).catch(() => undefined);
    for (const table of ["OpportunityType", "ObjectDefinition", "AuditLog", "User", "Role", "Team", "TenantConfig"]) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [both]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [both]).catch(() => undefined);
    await pool.end();
  }
}

// Ends the process itself: with Redis on (CI), the rate limiter and job queues keep a connection open.
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
