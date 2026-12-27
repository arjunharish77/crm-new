/**
 * Local-only real-database check of call campaigns (owner decisions, 27 Dec 2026):
 *   - a changed audience is saved and the people follow it: called or taken people stay with their
 *     result, people nobody has called yet leave when they aren't in it (also ones waiting in a voice
 *     bot's queue, whose call is withdrawn), new ones join; the change is audit-logged;
 *   - an empty audience, a module change with people in the campaign, an id of another workspace and
 *     a person who isn't an admin change nothing;
 *   - "Reached" counts answered calls, not saved outcomes;
 *   - a call from the campaign shows the campaign's script, then the best match;
 *   - only a view the person can open may be chosen; at the start the author's own view does too.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/call-campaign-audience-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { addAudienceToCallCampaign, createCallCampaignForTenant, getCallCampaignAnalyticsForTenant, updateCallCampaignForTenant } from "../src/lib/server/call-campaigns";
import { getBestCallScriptForRecord } from "../src/lib/server/call-scripts";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  try {
    const setUp = async (id: string) => {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Call campaign smoke', now())`, [id]);
      const objectId = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, id]);
      return objectId;
    };
    const objects = { [tenantId]: await setUp(tenantId), [otherTenantId]: await setUp(otherTenantId) };
    const person = async (permissions: unknown) => {
      const [id, roleId] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `Smoke ${roleId.slice(0, 6)}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Demo Counsellor', 'x', $4, 'ACTIVE', now())`, [id, tenantId, `campaign.${id.slice(0, 8)}@smoke.invalid`, roleId]);
      return id;
    };
    const adminId = await person({ recordAccess: "ALL", modules: { admin: "full" } });
    const agentId = await person({ recordAccess: "ALL" });
    const noLeadsId = await person({ recordAccess: "ALL", modules: { leads: "none" } });
    const as = <T>(userId: string, run: (user: any) => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId: null }, async () => run(await getCurrentUserById(userId)));
    const names: Record<string, string> = {};
    const lead = async (name: string, tenant = tenantId) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, source, "updatedAt") values ($1, $2, $3, $4, 'NEW', 'Website', now())`, [id, tenant, objects[tenant], name]);
      names[id] = name;
      return id;
    };
    const [called, taken, waiting, stays, joins, queued] = [await lead("called"), await lead("taken"), await lead("waiting"), await lead("stays"), await lead("joins"), await lead("queued")];
    const foreign = await lead("foreign", otherTenantId);
    const people = async (campaignId: string) => (await q(`select "leadId", status from "CallCampaignMember" where "campaignId" = $1`, [campaignId])).rows.map((row: any) => `${names[row.leadId]} ${row.status}`).sort();
    const set = (campaignId: string, leadId: string, status: string) => q(`update "CallCampaignMember" set status = $3, attempts = 1 where "campaignId" = $1 and "leadId" = $2`, [campaignId, leadId, status]);

    const [campaignScript, bestMatch] = [randomUUID(), randomUUID()];
    for (const [id, name] of [[campaignScript, "Campaign script"], [bestMatch, "Best match"]]) {
      await q(`insert into "CallScript" (id, "tenantId", name, "matchConditions", content) values ($1, $2, $3, $4, 'Hello')`, [id, tenantId, name, id === bestMatch ? { conditions: [{ field: "source", operator: "equals", value: "Website" }], conditionLogic: "AND" } : { conditions: [{ field: "source", operator: "equals", value: "Nothing" }], conditionLogic: "AND" }]);
    }

    // 1. The audience changes on a campaign people call.
    const campaign = await as(adminId, (user) => createCallCampaignForTenant(user, { name: "Smoke campaign", audienceType: "MANUAL", audienceConfig: { recordIds: [called, taken, waiting, stays] }, callScriptId: campaignScript }));
    await as(adminId, (user) => addAudienceToCallCampaign(user, campaign.id));
    await set(campaign.id, called, "COMPLETED");
    await set(campaign.id, taken, "QUEUED");
    const recordIds = [stays, joins, foreign, "not-a-record"];
    const changed = await as(adminId, (user) => updateCallCampaignForTenant(user, campaign.id, { audienceType: "MANUAL", audienceConfig: { recordIds } }));
    equal(changed.audienceChange, { joined: 1, left: 1 }, "one joined, one left; another workspace's lead and an unknown id are skipped");
    equal(await people(campaign.id), ["called COMPLETED", "joins PENDING", "stays PENDING", "taken QUEUED"], "people already called or taken stay with their result");
    equal((await q(`select "audienceConfig" from "CallCampaign" where id = $1`, [campaign.id])).rows[0].audienceConfig, { recordIds }, "the new audience is saved");
    equal(Number((await q(`select count(*) from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE' and "after"::text like '%audienceChange%'`, [tenantId, campaign.id])).rows[0].count), 1, "and audit-logged");
    const list = randomUUID();
    await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, 'Empty list', 'STATIC', true, $3, now())`, [list, tenantId, adminId]);
    const before = await people(campaign.id);
    for (const [input, code] of [[{ audienceType: "LEAD_LIST", audienceConfig: { leadListId: list } }, "CAMPAIGN_AUDIENCE_EMPTY"], [{ module: "OPPORTUNITY" }, "CAMPAIGN_MODULE_LOCKED"]] as const) {
      await assert.rejects(() => as(adminId, (user) => updateCallCampaignForTenant(user, campaign.id, input)), { message: code });
      checks++;
    }
    await assert.rejects(() => as(agentId, (user) => updateCallCampaignForTenant(user, campaign.id, { audienceConfig: { recordIds: [joins] } })), { message: "FORBIDDEN" });
    checks++;
    equal(await people(campaign.id), before, "a refused change leaves everyone in place");
    await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") values (gen_random_uuid(), $1, $2::uuid, $3, $4, now())`, [tenantId, list, stays, adminId]);
    equal((await as(adminId, (user) => updateCallCampaignForTenant(user, campaign.id, { audienceType: "LEAD_LIST", audienceConfig: { leadListId: list } }))).audienceChange, { joined: 0, left: 1 }, "the audience can change to a list");

    // 2. Reached.
    const reached = async (id: string) => as(adminId, async (user) => { const result = await getCallCampaignAnalyticsForTenant(user, id); return [result.completed, result.reached, result.contactRate]; });
    const call = (leadId: string, status: string, duration: number, direction = "OUTBOUND") => q(`insert into "TelephonyCallLog" (id, "tenantId", "callId", "agentId", "leadId", status, duration, direction, "startedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now())`, [randomUUID(), tenantId, `smoke-${randomUUID()}`, agentId, leadId, status, duration, direction]);
    await call(called, "no-answer", 0);
    await call(called, "completed", 0);
    await call(called, "completed", 40, "INBOUND");
    await call(stays, "completed", 40);
    equal(await reached(campaign.id), [1, 0, 0], "an outcome on an unanswered call isn't reached, nor is a call nobody took from the campaign");
    await call(called, "completed", 40);
    equal(await reached(campaign.id), [1, 1, 33.33], "one of three people answered");

    // 3. A campaign a voice bot dials: a call still waiting in its queue is withdrawn with its person.
    const botId = randomUUID();
    await q(`insert into "VoiceBot" (id, "tenantId", name, status) values ($1, $2, 'Smoke bot', 'LIVE')`, [botId, tenantId]);
    const botCampaign = await as(adminId, (user) => createCallCampaignForTenant(user, { name: "Bot campaign", audienceConfig: { recordIds: [queued, called, taken] } }));
    await as(adminId, (user) => addAudienceToCallCampaign(user, botCampaign.id));
    const memberOf = async (leadId: string) => (await q(`select id from "CallCampaignMember" where "campaignId" = $1 and "leadId" = $2`, [botCampaign.id, leadId])).rows[0].id;
    const botCall = async (leadId: string, status: string) => {
      const id = randomUUID();
      await q(`insert into "VoiceBotCall" (id, "tenantId", "botId", "firstAttemptId", attempt, trigger, status, "leadId", phone, "campaignMemberId") values ($1, $2, $3, $1, 1, 'CAMPAIGN', $4, $5, '', $6)`, [id, tenantId, botId, status, leadId, await memberOf(leadId)]);
      await set(botCampaign.id, leadId, status === "COMPLETED" ? "COMPLETED" : "QUEUED");
      return id;
    };
    const waitingCall = await botCall(queued, "QUEUED");
    await botCall(called, "COMPLETED");
    const machine = await botCall(taken, "MACHINE");
    equal((await reached(botCampaign.id))[1], 1, "a voice bot's conversation is reached, an answering machine isn't");
    equal((await as(adminId, (user) => updateCallCampaignForTenant(user, botCampaign.id, { audienceConfig: { recordIds: [joins] } }))).audienceChange, { joined: 1, left: 1 }, "a person still waiting for the bot leaves");
    equal(await people(botCampaign.id), ["called COMPLETED", "joins PENDING", "taken QUEUED"], "a person the bot has rung stays");
    equal((await q(`select id, status from "VoiceBotCall" where id = any($1::text[]) order by status`, [[waitingCall, machine]])).rows.map((row: any) => row.status), ["CANCELLED", "MACHINE"], "and the waiting call is withdrawn");

    // 4. The script.
    const script = (userId: string, campaignId?: string) => as(userId, async (user) => (await getBestCallScriptForRecord(user, "LEAD", stays, campaignId)).script?.name);
    equal([await script(agentId), await script(agentId, campaign.id), await script(agentId, botCampaign.id), await script(agentId, randomUUID())], ["Best match", "Campaign script", "Best match", "Best match"], "the campaign's script comes first, else the best match");
    equal(await script(noLeadsId, campaign.id), "Campaign script", "also for a caller whose role can't open leads");
    await q(`update "CallScript" set "isActive" = false where id = $1`, [campaignScript]);
    equal(await script(agentId, campaign.id), "Best match", "a switched-off script isn't shown");

    // 5. The audience is a view only its owner can open.
    const colleagueId = await person({ recordAccess: "ALL", modules: { admin: "full" } });
    const privateView = async (ownerId: string) => {
      const id = randomUUID();
      await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "createdBy", "updatedAt") values ($1, $2, 'Private view', 'LEADS', $3, 'SAVED_VIEW', false, $4, now())`,
        [id, tenantId, { scope: "PRIVATE", tabs: [{ id: "t", name: "Leads", module: "LEADS", filters: { logic: "AND", conditions: [] } }] }, ownerId]);
      return { audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: id } };
    };
    const [mine, theirs] = [await privateView(adminId), await privateView(colleagueId)];
    const notOpen = async (run: Promise<unknown>, message = "AUDIENCE_VIEW_NOT_OPEN") => { await assert.rejects(run, { message }); checks++; };
    await notOpen(as(adminId, (user) => createCallCampaignForTenant(user, { name: "Not mine", ...theirs })));
    const viewCampaign = await as(adminId, (user) => createCallCampaignForTenant(user, { name: "View campaign", ...mine }));
    await notOpen(as(adminId, (user) => updateCallCampaignForTenant(user, viewCampaign.id, theirs)));
    await as(colleagueId, (user) => updateCallCampaignForTenant(user, viewCampaign.id, { name: "Renamed" }));
    equal((await as(colleagueId, (user) => updateCallCampaignForTenant(user, viewCampaign.id, { status: "ACTIVE" }))).status, "ACTIVE", "a colleague can start a campaign that goes to its author's own view");
    equal((await as(colleagueId, (user) => addAudienceToCallCampaign(user, viewCampaign.id))).added > 0, true, "and add its people");
    // Someone who left behind a campaign to a view neither they nor the person starting it can open.
    await q(`update "CallCampaign" set status = 'DRAFT', "audienceConfig" = $2 where id = $1`, [viewCampaign.id, (await privateView(agentId)).audienceConfig]);
    await notOpen(as(colleagueId, (user) => updateCallCampaignForTenant(user, viewCampaign.id, { status: "ACTIVE" })));
    await q(`update "CustomReport" set "deletedAt" = now() where id = $1`, [mine.audienceConfig.savedViewId]);
    await notOpen(as(adminId, (user) => createCallCampaignForTenant(user, { name: "Deleted view", ...mine })), "AUDIENCE_VIEW_NOT_FOUND");

    console.log(`call-campaign-audience-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
    for (const id of [tenantId, otherTenantId]) {
      for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
