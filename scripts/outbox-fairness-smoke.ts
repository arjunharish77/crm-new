/**
 * Local-only real-database check that one big sender never holds up the others (BE-6):
 *   - messages: workspaces take turns; in a workspace, a reminder goes before a campaign that waits longer; a drain
 *     sends until nothing is left, and leaves a campaign alone once it reached its own speed limit;
 *   - webhooks: addresses take turns, and one that doesn't answer is tried once in a drain, not once per event;
 *   - events for connected apps: the same, app by app.
 * Nothing leaves the computer: the workspaces have no mail server, and the webhook addresses are refused as internal.
 * Temporary workspaces, removed afterwards. Run: tsx scripts/outbox-fairness-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { drainCommunicationOutbox, processCommunicationOutbox } from "../src/lib/server/communications";
import { drainAppEventDeliveries, processAppEventDeliveries } from "../src/lib/server/marketplace-events";
import { drainWebhookOutbox, processWebhookOutbox } from "../src/lib/server/webhook-outbox";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const [big, small] = [randomUUID(), randomUUID()];
  try {
    for (const [id, name] of [[big, "Big"], [small, "Small"]]) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, `Outbox smoke ${name}`]);
    const campaign = randomUUID();
    await q(`insert into "MarketingCampaign" (id, "tenantId", name, channel, status, "audienceType", "audienceConfig", body, "throttlePerMinute", "quietHours") values ($1, $2, 'Big campaign', 'SMS', 'RUNNING', 'MANUAL', '{}', 'Hello', 5, '{"enabled": false}')`, [campaign, big]);
    const queue = (tenantId: string, count: number, minutesAgo: number, sourceType: string, sourceId: string | null) => q(
      `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, payload, status, "nextAttemptAt", "sourceType", "sourceId", "createdAt", "updatedAt", dispatcher)
       select gen_random_uuid(), $1, 'SMS', '+9112345678' || lpad(n::text, 2, '0'), 'Hello', '{}'::jsonb, 'QUEUED', now() - make_interval(mins => $3), $4, $5, now(), now(), 'LEGACY' from generate_series(1, $2::int) n`,
      [tenantId, count, minutesAgo, sourceType, sourceId]);
    await queue(big, 90, 60, "MARKETING_CAMPAIGN", campaign);
    await queue(big, 2, 5, "AUTOMATION", null);
    await queue(small, 3, 1, "MANUAL", null);

    const tried = async () => Object.fromEntries((await q(`select "tenantId" || ':' || "sourceType" as key, count(*) filter (where attempts > 0)::int as tried from "CommunicationOutbox" where "tenantId" = any($1::text[]) group by 1`, [[big, small]])).map((row) => [row.key, row.tried]));
    await processCommunicationOutbox(6);
    let now = await tried();
    check(now[`${small}:MANUAL`] === 3 && now[`${big}:AUTOMATION`] === 2 && now[`${big}:MARKETING_CAMPAIGN`] === 1, `the newest messages of the small workspace and the reminders go before a campaign that waits an hour (${JSON.stringify(now)})`);

    await queue(small, 70, 1, "MANUAL", null);
    const started = Date.now();
    const drained = await drainCommunicationOutbox({ batch: 10, timeBudgetMs: 30_000 });
    now = await tried();
    check(now[`${small}:MANUAL`] === 73, `one drain goes on until all 70 more are dealt with (${now[`${small}:MANUAL`]}, ${drained.processed} in ${Date.now() - started} ms)`);
    check(now[`${big}:MARKETING_CAMPAIGN`] === 5, `the campaign keeps its own limit of 5 a minute (${now[`${big}:MARKETING_CAMPAIGN`]})`);
    const untouched = (await q(`select count(*)::int n from "CommunicationOutbox" where "sourceId" = $1 and attempts = 0 and "nextAttemptAt" < now() - interval '30 minutes'`, [campaign]))[0].n;
    check(untouched >= 70, `and its waiting messages aren't each picked up and put back (${untouched} untouched)`);
    check((await drainCommunicationOutbox({ timeBudgetMs: 5_000 })).busy === false, "a drain can start again afterwards");
    const both = await Promise.all([drainCommunicationOutbox({ timeBudgetMs: 5_000 }), drainCommunicationOutbox({ timeBudgetMs: 5_000 })]);
    check(both.filter((run) => run.busy).length === 1, "but not beside another one");

    const subscription = async (tenantId: string) => {
      const id = randomUUID();
      await q(`insert into "WebhookSubscription" (id, "tenantId", url, events, secret, "isActive", "createdAt", "updatedAt") values ($1, $2, 'http://127.0.0.1:9/hook', '["LEAD_CREATED"]', null, true, now(), now())`, [id, tenantId]);
      return id;
    };
    await q(`insert into "TenantFeature" ("tenantId") values ($1), ($2) on conflict do nothing`, [big, small]).catch(() => undefined);
    const [down, other] = [await subscription(big), await subscription(small)];
    const events = (tenantId: string, id: string, count: number, minutesAgo: number) => q(
      `insert into "WebhookOutbox" (id, "tenantId", "subscriptionId", "eventType", "eventVersion", payload, status, "retryCount", "nextRetryAt", "createdAt", "updatedAt")
       select gen_random_uuid(), $1, $2, 'LEAD_CREATED', 1, '{}'::jsonb, 'PENDING', 0, now() - make_interval(mins => $4), now(), now() from generate_series(1, $3::int)`, [tenantId, id, count, minutesAgo]);
    await events(big, down, 60, 60);
    await events(small, other, 2, 1);
    const handled = async (id: string) => (await q(`select count(*) filter (where "retryCount" > 0 or status <> 'PENDING')::int n from "WebhookOutbox" where "subscriptionId" = $1`, [id]))[0].n;
    await processWebhookOutbox(2);
    check((await handled(down)) === 1 && (await handled(other)) === 1, `two addresses take turns, whoever waits longer (${await handled(down)}, ${await handled(other)})`);
    await drainWebhookOutbox({ batch: 10, timeBudgetMs: 20_000 });
    check((await handled(down)) === 2 && (await handled(other)) === 2, `an address that doesn't answer is tried once more in a drain, not for all its 59 events (${await handled(down)}, ${await handled(other)})`);

    const app = async (tenantId: string, count: number, minutesAgo: number) => {
      const [id, ownerId, roleId] = [randomUUID(), randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{}', now())`, [roleId, tenantId]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Demo', 'x', $4, now())`, [ownerId, tenantId, `outbox.${ownerId.slice(0, 8)}@example.com`, roleId]);
      await q(`insert into "MarketplaceApp" (id, "tenantId", name, "ownerId", "webhookUrl") values ($1, $2, 'Demo app', $3, 'http://127.0.0.1:9/app')`, [id, tenantId, ownerId]);
      await q(`insert into "TenantAppDelivery" (id, "tenantId", "appId", "eventType", payload, "idempotencyKey", status, attempts, "nextRetryAt", "createdAt", "updatedAt")
        select gen_random_uuid(), $1, $2, 'LEAD_CREATED', '{}'::jsonb, 'demo:' || n, 'PENDING', 0, now() - make_interval(mins => $4), now() - make_interval(mins => $4), now() from generate_series(1, $3::int) n`, [tenantId, id, count, minutesAgo]);
      return id;
    };
    const [slowApp, otherApp] = [await app(big, 40, 60), await app(small, 2, 1)];
    const sent = async (id: string) => (await q(`select count(*) filter (where attempts > 0)::int n from "TenantAppDelivery" where "appId" = $1`, [id]))[0].n;
    await processAppEventDeliveries(2);
    check((await sent(slowApp)) === 1 && (await sent(otherApp)) === 1, `two connected apps take turns (${await sent(slowApp)}, ${await sent(otherApp)})`);
    await drainAppEventDeliveries({ batch: 10, timeBudgetMs: 20_000 });
    check((await sent(slowApp)) === 2 && (await sent(otherApp)) === 2, `and one that doesn't answer is tried once more in a drain (${await sent(slowApp)}, ${await sent(otherApp)})`);

    console.log(`outbox-fairness-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [[big, small]]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [[big, small]]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
