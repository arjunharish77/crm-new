/**
 * Local-only real-database check: form submissions and voice bot calls follow the record access of
 * their lead (owner decision, 24 Dec 2026: "A"). Own, team, hierarchy, shared, all records and partner
 * logins; the lists, counts, exported files, one call's detail, its session, cancelling, the dashboard
 * and the Voice Bot Performance report. Temporary tenants, removed afterwards.
 * Run: tsx scripts/linked-record-access-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { exportFormSubmissionsForTenant, getFormStatsForTenant, getFormSubmissionsForTenant, listFormsForTenant } from "../src/lib/repositories/forms-postgres";
import { NO_REPORT_FILTERS } from "../src/lib/server/report-scope";
import { cancelVoiceBotCall, getVoiceBotCallDetail, listVoiceBotCalls } from "../src/lib/server/voice-bot-calls";
import { getVoiceBotSession } from "../src/lib/server/voice-bot-sessions";
import { voiceBotDashboard, voiceBotPerformanceReport } from "../src/lib/server/voice-bot-stats";
import { createVoiceBot } from "../src/lib/server/voice-bots";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (run: () => Promise<unknown>, code: string, label: string) => {
    const error: any = await run().then(() => null, (caught) => caught);
    equal(error?.message ?? "NO ERROR", code, label);
  };

  const [tenantId, otherTenantId] = [randomUUID(), randomUUID()];
  const tenants = [tenantId, otherTenantId];
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Linked record access smoke', now())`, [id]);
    const team = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Smoke team')`, [team, tenantId]);
    const role = async (permissions: Record<string, unknown>, tenant = tenantId) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, `Smoke ${id.slice(0, 6)}`, JSON.stringify(permissions)]);
      return id;
    };
    const roles = {
      own: await role({ recordAccess: "OWN" }), team: await role({ recordAccess: "TEAM" }), all: await role({ recordAccess: "ALL", modules: { admin: "full" } }),
      partner: await role({ recordAccess: "ALL", isPartnerRole: true }),
    };
    const person = async (name: string, roleId: string, extra: { managerId?: string; teamId?: string; tenant?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`,
        [id, extra.tenant ?? tenantId, `linked.${id.slice(0, 8)}@smoke.invalid`, name, roleId, extra.teamId ?? null, extra.managerId ?? null]);
      return id;
    };
    const boss = await person("Boss", roles.all), manager = await person("Manager", roles.own);
    const rep = await person("Rep", roles.own, { managerId: manager }), mate = await person("Mate", roles.own, { teamId: team });
    const teamLead = await person("Team lead", roles.team, { teamId: team }), partner = await person("Partner", roles.partner);

    const objects: Record<string, string> = {};
    for (const tenant of tenants) for (const name of ["lead", "opportunity", "activity"]) {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenant, name]);
      objects[`${tenant}:${name}`] = id;
    }
    const [typeId, stageId] = [randomUUID(), randomUUID()];
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke', now())`, [typeId, tenantId, objects[`${tenantId}:opportunity`]]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'Open', 1, now())`, [stageId, tenantId, typeId]);
    const lead = async (name: string, ownerId: string | null, tenant = tenantId) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $3, $4, 'NEW', $5, now())`, [id, tenant, objects[`${tenant}:lead`], name, ownerId]);
      return id;
    };
    const leads = { rep: await lead("rep", rep), mate: await lead("mate", mate), partner: await lead("partner", partner), boss: await lead("boss", boss), unowned: await lead("unowned", null) };
    // The rep's opportunity on a lead with no owner. An entry that names only the opportunity goes by it.
    const deal = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", title, "leadId", "ownerId", "opportunityTypeId", "stageId", "updatedAt") values ($1, $2, $3, 'Deal on an unowned lead', $4, $5, $6, $7, now())`,
      [deal, tenantId, objects[`${tenantId}:opportunity`], leads.unowned, rep, typeId, stageId]);
    // The rep also owns an opportunity on the mate's lead: the lead decides, so it shows nothing more.
    const dealOnMate = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", title, "leadId", "ownerId", "opportunityTypeId", "stageId", "updatedAt") values ($1, $2, $3, 'Deal on another lead', $4, $5, $6, $7, now())`,
      [dealOnMate, tenantId, objects[`${tenantId}:opportunity`], leads.mate, rep, typeId, stageId]);

    const user = async (id: string) => (await getCurrentUserById(id)) as any;
    const as = <T>(who: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: who.tenantId, userId: who.id, roleId: null }, run);
    const bossUser = await user(boss);
    const formId = randomUUID();
    await q(`insert into "Form" (id, "tenantId", "objectId", name, fields, config, "updatedAt") values ($1, $2, $3, 'Smoke form', '[]', '{}', now())`, [formId, tenantId, objects[`${tenantId}:lead`]]);
    const bot: any = await as(bossUser, () => createVoiceBot(bossUser, { name: "Smoke bot" }));

    // One submission and one call for each lead, one of each that names only the opportunity, one linked to nothing.
    const links: Record<string, { leadId: string | null; opportunityId: string | null }> = {
      ...Object.fromEntries(Object.entries(leads).map(([key, id]) => [key, { leadId: id, opportunityId: key === "mate" ? dealOnMate : null }])),
      deal: { leadId: null, opportunityId: deal }, nothing: { leadId: null, opportunityId: null },
    };
    const submissionOf: Record<string, string> = {}, callOf: Record<string, string> = {}, sessionOf: Record<string, string> = {};
    const addCall = async (key: string, link: { leadId: string | null; opportunityId: string | null }, trigger = "MANUAL", startedBy: string | null = null) => {
      const [id, sessionId] = [randomUUID(), randomUUID()];
      callOf[key] = id; sessionOf[key] = sessionId;
      await q(`insert into "VoiceBotSession" (id, "tenantId", "botId", kind, status, "tokenHash", "expiresAt", "voiceBotCallId", transcript) values ($1, $2, $3, 'CALL', 'ENDED', 'x', now(), $4, '[]')`, [sessionId, tenantId, bot.id, id]);
      await q(`insert into "VoiceBotCall" (id, "tenantId", "botId", "firstAttemptId", trigger, priority, status, phone, "leadId", "opportunityId", "startedBy", "sessionId", "dialedAt", "answeredAt", "durationSeconds", outcome, review)
               values ($1, $2, $3, $1, $4, 3, 'COMPLETED', '+919800000000', $5, $6, $7, $8, now(), now(), 60, 'interested', '{"score": 2, "listen": true, "reason": "Check it", "issues": []}')`,
        [id, tenantId, bot.id, trigger, link.leadId, link.opportunityId, startedBy, sessionId]);
    };
    for (const [key, link] of Object.entries(links)) {
      submissionOf[key] = randomUUID();
      await q(`insert into "FormSubmission" (id, "tenantId", "formId", "leadId", "opportunityId", data, status) values ($1, $2, $3, $4, $5, $6, 'PROCESSED')`, [submissionOf[key], tenantId, formId, link.leadId, link.opportunityId, JSON.stringify({ answer: key })]);
      await addCall(key, link);
    }
    await addCall("repTest", links.nothing, "TEST_PHONE", rep);

    const nameOf = (map: Record<string, string>, ids: string[]) => ids.map((id) => Object.entries(map).find(([, value]) => value === id)?.[0] ?? `unknown ${id}`).sort();
    const everything = Object.keys(links).sort();
    const verify = async (label: string, id: string, expected: string[], tests: string[] = []) => {
      const who = await user(id);
      const limited = expected.length !== everything.length;
      await as(who, async () => {
        const page = await getFormSubmissionsForTenant(who, formId, 100, 0);
        equal(nameOf(submissionOf, page.submissions.map((item: any) => item.id)), [...expected].sort(), `${label}: submissions`);
        equal([page.total, page.limited], [expected.length, limited], `${label}: submission total, and whether the page says it is shortened`);
        const second = await getFormSubmissionsForTenant(who, formId, 1, 1);
        equal([second.submissions.length, second.total], [expected.length > 1 ? 1 : 0, expected.length], `${label}: paging keeps the total`);
        const stats = await getFormStatsForTenant(who, formId);
        equal([stats.total, stats.recentTrend, stats.limited], [expected.length, expected.length, limited], `${label}: form figures`);
        equal((await listFormsForTenant(who)).find((form: any) => form.id === formId)?._count.submissions, expected.length, `${label}: the count in the forms list`);
        const file = await exportFormSubmissionsForTenant(who, formId);
        equal(nameOf(submissionOf, file.split("\n").slice(1).map((line) => line.split(",")[0].replaceAll('"', ""))), [...expected].sort(), `${label}: the exported submissions`);

        const calls = [...expected, ...tests].sort();
        equal(nameOf(callOf, (await listVoiceBotCalls(who, bot.id)).map((row: any) => row.id)), calls, `${label}: bot calls`);
        equal(nameOf(callOf, (await listVoiceBotCalls(who, bot.id, { toListen: true, file: true, limit: 1000 })).map((row: any) => row.id)), calls, `${label}: the calls to listen to, as a file`);
        for (const [key, callId] of Object.entries(callOf)) {
          const open = await getVoiceBotCallDetail(who, bot.id, callId).then(() => true, (error) => { assert.equal(error.message, "VOICE_BOT_CALL_NOT_FOUND"); return false; });
          const session = (await getVoiceBotSession(who, bot.id, sessionOf[key])) !== null;
          equal([open, session], [calls.includes(key), calls.includes(key)], `${label}: opening the ${key} call and its session`);
        }
        const dashboard = await voiceBotDashboard(who, { days: 30 });
        equal([dashboard.totals.placed, dashboard.totals.answered, dashboard.totals.interested, dashboard.limited], [expected.length, expected.length, expected.length, limited], `${label}: dashboard totals (test calls never count)`);
        equal([dashboard.outcomes.reduce((sum, row) => sum + row.count, 0), dashboard.daily.reduce((sum, row) => sum + row.placed, 0)], [expected.length, expected.length], `${label}: dashboard results and days`);
        equal(nameOf(callOf, dashboard.toListen.map((row) => row.id)), calls, `${label}: dashboard calls to listen to`);
        equal((await voiceBotDashboard(who, { days: 7, botId: bot.id })).totals.placed, expected.length, `${label}: one bot's results`);
        equal((await voiceBotPerformanceReport(who, { ...NO_REPORT_FILTERS })).totals.placed, expected.length, `${label}: the Voice Bot Performance report`);
      });
    };
    await verify("all records", boss, everything, ["repTest"]);
    await verify("own records", rep, ["rep", "deal"], ["repTest"]);
    await verify("own records, a manager", manager, ["rep", "deal"]);
    await verify("team records", teamLead, ["mate"]);
    await verify("a partner login, whatever the role says", partner, ["partner"]);
    await q(`insert into "RecordShare" (id, "tenantId", "recordType", "recordId", "sharedUserIds") values ($1, $2, 'LEAD', $3, $4)`, [randomUUID(), tenantId, leads.boss, [mate]]);
    await verify("own records and one shared lead", mate, ["mate", "boss"]);
    await q(`update "Lead" set "ownerId" = $1 where id = $2`, [mate, leads.rep]);
    await verify("after the lead moves to someone else", rep, ["deal"], ["repTest"]);

    // Cancelling a waiting call needs access to its lead as well.
    await q(`update "VoiceBotCall" set status = 'QUEUED' where id = any($1::text[])`, [[callOf.mate, callOf.deal]]);
    const repUser = await user(rep);
    await refused(() => as(repUser, () => cancelVoiceBotCall(repUser, bot.id, callOf.mate)), "VOICE_BOT_CALL_NOT_CANCELLABLE", "a waiting call of someone else's lead can't be cancelled");
    equal((await q(`select status from "VoiceBotCall" where id = $1`, [callOf.mate]))[0].status, "QUEUED", "and it stays in the queue");
    await as(repUser, () => cancelVoiceBotCall(repUser, bot.id, callOf.deal));
    equal((await q(`select status from "VoiceBotCall" where id = $1`, [callOf.deal]))[0].status, "CANCELLED", "one's own can");

    // Another workspace sees nothing, whatever its role.
    const foreigner = await user(await person("Foreign admin", await role({ recordAccess: "ALL", modules: { admin: "full" } }, otherTenantId), { tenant: otherTenantId }));
    await as(foreigner, async () => {
      equal([(await getFormSubmissionsForTenant(foreigner, formId, 100, 0)).total, (await listVoiceBotCalls(foreigner, bot.id)).length], [0, 0], "nothing for another workspace");
    });
    console.log(`linked-record-access-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["VoiceBotCall", "VoiceBotSession", "FormSubmission", "Form", "RecordShare", "VoiceBot", "Task", "Activity", "Opportunity", "Lead", "ActivityType"]) {
      await q(`delete from "${table}" where "tenantId" = any($1::text[])`, [tenants]).catch(() => undefined);
    }
    await q(`delete from "StageDefinition" where "opportunityTypeId" in (select id from "OpportunityType" where "tenantId" = any($1::text[]))`, [tenants]).catch(() => undefined);
    for (const table of ["OpportunityType", "FieldDefinition", "ObjectDefinition", "AuditLog", "User", "Role", "Team"]) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]).catch(() => undefined);
    await pool.end();
  }
}

// Ends the process itself: with Redis on (CI), the rate limiter and job queues keep a connection open.
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
