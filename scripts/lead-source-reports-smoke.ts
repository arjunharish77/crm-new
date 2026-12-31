/**
 * Local-only real-database check of the figures of the Lead sources report and the spend in "Return by lead source"
 * (docs/crm/LEAD_SOURCES_PLAN.md), each against numbers worked out by hand. Temporary tenants.
 * Run: tsx scripts/lead-source-reports-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getLeadSourceRoiReportForTenant } from "../src/lib/server/inbuilt-reports";
import { refreshTenantModuleHealth } from "../src/lib/server/module-health";
import { getMoreReportForTenant } from "../src/lib/server/reports/more";
import type { ReportFilters } from "../src/lib/server/report-scope";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
type Row = Record<string, any>;
const NOW = new Date("2026-07-20T06:00:00Z"); // 20 July, 11:30 in India

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool(), q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as Row[];
  let checks = 0;
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  const tenants = [randomUUID(), randomUUID()], [tenantId, otherId] = tenants, adminId = randomUUID(), object = randomUUID(), leadObject = randomUUID(), type = randomUUID(), open = randomUUID(), won = randomUUID();
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'The school', now())`, [id]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", currency: "INR" } }]);
    const role = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', $3, now())`, [role, tenantId, {}]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Admin', 'x', $4, 'ACTIVE', now())`, [adminId, tenantId, `admin.${adminId.slice(0, 8)}@smoke.invalid`, role]);
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, 'opportunity', 'Opportunity', false, now(), now()), ($3, $2, 'lead', 'Lead', false, now(), now())`, [object, tenantId, leadObject]);
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [type, tenantId, object]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, 'New', 1, false, false, now()), ($4, $2, $3, 'Enrolled', 2, true, true, now())`, [open, tenantId, type, won]);

    const source = async (name: string, kind: string, settings: Row = {}, more: { active?: boolean; removed?: boolean; tenant?: string; error?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "CaptureSource" (id, "tenantId", kind, name, "isActive", settings, "archivedAt", "lastError") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, more.tenant ?? tenantId, kind, name, more.active ?? true, settings, more.removed ? NOW : null, more.error ?? null]);
      return id;
    };
    const lead = async (at: string, leadSource: string, deleted = false) => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "ownerId", "createdAt", "updatedAt", "deletedAt") values ($1, $2, $7, 'Demo Student', $3, $4, $5, $5, $6)`, [id, tenantId, leadSource, adminId, at, deleted ? NOW : null, leadObject]); return id; };
    const deal = async (leadId: string, stage: string, amount: number, at: string) => { const id = randomUUID(); await q(`insert into "Opportunity" (id, "tenantId", "objectId", title, "leadId", "ownerId", "opportunityTypeId", "stageId", amount, "closedAt", "createdAt", "updatedAt") values ($1, $2, $10, 'MBA', $3, $4, $5, $6, $7, $8, $9, $9)`, [id, tenantId, leadId, adminId, type, stage, amount, stage === won ? at : null, at, object]); return id; };
    const event = (sourceId: string | null, way: string, at: string, status: string, more: { lead?: string; result?: string; deal?: string; dealResult?: string; campaign?: Row; tenant?: string; due?: string } = {}) => q(
      `insert into "CaptureEvent" (id, "tenantId", way, "sourceId", status, "leadId", "leadResult", "opportunityId", "opportunityResult", campaign, "createdAt", "nextAttemptAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [randomUUID(), more.tenant ?? tenantId, way, sourceId, status, more.lead ?? null, more.result ?? null, more.deal ?? null, more.dealResult ?? null, more.campaign ?? null, at, more.due ?? null]);
    const cost = (sourceId: string, origin: string, fromDay: string, toDay: string, amount: number, campaign: [string, string] | null = null, clicks: number | null = null, tenant = tenantId) => q(
      `insert into "CaptureSpend" (id, "tenantId", "sourceId", origin, "fromDay", "toDay", amount, "campaignId", "campaignName", clicks) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [randomUUID(), tenant, sourceId, origin, fromDay, toDay, amount, campaign?.[0] ?? "", campaign?.[1] ?? null, clicks]);

    const insta = await source("MBA on Instagram", "META", { leadSource: "Instagram" }), agency = await source("Demo Agency", "AGENCY", { pricePerLead: 150 }, { error: "The key was refused" });
    const quiet = await source("Quiet form", "META"), off = await source("Old form", "META", {}, { active: false }), gone = await source("Removed agency", "AGENCY", {}, { removed: true });
    void quiet; void off;
    const march = { campaignId: "77", campaign: "July intake" }, late = { campaignId: "88" };
    // Instagram, in July: four new leads (one of them in the recycle bin), one again, one waiting, one test.
    const a = await lead("2026-07-01T05:00:00Z", "Instagram"), b = await lead("2026-07-10T05:00:00Z", "Instagram"), c = await lead("2026-07-10T06:00:00Z", "Instagram"), binned = await lead("2026-07-11T05:00:00Z", "Instagram", true);
    // Just after midnight in India on 1 July, still 30 June in UTC.
    const early = await lead("2026-06-30T19:00:00Z", "Instagram"), june = await lead("2026-06-30T18:00:00Z", "Instagram");
    for (const [id, at, campaign] of [[a, "2026-07-01T05:00:00Z", march], [b, "2026-07-10T05:00:00Z", march], [c, "2026-07-10T06:00:00Z", late], [binned, "2026-07-11T05:00:00Z", march], [early, "2026-06-30T19:00:00Z", march], [june, "2026-06-30T18:00:00Z", march]] as const) await event(insta, "META", at, "DONE", { lead: id, result: "CREATED", campaign });
    await event(insta, "META", "2026-07-12T05:00:00Z", "TEST"); await event(insta, "META", "2026-07-12T05:00:00Z", "WAITING", { due: "2026-07-12T05:00:00Z" });
    // The agency: two new, one that Instagram brought first and for whom it makes an opportunity, one refused.
    const e = await lead("2026-07-02T05:00:00Z", "Demo Agency"), f = await lead("2026-07-03T05:00:00Z", "Demo Agency"), dealB = await deal(b, won, 60000, "2026-07-15T05:00:00Z");
    for (const id of [e, f]) await event(agency, "AGENCY", "2026-07-03T05:00:00Z", "DONE", { lead: id, result: "CREATED" });
    await event(agency, "AGENCY", "2026-07-04T05:00:00Z", "REFUSED");
    await event(agency, "AGENCY", "2026-07-14T05:00:00Z", "DONE", { lead: b, result: "UPDATED", deal: dealB, dealResult: "CREATED" });
    await deal(a, open, 40000, "2026-07-02T05:00:00Z"); await deal(e, won, 50000, "2026-07-16T05:00:00Z"); await deal(binned, won, 99000, "2026-07-16T05:00:00Z");
    // A form of the workspace's own has no source.
    await event(null, "FORM", "2026-07-05T05:00:00Z", "DONE", { lead: a, result: "UPDATED" });
    // Costs. A fee of 3,100 for the whole of July is 100 a day, 2,000 up to the 20th. The ads cost 500 and 200; 90 were in June.
    await cost(insta, "TYPED", "2026-07-01", "2026-07-31", 3100); await cost(insta, "META", "2026-07-10", "2026-07-10", 500, ["77", "July intake"], 40); await cost(insta, "META", "2026-07-11", "2026-07-11", 200, ["88", "Late intake"], 5);
    await cost(insta, "META", "2026-06-20", "2026-06-20", 90, ["77", "July intake"], 9); await cost(gone, "TYPED", "2026-07-01", "2026-07-02", 80);
    // Another workspace's.
    const foreign = await source("MBA on Instagram", "META", { leadSource: "Instagram" }, { tenant: otherId }); await cost(foreign, "TYPED", "2026-07-01", "2026-07-01", 7777, null, null, otherId); await event(foreign, "META", "2026-07-05T05:00:00Z", "REFUSED", { tenant: otherId });

    const admin = { id: adminId, tenantId, role: { permissions: {} }, isTenantAdmin: true } as any, head = { id: adminId, tenantId, role: { permissions: { recordAccess: "ALL", modules: { reports: "read", leads: "read", opportunities: "read" } } } } as any;
    const july: ReportFilters = { from: "2026-07-01", to: "2026-07-31", ownerIds: null, teamId: null } as ReportFilters;
    const inside = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: adminId, roleId: null }, work);
    const read = (user: any, filters: ReportFilters, now = NOW) => inside(() => getMoreReportForTenant(user, "lead_sources", filters, now));
    const pick = (row: Row, ...keys: string[]) => keys.map((key) => row[key]);
    const report = await read(admin, july), of = (name: string, from = report) => from.sources.find((row: Row) => row.source === name) as Row;

    same(pick(of("MBA on Instagram"), "received", "newLeads", "again", "refused", "waiting"), [5, 4, 0, 0, 1], "Instagram: the day follows India, the recycle bin and test leads are left out");
    same(pick(of("MBA on Instagram"), "opportunities", "won", "wonValue", "spend"), [2, 1, 60000, 2700], "its opportunities, and the fee up to today with the ads of July");
    same(pick(of("Demo Agency"), "received", "newLeads", "again", "refused"), [4, 2, 1, 1], "the agency");
    same(pick(of("Demo Agency"), "opportunities", "won", "wonValue", "spend"), [2, 2, 110000, 300], "the opportunity it made counts for it too, and a price for each new lead");
    same(pick(of("Removed agency"), "received", "spend", "state", "sourceId"), [0, 80, "Removed", undefined], "a removed one with costs stays, without a link");
    same([!!of("Quiet form"), of("Quiet form").spend, of("Old form")], [true, null, undefined], "one that is on is listed, one that is off and quiet isn't");
    same(pick(report.totals, "received", "newLeads", "again", "refused", "waiting", "opportunities", "won", "wonValue", "spend"), [9, 6, 1, 1, 1, 3, 2, 110000, 3080], "the totals count a shared opportunity once");
    same(report.campaigns.map((row: Row) => pick(row, "campaign", "newLeads", "opportunities", "won", "spend", "clicks")), [["July intake", 3, 2, 1, 500, 40], ["Late intake", 1, 0, 0, 200, 5]], "by campaign, named after the ad account when the lead has only a number");
    same(report.ways.map((row: Row) => pick(row, "way", "received", "newLeads", "again")), [["META", 5, 4, 0], ["AGENCY", 4, 2, 1], ["FORM", 1, 0, 1]], "every way in, forms too");
    same([report.trend.rows.reduce((all: number, row: Row) => all + row.received, 0), report.trend.rows[0].day], [10, "2026-07-01"], "the days add up to everything received");
    same(of("MBA on Instagram", await read(admin, { ...july, from: "2026-07-10", to: "2026-07-11" } as ReportFilters)).spend, 900, "two days: a share of the fee and the ads of those days");
    same(of("MBA on Instagram", await read(admin, { ...july, from: null, to: null } as ReportFilters)).spend, 2790, "all time");
    same(of("MBA on Instagram", await read(admin, july, new Date("2026-09-01T00:00:00Z"))).spend, 3800, "after the month the whole fee");
    same(of("MBA on Instagram", await read(head, july)).sourceId, undefined, "somebody who isn't an admin gets no link to the settings");
    const hidden = await read({ ...head, role: { permissions: { ...head.role.permissions, fieldPermissions: { opportunities: { stageId: "hidden", amount: "hidden" } } } } }, july);
    same(pick(hidden.totals, "opportunities", "won", "wonValue"), [3, 0, null], "a hidden stage says nothing about what was won"); same(hidden.stagesHidden, true, "and the report says so");
    for (const [permissions, label] of [[{ recordAccess: "OWN", modules: { reports: "read" } }, "a counsellor"], [{ recordAccess: "TEAM", modules: { reports: "read" } }, "a team's manager"], [{ recordAccess: "ALL", modules: { reports: "read" }, fieldPermissions: { leads: { source: "hidden" } } }, "somebody who may not see a lead's source"]] as const) {
      await assert.rejects(read({ ...head, role: { permissions } }, july), /REPORT_ACCESS_DENIED|can't open/, label); checks++;
    }

    const roi = await inside(() => getLeadSourceRoiReportForTenant(admin, { ...july, from: null, to: null } as ReportFilters)), row = (name: string) => roi.rows.find((item) => item.source === name)!;
    same([roi.spendAvailable, row("Instagram").spend, row("Demo Agency").spend, row("Removed agency").spend, row("Removed agency").leads], [true, 3890, 300, 80, 0], "Return by lead source: the spend under the Source its leads get, and a row for one that only cost money");
    // That report counts every opportunity that isn't in the recycle bin itself, also when its lead is.
    same([row("Instagram").wonValue, row("Instagram").roi], [159000, (159000 - 3890) / 3890], "and the return");
    const narrow = await inside(() => getLeadSourceRoiReportForTenant(admin, { ...july, from: null, to: null, ownerIds: [adminId] } as ReportFilters));
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'OPPORTUNITIES', 'DISABLED', now())`, [randomUUID(), tenantId]);
    const off2 = await read(admin, july); same([off2.opportunities, "won" in off2.totals, off2.totals.newLeads], [false, false, 6], "Opportunities off: leads and costs without them");
    await q(`delete from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = 'OPPORTUNITIES'`, [tenantId]);
    // A price for each lead beside the ad account's own figures: only for the days those don't cover yet.
    await cost(agency, "META", "2026-07-02", "2026-07-02", 500, ["99", "Theirs"]); same(of("Demo Agency", await read(admin, july)).spend, 800, "leads after the last day that was read cost their price");
    await cost(agency, "META", "2026-07-03", "2026-07-03", 40, ["99", "Theirs"]); same(of("Demo Agency", await read(admin, july)).spend, 540, "leads of a day that was read don't cost twice");
    same([narrow.spendAvailable, narrow.spendLeftOut, narrow.rows.some((item) => "spend" in item)], [false, true, false], "one person's figures come without the workspace's costs");

    const health = (await inside(() => refreshTenantModuleHealth(tenantId))) as Row[], data = health.find((item) => item.moduleKey === "DATA_PLATFORM");
    same([data!.issues.some((item: Row) => /1 lead from a source not yet in the CRM/.test(item.message)), data!.issues.some((item: Row) => /1 lead source reports an error/.test(item.message))], [true, true], "module health says what waits and what fails");
    if (process.env.SAMPLE_FILE) writeFileSync(process.env.SAMPLE_FILE, JSON.stringify(report));
    console.log(`lead-source-reports-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((item) => item.table_name);
    for (const id of tenants) {
      for (let pass = 0; pass < 6; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
