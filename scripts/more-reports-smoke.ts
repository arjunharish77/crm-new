/**
 * Local-only real-database check of the reports on tasks, forms, applications, partners, campaigns,
 * rewards and payout disputes (src/lib/server/reports/more). Random records are written to two
 * temporary workspaces; every figure is then compared with separate SQL that names the people each
 * viewer may see, for an admin, an all-records role, a manager, a team lead, a counsellor, a
 * Payouts role, a partner login and the other workspace, with and without dates and people chosen.
 * Run: tsx scripts/more-reports-smoke.ts   (add ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL to check it with row security on)
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { presentReport } from "../src/lib/report-presentation";
import { reportExportSheets } from "../src/lib/server/report-export";
import { listApplications } from "../src/lib/repositories/applications-postgres";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import type { MoreReportKey } from "../src/lib/more-report-keys";
import { MORE_REPORT_KEYS } from "../src/lib/more-report-keys";
import { updateCallReportSettingsForTenant } from "../src/lib/server/call-report-settings";
import { MORE_PRESENTATIONS } from "../src/lib/more-report-presentation";
import { NO_REPORT_FILTERS, type ReportFilters } from "../src/lib/server/report-scope";
import { getMoreReportForTenant } from "../src/lib/server/reports/more";
import { getCommissionPayoutSummaryReportForTenant, getSlaResponseBreachReportForTenant } from "../src/lib/server/inbuilt-reports";
import { listTasksPageForTenant } from "../src/lib/repositories/tasks-postgres";
import { listLeadsForTenant } from "../src/lib/repositories/leads-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const { Client } = require("pg");

const ZONE = "America/New_York";
type Row = Record<string, any>;

// The same "random" records every run.
let seed = 20261223;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
const chance = (share: number) => random() < share;
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const dayText = (date: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(date);

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl(), process.env.TENANT_DATABASE_URL]) if (url) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  // The local superuser, on the same server and database: it writes the records and reads them past row security.
  const [direct, superuser] = [new URL(d.directDatabaseUrl()), new URL(d.adminDatabaseUrl())];
  superuser.pathname = direct.pathname;
  assert.ok(["localhost", "127.0.0.1"].includes(superuser.hostname) && superuser.port === direct.port, "The admin connection must be the same local server");
  const db = new Client({ connectionString: superuser.toString() });
  await db.connect();
  const q = async (sql: string, values: unknown[] = []): Promise<Row[]> => (await db.query(sql, values)).rows;
  const add = async (table: string, rows: Row[]) => {
    for (let from = 0; from < rows.length; from += 200) {
      const part = rows.slice(from, from + 200);
      const columns = Object.keys(part[0]);
      const values: unknown[] = [];
      const text = part.map((row) => `(${columns.map((column) => { const value = row[column]; values.push(value && typeof value === "object" && !(value instanceof Date) ? JSON.stringify(value) : value); return `$${values.length}`; }).join(",")})`).join(",");
      await q(`insert into "${table}" (${columns.map((column) => `"${column}"`).join(",")}) values ${text}`, values);
    }
  };
  let checks = 0;
  const near = (actual: unknown, expected: unknown, label: string) => {
    const [a, b] = [actual ?? 0, expected ?? 0].map(Number);
    assert.ok(Math.abs(a - b) <= 0.01 * Math.max(1, Math.abs(b) / 1000), `${label}: report ${a}, SQL ${b}`);
    checks++;
  };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };

  const [tenantId, otherId] = [randomUUID(), randomUUID()];
  const tenants = [tenantId, otherId];
  try {
    const seedTenant = async (tenant: string, size: number) => {
      const updatedAt = NOW;
      await add("Tenant", [{ id: tenant, name: "More reports smoke", updatedAt }]);
      await add("TenantConfig", [{ id: randomUUID(), tenantId: tenant, featureFlags: { generalSettings: { timezone: ZONE } } }]);
      const teams = [randomUUID(), randomUUID()];
      await add("Team", teams.map((id, index) => ({ id, tenantId: tenant, name: `Team ${index + 1}` })));
      const role = async (permissions: Row) => { const id = randomUUID(); await add("Role", [{ id, tenantId: tenant, name: `Smoke ${id.slice(0, 6)}`, permissions, updatedAt }]); return id; };
      const modules = { applications: { read: true }, payouts: "none" };
      const roles = {
        admin: await role({ modules: { admin: "full" } }), all: await role({ recordAccess: "ALL", modules }), own: await role({ recordAccess: "OWN", modules }), team: await role({ recordAccess: "TEAM", modules }),
        money: await role({ recordAccess: "OWN", modules: { payouts: "read" } }), partner: await role({ recordAccess: "OWN", isPartnerRole: true, modules }), noApplications: await role({ recordAccess: "ALL", modules: { payouts: "read" } }),
      };
      const person = async (name: string, roleId: string, managerId: string | null = null, teamId: string | null = null) => {
        const id = randomUUID();
        await add("User", [{ id, tenantId: tenant, email: `more.${name}.${id.slice(0, 6)}@smoke.invalid`, name, password: "x", roleId, managerId, teamId, updatedAt }]);
        return id;
      };
      const admin = await person("admin", roles.admin);
      const boss = await person("boss", roles.all);
      const manager = await person("manager", roles.own, null, teams[0]);
      const rep = await person("rep", roles.own, manager);
      const junior = await person("junior", roles.own, rep, teams[1]);
      const lead = await person("lead", roles.team, null, teams[1]);
      const finance = await person("finance", roles.money);
      const financeAll = await person("financeAll", roles.noApplications);
      const partners = [await person("partnerA", roles.partner), await person("partnerB", roles.partner), await person("partnerC", roles.partner)];
      const owners = [admin, boss, manager, rep, junior, lead, ...partners];

      const org = randomUUID();
      await add("PartnerOrganization", [{ id: org, tenantId: tenant, name: "Bright Partners" }]);
      await add("PartnerProfile", partners.map((userId, index) => ({ id: randomUUID(), tenantId: tenant, userId, legalBusinessName: `Partner ${index + 1}`, partnerOrganizationId: index < 2 ? org : null })));

      const objects: Row = {};
      for (const name of ["lead", "opportunity"]) { objects[name] = randomUUID(); await add("ObjectDefinition", [{ id: objects[name], tenantId: tenant, name, label: name, updatedAt }]); }
      const types = [randomUUID(), randomUUID()];
      await add("OpportunityType", types.map((id, index) => ({ id, tenantId: tenant, objectId: objects.opportunity, name: `Type ${index + 1}`, updatedAt })));
      const dealStages = types.flatMap((opportunityTypeId) => [["Open", 1, false, false], ["Won", 2, true, true], ["Lost", 3, true, false]].map(([name, order, isClosed, isWon]) => ({ id: randomUUID(), tenantId: tenant, opportunityTypeId, name, order, isClosed, isWon, updatedAt })));
      await add("StageDefinition", dealStages);

      const leads = Array.from({ length: size }, () => ({ id: randomUUID(), tenantId: tenant, objectId: objects.lead, name: "Smoke lead", status: pick(["NEW", "CONTACTED", "CONVERTED", "LOST"]), source: pick(["Website", "Walk-in", null, " Website "]), ownerId: chance(0.05) ? null : pick(owners), createdAt: ago(random() * 120), updatedAt }));
      await add("Lead", leads);
      const deals = Array.from({ length: size }, () => {
        const stage = pick(dealStages);
        const createdAt = ago(random() * 120);
        return { id: randomUUID(), tenantId: tenant, objectId: objects.opportunity, title: "Smoke deal", leadId: pick(leads).id, ownerId: chance(0.05) ? null : pick(owners), opportunityTypeId: stage.opportunityTypeId, stageId: stage.id, amount: chance(0.1) ? null : Math.round(random() * 90000), createdAt, closedAt: stage.isClosed ? new Date(createdAt.getTime() + random() * (NOW.getTime() - createdAt.getTime())) : null, updatedAt };
      });
      await add("Opportunity", deals);
      // Saving a closed deal stamps it with now; put the random closing dates back.
      await q(`update "Opportunity" o set "closedAt" = x.at::timestamptz from unnest($1::text[], $2::text[]) x(id, at) where x.id = o.id`, [deals.map((deal) => deal.id), deals.map((deal) => deal.closedAt?.toISOString() ?? null)]);

      // Closed twice now and then: only the newest move into the stage it is in counts.
      const moves = deals.flatMap((deal) => {
        const stage = dealStages.find((item) => item.id === deal.stageId)!;
        const list = stage.isWon ? ["Good placements", "Scholarship"] : ["Fees too high", "Chose another", "Not eligible"];
        if (!stage.isClosed || chance(0.2)) return [];
        const move = (days: number, reason: string | null) => ({ id: randomUUID(), tenantId: tenant, opportunityId: deal.id, toStageId: deal.stageId, changedById: admin, changedAt: ago(days), reason });
        return [...(chance(0.3) ? [move(9, pick(list))] : []), move(3, chance(0.2) ? null : pick(list))];
      });
      await add("OpportunityStageHistory", moves);

      await add("Task", Array.from({ length: size * 2 }, () => {
        const status = pick(["OPEN", "IN_PROGRESS", "COMPLETED", "COMPLETED", "CANCELLED"]);
        const createdAt = ago(random() * 100);
        return { id: randomUUID(), tenantId: tenant, title: "Smoke task", ownerId: pick(owners), status, priority: pick(["LOW", "MEDIUM", "HIGH", "URGENT"]), createdAt, dueAt: chance(0.2) ? null : new Date(createdAt.getTime() + random() * 40 * 86_400_000), completedAt: status === "COMPLETED" ? new Date(createdAt.getTime() + random() * (NOW.getTime() - createdAt.getTime())) : null };
      }));

      const catalogue = randomUUID();
      const university = randomUUID();
      const columnsOf = async (table: string) => (await q(`select column_name as name from information_schema.columns where table_name = $1 and is_nullable = 'NO' and column_default is null`, [table])).map((row) => row.name);
      const catalogueTable = (await q(`select confrelid::regclass::text as name from pg_constraint where conrelid = '"University"'::regclass and contype = 'f' and pg_get_constraintdef(oid) like '%"catalogId"%'`))[0].name.replaceAll('"', "");
      await add(catalogueTable, [Object.fromEntries((await columnsOf(catalogueTable)).map((name) => [name, name === "id" ? catalogue : name === "tenantId" ? tenant : "Smoke"]))]);
      await add("University", [{ id: university, tenantId: tenant, catalogId: catalogue, name: "Smoke University" }]);
      const programs = [randomUUID(), randomUUID()];
      await add("Program", programs.map((id, index) => ({ id, tenantId: tenant, universityId: university, name: `Programme ${index + 1}` })));
      const intakes = programs.flatMap((programId) => ["January", "July"].map((name) => ({ id: randomUUID(), tenantId: tenant, programId, name })));
      await add("Intake", intakes);
      const path: Array<[string, number, boolean, boolean, number]> = [["Applied", 1, false, false, 3], ["Documents", 2, false, false, 10], ["Interview", 3, false, false, 0], ["Enrolled", 4, true, true, 0], ["Withdrawn", 5, true, false, 0]];
      const appStages = programs.flatMap((programId, index) => path.filter(([name]) => index === 0 || name !== "Interview").map(([name, order, isClosed, isWon, slaDays]) => ({ id: randomUUID(), tenantId: tenant, programId, name, order, isClosed, isWon, slaDays })));
      await add("ApplicationStage", appStages);
      const checklist = programs.flatMap((programId) => [["Marksheet", true], ["Photo", true], ["Essay", false]].map(([name, isRequired]) => ({ id: randomUUID(), tenantId: tenant, programId, name, isRequired })));
      await add("ApplicationChecklist", checklist);
      const history: Row[] = [];
      const documents: Row[] = [];
      const applications = Array.from({ length: size }, (_, index) => {
        const programId = pick(programs);
        const steps = appStages.filter((stage) => stage.programId === programId);
        const id = randomUUID();
        const createdAt = ago(random() * 120);
        let at = createdAt.getTime();
        let current = steps[0];
        history.push({ id: randomUUID(), tenantId: tenant, applicationId: id, fromStageId: null, toStageId: current.id, changedAt: createdAt });
        // Forwards, skipping and backwards moves.
        for (let move = 0; move < 4 && chance(0.6) && !current.isClosed; move++) {
          const next = pick(steps.filter((stage) => stage.id !== current.id));
          at += random() * (NOW.getTime() - at);
          history.push({ id: randomUUID(), tenantId: tenant, applicationId: id, fromStageId: current.id, toStageId: next.id, changedAt: new Date(at) });
          current = next;
        }
        for (const item of checklist.filter((entry) => entry.programId === programId)) for (let version = 0; version < 2 && chance(0.6); version++) {
          const verificationStatus = pick(["PENDING", "VERIFIED", "REJECTED"]);
          documents.push({ id: randomUUID(), tenantId: tenant, applicationId: id, checklistItemId: item.id, name: "file.pdf", uploadStatus: chance(0.9) ? "UPLOADED" : "PENDING", verificationStatus, fileStoragePath: "smoke/file.pdf", verifiedAt: verificationStatus === "VERIFIED" ? NOW : null, reviewerId: verificationStatus === "VERIFIED" ? admin : null, expiryDate: chance(0.1) ? "2020-01-01" : null, createdAt: new Date(NOW.getTime() - (2 - version) * 60_000) });
        }
        return { id, tenantId: tenant, applicationNumber: `S-${index + 1}`, leadId: chance(0.05) ? null : pick(leads).id, programId, intakeId: chance(0.3) ? null : pick(intakes.filter((intake) => intake.programId === programId)).id, stageId: current.id, ownerId: chance(0.05) ? null : pick(owners), createdAt };
      });
      await add("Application", applications);
      await add("ApplicationStageHistory", history);
      await add("ApplicationDocument", documents);

      const forms = [
        { id: randomUUID(), config: { fields: [{ id: "a", label: "Your name", mapping: "lead.name", type: "TEXT", required: true }, { id: "b", label: "City", type: "TEXT" }, { id: "c", label: "Budget", type: "TEXT", logic: { action: "SHOW", fieldId: "b", value: "Pune" } }, { id: "h", label: "Ref", type: "HIDDEN" }] } },
        { id: randomUUID(), config: { fields: [{ id: "a", label: "Email", mapping: "lead.email", type: "EMAIL" }] } },
      ];
      await add("Form", forms.map((form, index) => ({ ...form, tenantId: tenant, objectId: objects.lead, name: `Form ${index + 1}`, updatedAt })));
      await add("FormSubmission", Array.from({ length: size }, () => {
        const form = pick(forms);
        const data: Row = form === forms[0] ? { "lead.name": "A", City: pick(["Pune", "", null, "Delhi"]), ...(chance(0.3) ? { Budget: "5" } : {}) } : { "lead.email": chance(0.8) ? "a@b.invalid" : "" };
        return { id: randomUUID(), tenantId: tenant, formId: form.id, leadId: chance(0.05) ? null : pick(leads).id, opportunityId: chance(0.4) ? pick(deals).id : null, data: { ...data, _modules: {}, leadId: "x", opportunityId: null }, utmParams: chance(0.4) ? { utm_source: pick(["google", "facebook"]), utm_medium: "cpc", ...(chance(0.5) ? { utm_campaign: "summer" } : {}) } : null, status: chance(0.1) ? "SPAM" : "PROCESSED", userAgent: chance(0.3) ? null : pick(["phone", "tablet", "computer"]), referrer: chance(0.4) ? null : pick(["example.com/mba", "google.com"]), isDuplicate: chance(0.3), createdAt: ago(random() * 100) };
      }));

      const campaigns = [["Welcome", "EMAIL"], ["Fee reminder", "WHATSAPP"], ["Never sent", "EMAIL"]].map(([name, channel]) => ({ id: randomUUID(), tenantId: tenant, name, channel, status: "COMPLETED" }));
      await add("MarketingCampaign", campaigns);
      const outbox: Row[] = [];
      const recipients: Row[] = [];
      for (const campaign of campaigns.slice(0, 2)) for (const target of [...leads.filter(() => chance(0.5)).map((item) => ["LEAD", item.id]), ...deals.filter(() => chance(0.1)).map((item) => ["OPPORTUNITY", item.id])]) {
        const id = randomUUID();
        const sentAt = chance(0.8) ? ago(random() * 200) : null;
        outbox.push({ id, tenantId: tenant, channel: campaign.channel, recipient: "x@smoke.invalid", body: "x", status: sentAt ? "SENT" : "FAILED", sentAt });
        recipients.push({ id: randomUUID(), tenantId: tenant, campaignId: campaign.id, entityType: target[0], entityId: target[1], recipient: "x@smoke.invalid", status: "QUEUED", outboxId: id });
      }
      await add("CommunicationOutbox", outbox);
      await add("MarketingCampaignRecipient", recipients);
      await add("MarketingAttributionTouch", recipients.filter((row) => row.entityType === "LEAD" && chance(0.3)).map((row) => ({ id: randomUUID(), tenantId: tenant, recordType: "LEAD", recordId: row.entityId, channel: "COMMUNICATION_CLICK", campaignId: row.campaignId, occurredAt: ago(random() * 200) })));

      const rules = [["Lead won", true], ["Unused", true], ["Old", false]].map(([name, isActive]) => ({ id: randomUUID(), tenantId: tenant, name, isActive, triggerEventType: "lead.won", pointsAwarded: 10 }));
      await add("GamificationRule", rules);
      await add("GamificationPointsLedger", Array.from({ length: size }, () => {
        const entryType = pick(["EARNED", "EARNED", "EARNED", "MANUAL_ADJUSTMENT", "REDEEMED"]);
        const refund = entryType === "MANUAL_ADJUSTMENT" && chance(0.4);
        return { id: randomUUID(), tenantId: tenant, userId: pick(owners), entryType, points: entryType === "REDEEMED" ? -20 : 5 + Math.floor(random() * 20), gamificationRuleId: entryType === "EARNED" ? pick([rules[0].id, rules[2].id, null]) : null, triggerEvent: refund ? "REDEMPTION_FAILED_REFUND" : entryType === "EARNED" ? "lead.won" : null, createdAt: ago(random() * 100) };
      }));
      const badge = randomUUID();
      await add("Badge", [{ id: badge, tenantId: tenant, name: "Star", criteriaRules: {} }]);
      await add("UserBadge", owners.filter(() => chance(0.7)).map((userId, index) => ({ id: randomUUID(), tenantId: tenant, userId, badgeId: badge, earnedAt: ago(random() * 100), sourcePeriodStart: ago(200 + index) })));
      await add("GamificationRedemption", Array.from({ length: 40 }, () => ({ id: randomUUID(), tenantId: tenant, userId: pick(owners), redemptionType: "MONETARY", pointsRedeemed: 20, monetaryAmount: 100, status: pick(["REQUESTED", "FULFILLED", "FAILED"]), rewardName: pick(["Voucher", "Mug", ""]), createdAt: ago(random() * 100) })));

      const cycles = [randomUUID(), randomUUID(), randomUUID()];
      await add("PayoutCycle", cycles.map((id, index) => ({ id, tenantId: tenant, cycleLabel: `Cycle ${index + 1}`, startDate: ago(90 - index * 30), endDate: ago(60 - index * 30) })));
      const payouts = cycles.flatMap((payoutCycleId) => partners.map((partnerId) => ({ id: randomUUID(), tenantId: tenant, payoutCycleId, partnerId, totalCommissionAmount: Math.round(random() * 5000), status: pick(["DRAFT", "APPROVED", "PAID"]), isHeld: chance(0.4), holdReason: pick(["KYC pending", null]), heldAt: ago(random() * 20), heldBy: admin, createdAt: ago(random() * 100) })));
      await add("Payout", payouts);
      await add("CommissionLedger", Array.from({ length: 80 }, () => ({ id: randomUUID(), tenantId: tenant, partnerId: pick(partners), entryType: pick(["EARNED", "EARNED", "CORRECTION_CREDIT", "CORRECTION_DEBIT"]), commissionAmount: Math.round(random() * 1000), createdAt: ago(random() * 100) })));
      await add("PayoutDispute", Array.from({ length: 40 }, () => {
        const payout = pick(payouts);
        const status = pick(["OPEN", "RESOLVED", "DISMISSED"]);
        const createdAt = ago(random() * 100);
        // As the app writes them: a UTC time into a column without a zone.
        return { id: randomUUID(), tenantId: tenant, payoutId: payout.id, partnerId: payout.partnerId, reason: "Amount looks low", status, resolvedBy: status === "OPEN" ? null : admin, createdAt: createdAt.toISOString(), resolvedAt: status === "OPEN" ? null : new Date(createdAt.getTime() + random() * 86_400_000).toISOString() };
      }));
      return { admin, boss, manager, rep, junior, lead, finance, financeAll, partners, owners, teams };
    };
    const here = await seedTenant(tenantId, 300);
    const there = await seedTenant(otherId, 60);

    const report = (user: Row, key: MoreReportKey, filters: ReportFilters = NO_REPORT_FILTERS) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => getMoreReportForTenant(user as any, key, filters, NOW));
    const users: Record<string, Row> = {};
    for (const name of ["admin", "boss", "manager", "rep", "junior", "lead", "finance", "financeAll"] as const) users[name] = (await getCurrentUserById(here[name])) as Row;
    users.partner = (await getCurrentUserById(here.partners[0])) as Row;
    users.foreign = (await getCurrentUserById(there.admin)) as Row;

    // Who each viewer sees, written out by hand; null is everyone, records without an owner too.
    const viewers: Array<{ name: string; people: string[] | null; tenant: string; money: boolean }> = [
      { name: "admin", people: null, tenant: tenantId, money: true },
      { name: "boss", people: null, tenant: tenantId, money: false },
      { name: "manager", people: [here.manager, here.rep, here.junior], tenant: tenantId, money: false },
      { name: "lead", people: [here.lead, here.junior], tenant: tenantId, money: false },
      { name: "foreign", people: null, tenant: otherId, money: true },
    ];
    const [from, to] = [dayText(ago(60)), dayText(ago(10))];
    const choices: Array<[string, ReportFilters]> = [
      ["all time", NO_REPORT_FILTERS],
      ["dates", { from, to, ownerIds: null, teamId: null }],
      ["dates, one person", { from, to, ownerIds: [here.junior], teamId: null }],
      ["a team", { from: null, to: null, ownerIds: null, teamId: here.teams[1] }],
    ];
    const teamTwo = [here.junior, here.lead];

    const sums = (label: string, rows: Row[], totals: Row, columns: string[]) => { for (const column of columns) near(rows.reduce((all, row) => all + Number(row[column] ?? 0), 0), totals[column], `${label}: ${column} adds up`); };

    for (const { name, people, tenant, money } of viewers) for (const [choice, filters] of choices) {
      const user = users[name];
      const chosen = filters.ownerIds ?? (filters.teamId ? teamTwo : null);
      // Everyone this viewer sees who is also chosen; null means no condition on the owner at all.
      const ids = people && chosen ? people.filter((id) => chosen.includes(id)) : people ?? chosen;
      const args = [tenant, ids, filters.from, filters.to, ZONE];
      const mine = (column: string) => `($2::text[] is null or ${column} = any($2::text[]))`;
      const during = (column: string) => `($3::text is null or (${column} at time zone $5)::date between $3::date and $4::date)`;
      const one = async (sql: string, extra: unknown[] = []) => (await q(sql, [...args, ...extra]))[0];
      const label = (key: string) => `${key}, ${name}, ${choice}`;
      const same = (key: string, actual: Row, expected: Row, columns: string[]) => { for (const column of columns) near(actual[column], expected[column], `${label(key)}: ${column}`); };

      // Tasks
      const tasks = await report(user, "task_productivity", filters);
      const taskFigures = `count(*) filter (where ${during(`"createdAt"`)})::int as created, count(*) filter (where status = 'COMPLETED' and ${during(`"completedAt"`)})::int as done,
        count(*) filter (where status = 'COMPLETED' and ${during(`"completedAt"`)} and "completedAt" <= "dueAt")::int as "onTime", count(*) filter (where status = 'COMPLETED' and ${during(`"completedAt"`)} and "completedAt" > "dueAt")::int as late,
        count(*) filter (where status in ('OPEN','IN_PROGRESS'))::int as "openNow", count(*) filter (where status in ('OPEN','IN_PROGRESS') and "dueAt" < $6)::int as "overdueNow"`;
      const taskColumns = ["created", "done", "onTime", "late", "openNow", "overdueNow"];
      same("tasks", tasks.totals, await one(`select ${taskFigures} from "Task" where "tenantId" = $1 and ${mine(`"ownerId"`)}`, [NOW]), taskColumns);
      const taskPeople = await q(`select "ownerId" as id, ${taskFigures} from "Task" where "tenantId" = $1 and ${mine(`"ownerId"`)} group by 1`, [...args, NOW]);
      for (const row of taskPeople) { const shown = tasks.people.find((item: Row) => item.personId === row.id); if (shown || row.created || row.done || row.openNow) same(`tasks of one person`, shown, row, taskColumns); }
      sums(label("tasks people"), tasks.people, tasks.totals, taskColumns);
      sums(label("tasks priorities"), tasks.priorities, tasks.totals, taskColumns);
      sums(label("tasks trend"), tasks.trend.rows, tasks.totals, ["created", "done"]);
      const half = await one(`select percentile_cont(0.5) within group (order by extract(epoch from "completedAt" - "createdAt") / 60)::float8 as middle from "Task" where "tenantId" = $1 and ${mine(`"ownerId"`)} and status = 'COMPLETED' and ${during(`"completedAt"`)}`);
      near(tasks.totals.medianMinutes, half.middle, label("tasks median"));

      // Applications
      const funnel = await report(user, "admissions_funnel", filters);
      const appsWhere = `a."tenantId" = $1 and ${mine(`a."ownerId"`)} and ${during(`a."createdAt"`)}`;
      const appFigures = `count(*)::int as started, count(*) filter (where s."isWon")::int as enrolled, count(*) filter (where s.name = 'Withdrawn')::int as closed, count(*) filter (where s.name not in ('Withdrawn','Enrolled'))::int as open`;
      const appColumns = ["started", "enrolled", "closed", "open"];
      same("applications", funnel.totals, await one(`select ${appFigures} from "Application" a join "ApplicationStage" s on s.id = a."stageId" where ${appsWhere}`), appColumns);
      for (const part of ["programs", "intakes", "people", "sources"]) sums(label(`applications by ${part}`), funnel[part], funnel.totals, appColumns);
      const orders: Row = { applied: 1, documents: 2, interview: 3, enrolled: 4 };
      for (const stage of funnel.stages) {
        const key = String(stage.stage).toLowerCase();
        const expected = key === "withdrawn"
          ? await one(`select count(*)::int as n from "Application" a join "ApplicationStage" s on s.id = a."stageId" where ${appsWhere} and s.name = 'Withdrawn'`)
          : await one(`select count(*)::int as n from "Application" a where ${appsWhere} and exists (select 1 from "ApplicationStage" x where x."programId" = a."programId" and lower(x.name) = $6)
              and (select max(s."order") from "ApplicationStageHistory" h join "ApplicationStage" s on s.id = h."toStageId" where h."applicationId" = a.id and s.name <> 'Withdrawn') >= $7`, [key, orders[key]]);
        near(stage.reached, expected.n, `${label("applications")}: reached ${stage.stage}`);
      }
      const needed = await q(`select a.id, c.name, (select d."uploadStatus" || '|' || d."verificationStatus" || '|' || coalesce(d."expiryDate" < current_date, false) from "ApplicationDocument" d where d."applicationId" = a.id and d."checklistItemId" = c.id order by d."createdAt" desc limit 1) as latest
        from "Application" a join "ApplicationStage" s on s.id = a."stageId" join "ApplicationChecklist" c on c."programId" = a."programId" and c."isRequired" where ${appsWhere} and s.name not in ('Withdrawn','Enrolled')`, args);
      const verified = (row: Row) => row.latest === "UPLOADED|VERIFIED|false";
      near(funnel.totals.documentsWaiting, new Set(needed.filter((row) => !verified(row)).map((row) => row.id)).size, label("applications waiting for documents"));
      near(funnel.documents.reduce((all: number, row: Row) => all + row.missing, 0), needed.filter((row) => !row.latest?.startsWith("UPLOADED")).length, label("documents not uploaded"));
      near(funnel.documents.reduce((all: number, row: Row) => all + row.verified, 0), needed.filter(verified).length, label("documents verified"));
      const waits = await q(`select (extract(epoch from $6::timestamptz - (select max(h."changedAt") from "ApplicationStageHistory" h where h."applicationId" = a.id and h."toStageId" = a."stageId")) / 86400)::float8 as days, s."slaDays" as limit_days
        from "Application" a join "ApplicationStage" s on s.id = a."stageId" where ${appsWhere} and s.name not in ('Withdrawn','Enrolled') order by 1 desc`, [...args, NOW]);
      near(funnel.totals.overStageLimit, waits.filter((row) => row.limit_days > 0 && row.days > row.limit_days).length, label("over the stage limit"));
      near(funnel.waiting[0]?.days, waits[0]?.days, label("longest wait"));
      if (choice === "all time") near(funnel.totals.started, (await runWithTenantContext({ tenantId: tenant, userId: user.id, roleId: null }, () => listApplications(user as any, "", 1))).total, label("the applications list agrees"));

      // Forms: everyone's submissions for those who see everything, else those with a lead they can open.
      const forms = await report(user, "form_results", filters);
      const sentWhere = `f."tenantId" = $1 and f.status <> 'SPAM' and ${during(`f."createdAt"`)} and ($2::text[] is null or l."ownerId" = any($2::text[]))`;
      const sentFrom = `from "FormSubmission" f left join "Lead" l on l.id = f."leadId" left join "Opportunity" o on o.id = f."opportunityId" and ($6::text[] is null or o."ownerId" = any($6::text[])) left join "StageDefinition" s on s.id = o."stageId"`;
      const formFigures = `count(*)::int as submissions, count(*) filter (where f."isDuplicate")::int as "alreadyLeads", count(distinct l.id)::int as leads, count(distinct l.id) filter (where l.status = 'CONVERTED')::int as converted, count(distinct o.id)::int as opportunities, count(distinct o.id) filter (where s."isWon")::int as won`;
      const formColumns = ["submissions", "alreadyLeads", "leads", "converted", "opportunities", "won"];
      same("forms", forms.totals, await one(`select ${formFigures} ${sentFrom} where ${sentWhere}`, [people]), formColumns);
      for (const row of await q(`select f."formId" as id, ${formFigures} ${sentFrom} where ${sentWhere} group by 1`, [...args, people])) same("one form", forms.forms.find((item: Row) => item.formId === row.id), row, formColumns);
      for (const part of ["forms", "sources", "devices", "pages"]) sums(label(`forms by ${part}`), forms[part], forms.totals, ["submissions", "alreadyLeads"]);
      for (const [part, key, column] of [["devices", "device", "userAgent"], ["pages", "page", "referrer"]] as const)
        for (const row of await q(`select f."${column}" as value, ${formFigures} ${sentFrom} where ${sentWhere} group by 1`, [...args, people])) same(`forms by ${key} ${row.value}`, forms[part].find((item: Row) => item[key] === row.value), row, formColumns);
      const google = await one(`select count(*)::int as n ${sentFrom} where ${sentWhere} and f."utmParams" ->> 'utm_source' = 'google'`, [people]);
      near(forms.sources.filter((row: Row) => row.source === "google").reduce((all: number, row: Row) => all + row.submissions, 0), google.n, label("forms from google"));
      const city = await one(`select count(*)::int as n ${sentFrom} where ${sentWhere} and f.data ->> 'City' in ('Pune', 'Delhi')`, [people]);
      near(forms.questions.find((row: Row) => row.question === "City")?.answered, city.n, label("a question's answers"));
      check(!forms.questions.some((row: Row) => row.question === "Ref"), "a hidden field isn't a question");

      // Campaign influence
      const influence = await report(user, "campaign_influence", filters);
      const dealWhere = `o."tenantId" = $1 and ${mine(`o."ownerId"`)} and ${during(`case when o."closedAt" is null then o."createdAt" else o."closedAt" end`)}`;
      const reached = (column: string) => `exists (select 1 from "MarketingCampaignRecipient" r, "CommunicationOutbox" b where r."outboxId" = b.id and b."sentAt" is not null and r."entityId" in (o."leadId", o.id) ${column}
        and b."sentAt" >= o."createdAt" - interval '90 days' and (o."closedAt" is null or b."sentAt" < o."closedAt"))`;
      const dealFigures = `count(*)::int as opportunities, count(*) filter (where s.name = 'Open')::int as open, count(*) filter (where s.name = 'Won')::int as won, count(*) filter (where s.name = 'Lost')::int as lost, sum(o.amount) filter (where s.name = 'Won')::float8 as "wonValue", sum(o.amount) filter (where s.name = 'Open')::float8 as "openValue",
        count(*) filter (where ${reached(`and b."sentAt" <= o."createdAt"`)})::int as "createdAfter"`;
      const dealColumns = ["opportunities", "open", "won", "lost", "wonValue", "openValue"];
      same("campaigns", influence.totals, await one(`select ${dealFigures} from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where ${dealWhere} and ${reached("")}`), [...dealColumns, "createdAfter"]);
      for (const row of influence.campaigns) {
        const id = (await q(`select id from "MarketingCampaign" where "tenantId" = $1 and name = $2`, [tenant, row.name]))[0].id;
        same(`campaign ${row.name}`, row, await one(`select ${dealFigures} from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where ${dealWhere} and ${reached(`and r."campaignId" = '${id}'`)}`), dealColumns);
      }
      sums(label("campaigns by owner"), influence.people, influence.totals, [...dealColumns, "createdAfter", "clicked"]);
      check(influence.campaigns.every((row: Row) => row.name !== "Never sent"), "a campaign that sent nothing influenced nothing");
      near(influence.totals.allOpportunities, (await one(`select count(*)::int as n from "Opportunity" o where ${dealWhere}`)).n, label("all opportunities"));
      near(influence.totals.clicked, (await one(`select count(*)::int as n from "Opportunity" o where ${dealWhere} and exists (select 1 from "MarketingAttributionTouch" t, "MarketingCampaignRecipient" r, "CommunicationOutbox" b where t."recordId" = o."leadId" and t."occurredAt" >= o."createdAt" - interval '90 days' and (o."closedAt" is null or t."occurredAt" < o."closedAt")
        and r."campaignId" = t."campaignId" and r."entityId" in (o.id, o."leadId") and b.id = r."outboxId" and b."sentAt" >= o."createdAt" - interval '90 days' and (o."closedAt" is null or b."sentAt" < o."closedAt"))`)).n, label("clicked"));

      // Why opportunities are won or lost: by the date they closed, and the newest reason of the stage they are in.
      const reasons = await report(user, "close_reasons", filters);
      const closedWhere = `o."tenantId" = $1 and ${mine(`o."ownerId"`)} and s."isClosed" and o."closedAt" is not null and ${during(`o."closedAt"`)}`;
      const chosenReason = `(array(select h.reason from "OpportunityStageHistory" h where h."opportunityId" = o.id and h."toStageId" = o."stageId" order by h."changedAt" desc))[1]`;
      const closedFrom = `from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where ${closedWhere}`;
      const closedColumns = ["won", "lost", "wonWithout", "lostWithout", "wonValue", "lostValue"];
      same("why won or lost", reasons.totals, await one(`select count(*) filter (where s."isWon")::int as won, count(*) filter (where not s."isWon")::int as lost, count(*) filter (where s."isWon" and ${chosenReason} is null)::int as "wonWithout",
        count(*) filter (where not s."isWon" and ${chosenReason} is null)::int as "lostWithout", sum(o.amount) filter (where s."isWon")::float8 as "wonValue", sum(o.amount) filter (where not s."isWon")::float8 as "lostValue" ${closedFrom}`), closedColumns);
      for (const [part, flag] of [["lost", "not"], ["won", ""]] as const) {
        const expected = await q(`select ${chosenReason} as reason, count(*)::int as opportunities, sum(o.amount)::float8 as value ${closedFrom} and ${flag} s."isWon" group by 1`, args);
        near(reasons[part].length, expected.length, label(`reasons ${part}`));
        for (const row of expected) same(`reason ${row.reason}`, reasons[part].find((item: Row) => item.reason === row.reason), row, ["opportunities", "value"]);
      }
      sums(label("reasons by owner"), reasons.people, reasons.totals, closedColumns);

      // Points and rewards
      const points = await report(user, "gamification_activity", filters);
      const pointFigures = `coalesce(sum(points) filter (where "entryType" = 'EARNED' and ${during(`"createdAt"`)}), 0)::int as earned, coalesce(sum(points) filter (where "entryType" = 'MANUAL_ADJUSTMENT' and "triggerEvent" is null and ${during(`"createdAt"`)}), 0)::int as adjusted,
        coalesce(sum(-points) filter (where ("entryType" = 'REDEEMED' or "triggerEvent" = 'REDEMPTION_FAILED_REFUND') and ${during(`"createdAt"`)}), 0)::int as spent, coalesce(sum(points), 0)::int as balance, count(distinct "userId") filter (where "entryType" = 'EARNED' and ${during(`"createdAt"`)})::int as earners`;
      const pointColumns = ["earned", "adjusted", "spent", "balance"];
      same("points", points.totals, await one(`select ${pointFigures} from "GamificationPointsLedger" where "tenantId" = $1 and ${mine(`"userId"`)}`), [...pointColumns, "earners"]);
      sums(label("points by person"), points.people, points.totals, [...pointColumns, "badges"]);
      sums(label("points by rule"), points.rules.map((row: Row) => ({ earned: row.points })), points.totals, ["earned"]);
      sums(label("points trend"), points.trend.rows, points.totals, ["earned"]);
      near(points.totals.badges, (await one(`select count(*)::int as n from "UserBadge" where "tenantId" = $1 and ${mine(`"userId"`)} and ${during(`"earnedAt"`)}`)).n, label("badges"));
      const asked = await one(`select count(*)::int as requests, count(*) filter (where status = 'REQUESTED')::int as waiting, count(*) filter (where status = 'FULFILLED')::int as given from "GamificationRedemption" where "tenantId" = $1 and ${mine(`"userId"`)} and ${during(`"createdAt"`)}`);
      same("rewards", points.totals, asked, ["requests", "waiting"]);
      sums(label("rewards"), points.rewards, asked, ["requests", "waiting", "given"]);
      check(points.rules.some((row: Row) => row.rule === "Unused" && row.awards === 0), "a rule that gave nothing is listed");
      check(points.rewards.every((row: Row) => "value" in row === money), `${label("rewards")}: money only with Payouts access`);

      // Partners: only for people who see every record.
      if (people) await assert.rejects(report(user, "partner_performance", filters), /REPORT_ACCESS_DENIED/).then(() => { checks++; });
      const partnerIds = (tenant === tenantId ? here : there).partners;
      if (!people && ["admin", "foreign"].includes(name)) {
        const partners = await report(user, "partner_performance", filters);
        const wanted = partnerIds.filter((id) => !chosen || chosen.includes(id));
        near(partners.totals.partners, wanted.length, label("partners"));
        for (const id of wanted) {
          const extra = [id];
          const expected = {
            ...(await one(`select count(*)::int as leads, count(*) filter (where exists (select 1 from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where o."leadId" = l.id and s."isWon"))::int as "convertedLeads" from "Lead" l where l."tenantId" = $1 and l."ownerId" = $6 and ${during(`l."createdAt"`)} and ($2::text[] is null or true)`, extra)),
            ...(await one(`select count(*) filter (where ${during(`o."createdAt"`)})::int as opportunities, count(*) filter (where s."isWon" and ${during(`o."closedAt"`)})::int as won, count(*) filter (where s.name = 'Lost' and ${during(`o."closedAt"`)})::int as lost, sum(o.amount) filter (where s."isWon" and ${during(`o."closedAt"`)})::float8 as "wonValue", count(*) filter (where s.name = 'Open')::int as "openNow"
              from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where o."tenantId" = $1 and o."ownerId" = $6 and ($2::text[] is null or true)`, extra)),
            ...(await one(`select (coalesce(sum("commissionAmount") filter (where "entryType" <> 'CORRECTION_DEBIT'), 0) - coalesce(sum("commissionAmount") filter (where "entryType" = 'CORRECTION_DEBIT'), 0))::float8 as commission from "CommissionLedger" where "tenantId" = $1 and "partnerId" = $6 and ${during(`"createdAt"`)} and ($2::text[] is null or true)`, extra)),
            ...(await one(`select sum("totalCommissionAmount") filter (where status = 'PAID')::float8 as paid from "Payout" where "tenantId" = $1 and "partnerId" = $6 and ${during(`"createdAt"`)} and ($2::text[] is null or true)`, extra)),
          };
          same("one partner", partners.partners.find((row: Row) => row.partnerId === id), expected, Object.keys(expected));
        }
        sums(label("partners"), partners.partners, partners.totals, ["leads", "convertedLeads", "opportunities", "won", "lost", "wonValue", "openNow", "late", "commission", "paid", "toPay"]);
        if (!chosen) {
          const inTenant = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId: tenant, userId: user.id, roleId: null }, run);
          const summary: Row = await inTenant(() => getCommissionPayoutSummaryReportForTenant(user as any, filters));
          for (const row of summary.rows) same("Commission and payouts agrees", partners.partners.find((item: Row) => item.partnerId === row.partnerId), { commission: row.netCommission, paid: row.paidPayout }, ["commission", "paid"]);
          const first: Row = await inTenant(() => getSlaResponseBreachReportForTenant(user as any, undefined, { ...filters, ownerIds: partnerIds }));
          for (const row of first.rows.filter((item: Row) => partnerIds.includes(item.ownerId))) same("First response agrees", partners.partners.find((item: Row) => item.partnerId === row.ownerId), { leads: row.totalLeads, late: row.responseBreaches }, ["leads", "late"]);
          // The link behind the row opens as many leads as the row counts.
          for (const row of MORE_PRESENTATIONS.partner_performance(partners, { from: filters.from ?? undefined, to: filters.to ?? undefined }).tables![0].rows.filter((item) => item.href && choice === "all time")) {
            const listed: any = await inTenant(() => listLeadsForTenant(user as any, 1, 1, JSON.parse(new URL(row.href!, "http://x").searchParams.get("filters")!)));
            near(listed.meta.total, row.cells.leads, label(`the leads list agrees for ${row.cells.partner}`));
          }
        }
      }

      // Disputes: the whole workspace, for people with Payouts access.
      if (!money) await assert.rejects(report(user, "payout_disputes", filters), /REPORT_ACCESS_DENIED/).then(() => { checks++; });
      else {
        const disputes = await report(user, "payout_disputes", filters);
        const raised = await one(`select count(*)::int as raised, count(*) filter (where status = 'OPEN')::int as open, count(*) filter (where status = 'RESOLVED')::int as resolved, count(*) filter (where status = 'DISMISSED')::int as dismissed from "PayoutDispute" where "tenantId" = $1 and ($2::text[] is null or true) and ${during(`("createdAt" at time zone 'UTC')`)}`);
        same("disputes", disputes.totals, raised, ["raised", "open", "resolved", "dismissed"]);
        sums(label("disputes by partner"), disputes.partners, disputes.totals, ["raised", "open", "resolved", "dismissed"]);
        sums(label("disputes by decider"), disputes.people, disputes.totals, ["resolved", "dismissed"]);
        const now = await q(`select (select count(*)::int from "PayoutDispute" where "tenantId" = $1 and status = 'OPEN') as "openNow", (select sum("totalCommissionAmount")::float8 from "Payout" where "tenantId" = $1 and id in (select "payoutId" from "PayoutDispute" where status = 'OPEN')) as "openValue",
          (select count(*)::int from "Payout" where "tenantId" = $1 and "isHeld" and status <> 'PAID') as "heldNow", (select sum("totalCommissionAmount")::float8 from "Payout" where "tenantId" = $1 and "isHeld" and status <> 'PAID') as "heldValue"`, [tenant]);
        same("disputes now", disputes.totals, now[0], ["openNow", "openValue", "heldNow", "heldValue"]);
      }
      // The task links open as many tasks as the row shows.
      if (choice === "all time") for (const row of MORE_PRESENTATIONS.task_productivity(tasks, {}).tables![0].rows.filter((item) => item.href)) {
        const params = new URL(row.href!, "http://x").searchParams;
        const listed: any = await runWithTenantContext({ tenantId: tenant, userId: user.id, roleId: null }, () => listTasksPageForTenant(user as any, { ownerId: params.get("owner"), open: true } as any, 1, 1));
        near(listed.meta.total, row.cells.openNow, label("the tasks list agrees"));
      }
    }

    // Who may open what.
    const denied = (user: Row, key: MoreReportKey, label: string) => assert.rejects(report(user, key), /REPORT_ACCESS_DENIED/, label).then(() => { checks++; });
    const ownTasks = await report(users.junior, "task_productivity");
    check(ownTasks.people.every((row: Row) => row.personId === here.junior), "a counsellor sees only their own tasks");
    // The admissions funnel too, whichever person or team is asked for (owner, 23 Dec 2026).
    const ownFunnel = await report(users.junior, "admissions_funnel");
    const [ownApplications] = await q(`select count(*)::int as n, (select count(*)::int from "Application" where "tenantId" = $1) as everyone from "Application" where "tenantId" = $1 and "ownerId" = $2`, [tenantId, here.junior]);
    check(ownApplications.n > 0 && ownApplications.n < ownApplications.everyone, "the counsellor owns some of the applications");
    near(ownFunnel.totals.started, ownApplications.n, "a counsellor's funnel counts their own applications");
    check([...ownFunnel.people, ...ownFunnel.waiting].every((row: Row) => row.personId === here.junior), "a counsellor sees only their own applications");
    near((await report(users.junior, "admissions_funnel", { from: null, to: null, ownerIds: [here.rep], teamId: null })).totals.started, 0, "asking for a colleague's applications gives none");
    for (const key of MORE_REPORT_KEYS.filter((item) => !["task_productivity", "admissions_funnel", "close_reasons", "targets"].includes(item))) await denied(users.junior, key, `a counsellor can't open ${key}`);
    for (const key of MORE_REPORT_KEYS) await denied(users.partner, key, `a partner login can't open ${key}`);
    check((await report(users.finance, "payout_disputes")).totals.raised > 0, "a Payouts role opens disputes");
    check((await report(users.finance, "payout_disputes")).admin === false, "without the links to the admin queues");
    await denied(users.finance, "partner_performance", "a Payouts role that sees only its own records can't open partner performance");
    check((await report(users.financeAll, "partner_performance")).money === true, "all records and Payouts access: partner performance with commission");
    await denied(users.financeAll, "admissions_funnel", "no access to applications, no admissions funnel");
    check((await report(users.foreign, "admissions_funnel")).totals.started === 60, "the other workspace sees only its own");

    // How long a campaign message counts is the workspace's own number (owner, 23 Dec 2026).
    const settings = (user: any, input: object) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => updateCallReportSettingsForTenant(user, input));
    const reachedWithin: number[] = [];
    for (const days of [1, 30, 90, 365]) {
      await settings(users.admin, { campaignDays: days });
      const shown = await report(users.admin, "campaign_influence");
      const [expected] = await q(`select count(*)::int as n from "Opportunity" o where o."tenantId" = $1 and exists (select 1 from "MarketingCampaignRecipient" r, "CommunicationOutbox" b where r."outboxId" = b.id and b."sentAt" is not null
        and r."entityId" in (o."leadId", o.id) and b."sentAt" >= o."createdAt" - make_interval(days => $2::int) and (o."closedAt" is null or b."sentAt" < o."closedAt"))`, [tenantId, days]);
      check(shown.influenceDays === days, "the report says the days in use");
      near(shown.totals.opportunities, expected.n, `campaign messages of the last ${days} days`);
      reachedWithin.push(expected.n);
    }
    check(reachedWithin[0] < reachedWithin[2], "a longer limit finds more opportunities");
    check((await report(users.foreign, "campaign_influence")).influenceDays === 90, "another workspace keeps its own number");
    await settings(users.admin, { campaignDays: 90 });

    // Exports and scheduled files: the same tables and rows as the screen, for the dates they were given.
    const inContext = <T>(user: any, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, work);
    for (const key of MORE_REPORT_KEYS) {
      const { sheets } = await inContext(users.admin, () => reportExportSheets(users.admin as any, key, { from, to }, ZONE, "data"));
      const view = presentReport(key, await report(users.admin, key, { from, to, ownerIds: null, teamId: null }));
      assert.deepEqual(sheets.map((sheet) => [sheet.title, sheet.rows.length]), view.tables.map((table) => [table.title, table.rows.length]), `${key}: the file has the screen's tables`);
      // This workspace has no targets, lead sources or first calls, so theirs have no table (targets-smoke, lead-source-reports-smoke and first-call-access-smoke check filled ones).
      check(["targets", "lead_sources", "first_calls"].includes(key) ? sheets.length === 0 : sheets.length > 0, `${key}: the file isn't empty`);
      await assert.rejects(inContext(users.partner, () => reportExportSheets(users.partner as any, key, { from, to }, ZONE, "data")), /REPORT_ACCESS_DENIED/).then(() => { checks++; });
    }

    // A module switched off means no report, and it comes back when it is switched on.
    const switches: Array<[MoreReportKey, string]> = [["task_productivity", "TASKS"], ["form_results", "FORMS"], ["admissions_funnel", "PRODUCT_CATALOG"], ["first_calls", "TELEPHONY"], ["partner_performance", "PARTNERS"], ["campaign_influence", "MARKETING"], ["close_reasons", "OPPORTUNITIES"], ["campaign_influence", "OPPORTUNITIES"], ["gamification_activity", "GAMIFICATION"], ["payout_disputes", "PAYOUTS"], ["task_productivity", "REPORTS"]];
    for (const [key, moduleKey] of switches) {
      await add("TenantModuleEntitlement", [{ id: randomUUID(), tenantId, moduleKey, status: "DISABLED" }]);
      await assert.rejects(report(users.admin, key), /DISABLED|NOT_ENABLED|ENTITLEMENT/, `${moduleKey} off closes ${key}`).then(() => { checks++; });
      if (moduleKey === "PAYOUTS") check(!("commission" in (await report(users.admin, "partner_performance")).totals), "Payouts off: partner performance without commission");
      if (moduleKey === "OPPORTUNITIES") check((await report(users.admin, "form_results")).opportunities === false, "Opportunities off: form results without them");
      await q(`delete from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2`, [tenantId, moduleKey]);
      await report(users.admin, key).then(() => { checks++; });
    }
    console.log(`more-reports-smoke: ${checks} checks passed (row security ${process.env.ENFORCE_TENANT_RLS === "true" ? "on" : "off"})`);
  } finally {
    // The points and commission ledgers refuse deletes, so the clean-up turns triggers off for itself.
    await q("set session_replication_role = replica");
    const tables = await q(`select distinct table_name as name from information_schema.columns join information_schema.tables using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`);
    for (const { name } of tables) await q(`delete from "${name}" where "tenantId"::text = any($1::text[])`, [tenants]);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await db.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
