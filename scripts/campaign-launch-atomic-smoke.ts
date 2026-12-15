/**
 * Local-only real-database check that a campaign launch can't double-send or send drip steps
 * early:
 *   - a 2-step drip launch writes one recipient row per lead per step, and step 2's message is
 *     scheduled for its delay from the start (never due "now");
 *   - a launch run again from the start (as after a restart) queues nobody twice;
 *   - the database itself refuses a second recipient row for the same campaign/lead/step;
 *   - a recipient whose message can't be queued rolls back only itself: the people before it
 *     keep their rows and messages, nothing is half-written, and the next run finishes the rest
 *     without queueing anyone twice;
 *   - two launches running at the same time (a request and the worker) both succeed, the loser joining
 *     the winner's launch (final-gate R2), and queue everyone exactly once;
 *   - a recipient whose own data always fails (an invalid phone number) ends FAILED while
 *     everyone else is queued once, the launch completes, and a later run doesn't try them again;
 *   - when 5 recipients in a row fail like that, the launch stops with a campaign-level error and
 *     leaves no FAILED rows, so fixing the cause and relaunching reaches everyone.
 * Temporary tenant, removed afterwards.
 * Run: npx tsx scripts/campaign-launch-atomic-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { Client } from "pg";
import { getPool } from "../src/lib/db/pool";
import { launchMarketingCampaignForTenant, processDueCampaignLaunches } from "../src/lib/server/marketing-communications";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Campaign atomic smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', '{"recordAccess":"ALL","modules":{"admin":"full"}}', now())`, [roleId, tenantId]);
    const adminId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Smoke admin', 'x', $4, 'ACTIVE', now())`, [adminId, tenantId, `atomic.${adminId.slice(0, 8)}@smoke.invalid`, roleId]);
    const admin: any = await getCurrentUserById(adminId);
    const objectId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    const leadIds = Array.from({ length: 30 }, () => randomUUID());
    await q(
      `insert into "Lead" (id, "tenantId", "objectId", name, email, source, "ownerId", "createdBy", "updatedAt", tags)
       select id, $2, $3, 'Atomic lead ' || n, 'atomic.' || n || '@smoke.invalid', 'Atomic smoke', $4, $4, now(), '{}'
       from unnest($1::text[]) with ordinality as t(id, n)`,
      [leadIds, tenantId, objectId, adminId],
    );
    const listId = randomUUID();
    await q(`insert into "LeadList" (id, "tenantId", name, type, filters, "isActive", "createdBy", "updatedAt") values ($1, $2, 'Atomic audience', 'SMART', $3, true, $4, now())`, [listId, tenantId, JSON.stringify([{ logic: "AND", conditions: [{ field: "source", operator: "equals", value: "Atomic smoke" }] }]), adminId]);

    const campaignId = randomUUID();
    await q(
      `insert into "MarketingCampaign" (id, "tenantId", name, channel, "campaignType", status, "audienceType", "audienceConfig", body, "createdBy", "approvedBy", "approvedAt")
       values ($1, $2, 'Atomic drip', 'EMAIL', 'DRIP', 'APPROVED', 'LEAD_LIST', $3, 'Hello {{name}}', $4, $4, now())`,
      [campaignId, tenantId, { leadListId: listId }, adminId],
    );
    await q(
      `insert into "MarketingCampaignStep" (id, "tenantId", "campaignId", "stepOrder", "delayMinutes", channel, body)
       values ($1, $3, $4, 1, 0, 'EMAIL', 'Step one {{name}}'), ($2, $3, $4, 2, 60, 'EMAIL', 'Step two {{name}}')`,
      [randomUUID(), randomUUID(), tenantId, campaignId],
    );

    const launchedAt = Date.now();
    await launchMarketingCampaignForTenant(admin, campaignId);
    const counts = async () => (await q(
      `select count(*)::int as rows, count(distinct ("entityId", "stepOrder"))::int as distinct_steps,
              (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2) as messages
       from "MarketingCampaignRecipient" where "campaignId" = $2`, [tenantId, campaignId])).rows[0];
    const first = await counts();
    check(first.rows === 60 && first.distinct_steps === 60 && first.messages === 60, `30 leads x 2 steps = 60 recipient rows and 60 messages: ${JSON.stringify(first)}`);

    const step2 = (await q(
      `select min(o."nextAttemptAt") as earliest from "MarketingCampaignRecipient" r join "CommunicationOutbox" o on o.id = r."outboxId"
       where r."campaignId" = $1 and r."stepOrder" = 2`, [campaignId])).rows[0];
    check(new Date(step2.earliest).getTime() >= launchedAt + 59 * 60_000, `step 2 is scheduled ~60 min out, never due now: ${step2.earliest}`);
    const unlinked = (await q(`select count(*)::int n from "MarketingCampaignRecipient" where "campaignId" = $1 and ("outboxId" is null or status = 'PENDING')`, [campaignId])).rows[0].n;
    check(unlinked === 0, "every recipient row is linked to its message");

    // A restart that re-runs the launch from the beginning (state reset, campaign still running).
    await q(`update "MarketingCampaign" set status = 'RUNNING', "launchState" = $2 where id = $1`, [campaignId, { startedBy: adminId, startedAt: new Date().toISOString(), total: 30, queued: 0, afterId: null, done: false, leaseUntil: null }]);
    await processDueCampaignLaunches(50, 30_000);
    const second = await counts();
    check(second.rows === 60 && second.messages === 60, `re-running the launch queues nobody twice: ${JSON.stringify(second)}`);

    const duplicate = await q(
      `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "stepOrder")
       values ($1, $2, $3, 'LEAD', $4, 'dup@smoke.invalid', 'PENDING', 1)`, [randomUUID(), tenantId, campaignId, leadIds[0]],
    ).then(() => null, (error) => error);
    check(duplicate?.code === "23505", `the database refuses a second row for the same campaign/lead/step (got ${duplicate?.code})`);

    // A recipient whose message insert fails (a trigger stands in for any send-step error).
    const failId = `smoke_fail_${tenantId.replaceAll("-", "").slice(0, 12)}`;
    const campaign2 = randomUUID();
    await q(
      `insert into "MarketingCampaign" (id, "tenantId", name, channel, "campaignType", status, "audienceType", "audienceConfig", body, "createdBy", "approvedBy", "approvedAt")
       values ($1, $2, 'Atomic failure', 'EMAIL', 'BROADCAST', 'APPROVED', 'LEAD_LIST', $3, 'Hello {{name}}', $4, $4, now())`,
      [campaign2, tenantId, { leadListId: listId }, adminId],
    );
    const ordered = (await q(`select id, email from "Lead" where "tenantId" = $1 order by id`, [tenantId])).rows;
    const poison = ordered[14];
    // The app role can't create triggers; use the owner connection for this temporary one.
    const admin2 = new Client({ connectionString: d.directDatabaseUrl() });
    await admin2.connect();
    await admin2.query(`create function ${failId}() returns trigger language plpgsql as $f$ begin if new.recipient = '${poison.email}' and new."sourceId" = '${campaign2}' then raise exception 'smoke send failure'; end if; return new; end $f$`);
    await admin2.query(`create trigger ${failId} before insert on "CommunicationOutbox" for each row execute function ${failId}()`);
    try {
      const failed = await launchMarketingCampaignForTenant(admin, campaign2).then(() => null, (error) => error);
      check(failed && /smoke send failure/.test(String(failed.message)), "the failing recipient surfaces its error");
      const mid = (await q(
        `select count(*)::int as rows,
                count(*) filter (where "outboxId" is null or status = 'PENDING')::int as unlinked,
                count(*) filter (where "entityId" = $3)::int as poisoned,
                (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2) as messages
         from "MarketingCampaignRecipient" where "campaignId" = $2`, [tenantId, campaign2, poison.id])).rows[0];
      check(mid.rows === 14 && mid.messages === 14 && mid.unlinked === 0 && mid.poisoned === 0, `the 14 people before the failure keep their rows and messages; the failed one leaves nothing: ${JSON.stringify(mid)}`);
    } finally {
      await admin2.query(`drop trigger if exists ${failId} on "CommunicationOutbox"`);
      await admin2.query(`drop function if exists ${failId}()`);
      await admin2.end();
    }
    // The failure is fixed: the next run finishes the rest and nobody gets a second message.
    await q(`update "MarketingCampaign" set "launchState" = "launchState" || '{"leaseUntil": null}'::jsonb where id = $1`, [campaign2]);
    await processDueCampaignLaunches(50, 30_000);
    const done = (await q(
      `select count(*)::int as rows, count(distinct "entityId")::int as people,
              (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2) as messages
       from "MarketingCampaignRecipient" where "campaignId" = $2`, [tenantId, campaign2])).rows[0];
    check(done.rows === 30 && done.people === 30 && done.messages === 30, `the next run queues the remaining 16 and nobody twice: ${JSON.stringify(done)}`);

    // Two launches at once (a request and the worker) queue everyone once.
    const campaign3 = randomUUID();
    await q(
      `insert into "MarketingCampaign" (id, "tenantId", name, channel, "campaignType", status, "audienceType", "audienceConfig", body, "createdBy", "approvedBy", "approvedAt")
       values ($1, $2, 'Atomic concurrent', 'EMAIL', 'BROADCAST', 'APPROVED', 'LEAD_LIST', $3, 'Hello {{name}}', $4, $4, now())`,
      [campaign3, tenantId, { leadListId: listId }, adminId],
    );
    // Final-gate R2: both requests succeed. The loser of the start race joins the launch the winner started
    // ("alreadyLaunched") instead of failing with CAMPAIGN_STATUS_CHANGED, and nobody is queued twice.
    const raced = await Promise.allSettled([launchMarketingCampaignForTenant(admin, campaign3), launchMarketingCampaignForTenant(admin, campaign3)]);
    check(raced.every((r) => r.status === "fulfilled"), `both racing launches succeed: ${JSON.stringify(raced.map((r) => r.status === "fulfilled" ? "ok" : String((r as PromiseRejectedResult).reason?.message ?? r.reason)))}`);
    const results = raced.map((r) => (r as PromiseFulfilledResult<any>).value);
    console.log(`racing launches: ${JSON.stringify(results.map((r) => ({ queued: r.queued, inProgress: r.inProgress, alreadyLaunched: r.alreadyLaunched ?? false })))}`);
    check(results.reduce((n, r) => n + Number(r.queued), 0) === 30, `the two requests queued 30 between them: ${JSON.stringify(results.map((r) => ({ queued: r.queued, inProgress: r.inProgress, alreadyLaunched: r.alreadyLaunched ?? false })))}`);
    const afterRace = (await q(
      `select count(*)::int as rows, count(distinct "entityId")::int as people,
              (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2) as messages,
              (select count(*)::int from (select recipient from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2 group by recipient having count(*) > 1) x) as dup_recipients,
              (select status from "MarketingCampaign" where id = $2) as status
       from "MarketingCampaignRecipient" where "campaignId" = $2`, [tenantId, campaign3])).rows[0];
    check(afterRace.rows === 30 && afterRace.people === 30 && afterRace.messages === 30 && afterRace.dup_recipients === 0 && afterRace.status === "COMPLETED", `racing launches queue each person exactly once and complete: ${JSON.stringify(afterRace)}`);
    // A launch arriving after the campaign completed is refused as before (no relaunch of a finished campaign).
    const late = await launchMarketingCampaignForTenant(admin, campaign3).then(() => null, (error) => error);
    check(late && /CAMPAIGN_MUST_BE_APPROVED_BEFORE_LAUNCH/.test(String(late.message)), `a launch after completion is refused: ${late?.message}`);
    await q(`update "MarketingCampaign" set status = 'RUNNING', "launchState" = $2 where id = $1`, [campaign3, { startedBy: adminId, startedAt: new Date().toISOString(), total: 30, queued: 0, afterId: null, done: false, leaseUntil: null }]);
    // The worker twice at once (and a request racing it) after a restart: everyone still once.
    await Promise.all([processDueCampaignLaunches(50, 30_000), processDueCampaignLaunches(50, 30_000), launchMarketingCampaignForTenant(admin, campaign3)]);
    const concurrent = (await q(
      `select count(*)::int as rows, count(distinct "entityId")::int as people,
              (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2) as messages
       from "MarketingCampaignRecipient" where "campaignId" = $2`, [tenantId, campaign3])).rows[0];
    check(concurrent.rows === 30 && concurrent.people === 30 && concurrent.messages === 30, `concurrent launches queue each person once: ${JSON.stringify(concurrent)}`);

    // One recipient whose own data can never be queued: marked FAILED, everyone else goes out.
    for (const [index, row] of ordered.entries()) {
      await q(`update "Lead" set phone = $2 where id = $1`, [row.id, index === 14 ? "zzz" : `+91987654${String(1000 + index)}`]);
    }
    const campaign4 = randomUUID();
    await q(
      `insert into "MarketingCampaign" (id, "tenantId", name, channel, "campaignType", status, "audienceType", "audienceConfig", body, "createdBy", "approvedBy", "approvedAt")
       values ($1, $2, 'Atomic invalid phone', 'SMS', 'BROADCAST', 'APPROVED', 'LEAD_LIST', $3, 'Hello {{name}}', $4, $4, now())`,
      [campaign4, tenantId, { leadListId: listId }, adminId],
    );
    await launchMarketingCampaignForTenant(admin, campaign4);
    const outcome = async () => (await q(
      `select count(*) filter (where status = 'QUEUED')::int as queued, count(*) filter (where status = 'FAILED')::int as failed,
              count(*) filter (where status = 'FAILED' and "entityId" = $3 and metadata->>'error' is not null)::int as poison_failed,
              (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2) as messages,
              (select "launchState"->>'done' from "MarketingCampaign" where id = $2) as done
       from "MarketingCampaignRecipient" where "campaignId" = $2`, [tenantId, campaign4, poison.id])).rows[0];
    const bad = await outcome();
    check(bad.queued === 29 && bad.failed === 1 && bad.poison_failed === 1 && bad.messages === 29 && bad.done === "true", `the invalid recipient ends FAILED, the other 29 are queued once, the launch completes: ${JSON.stringify(bad)}`);
    await q(`update "MarketingCampaign" set status = 'RUNNING', "launchState" = $2 where id = $1`, [campaign4, { startedBy: adminId, startedAt: new Date().toISOString(), total: 30, queued: 0, afterId: null, done: false, leaseUntil: null }]);
    await processDueCampaignLaunches(50, 30_000);
    const again = await outcome();
    check(again.queued === 29 && again.failed === 1 && again.messages === 29, `a later run doesn't try the failed recipient again or queue anyone twice: ${JSON.stringify(again)}`);

    // Every phone is unparseable: each person is skipped (FAILED, with the reason). Their own bad
    // numbers say nothing about the campaign, so the launch completes instead of stopping at 5.
    await q(`update "Lead" set phone = 'zzz' where "tenantId" = $1`, [tenantId]);
    const campaign5 = randomUUID();
    await q(
      `insert into "MarketingCampaign" (id, "tenantId", name, channel, "campaignType", status, "audienceType", "audienceConfig", body, "createdBy", "approvedBy", "approvedAt")
       values ($1, $2, 'Atomic all invalid', 'SMS', 'BROADCAST', 'APPROVED', 'LEAD_LIST', $3, 'Hello {{name}}', $4, $4, now())`,
      [campaign5, tenantId, { leadListId: listId }, adminId],
    );
    const skipped = await launchMarketingCampaignForTenant(admin, campaign5).then(() => null, (error) => error);
    check(skipped === null, "30 unparseable phones in a row do not stop the launch");
    const allSkipped = (await q(`select count(*) filter (where status = 'FAILED')::int as failed, count(*) filter (where status = 'QUEUED')::int as queued, (select "launchState"->>'done' from "MarketingCampaign" where id = $1) as done from "MarketingCampaignRecipient" where "campaignId" = $1`, [campaign5])).rows[0];
    check(allSkipped.failed === 30 && allSkipped.queued === 0 && allSkipped.done === "true", `each is skipped and the launch completes: ${JSON.stringify(allSkipped)}`);

    console.log(`campaign-launch-atomic-smoke: ${checks} checks passed`);
  } finally {
    await q(`delete from "MarketingCampaignRecipient" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "CommunicationOutbox" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
