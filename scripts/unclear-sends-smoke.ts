/**
 * Local-only check of messages whose sending is unclear (SVC-01): a worker that is killed, an answer that never comes,
 * a late delivery report and "Send again". Temporary workspace, made-up provider answers: nothing is sent.
 * Run: npx tsx scripts/unclear-sends-smoke.ts
 */
import { createRequire } from "module";
import { spawnSync } from "node:child_process";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import pg from "pg";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import {
  listCommunicationEventsForTenant, listCommunicationOutboxForTenant, processCommunicationOutbox, queueCommunicationForTenant, recordProviderWebhookForConfig, upsertCommunicationProviderForTenant,
} from "../src/lib/server/communications";
import { createLeadForTenant } from "../src/lib/server/crm";
import { getMarketingCampaignForTenant } from "../src/lib/server/marketing-communications";
import { OutboundTimeoutError } from "../src/lib/server/safe-fetch";
import { smsTransport } from "../src/lib/server/sms";
import { twilioSignature } from "../src/lib/server/sms/twilio";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

process.env.APP_URL = "https://crm.example.com";
const transport = (answer: (url: string, init: any) => unknown) => { smsTransport.fetch = (async (url: string, init: any) => answer(String(url), init)) as unknown as typeof smsTransport.fetch; };
const reply = (status: number, body: unknown) => ({ status, ok: status < 300, headers: new Headers(), text: typeof body === "string" ? body : JSON.stringify(body), truncated: false });
const die = () => { process.kill(process.pid, "SIGKILL"); return new Promise(() => undefined); };

/** A worker of its own that is killed: right after the provider took the message, or after it picked the message up. */
async function stoppedWorker(where: string) {
  transport(die);
  if (where === "before-the-call") {
    const real = pg.Client.prototype.query as any;
    (pg.Client.prototype as any).query = function (this: unknown, ...args: any[]) {
      return /communication worker starts/.test(String(args[0]?.text ?? args[0])) ? die() : real.apply(this, args);
    };
  }
  await processCommunicationOutbox(100);
}

async function main() {
  for (const value of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname), "Local database required");
  const at = process.argv.indexOf("--stopped");
  if (at > 0) return stoppedWorker(process.argv[at + 1]);
  const pool = getPool();
  const q = (sql: string, values: unknown[] = []) => pool.query(sql, values);
  const one = async (sql: string, values: unknown[] = []) => (await q(sql, values)).rows[0] as any;
  const tenantId = randomUUID();
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks++; };
  const ok = (value: unknown, what: string) => { assert.ok(value, what); checks++; };
  const as = <T>(user: any, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: user.id, roleId: user.roleId ?? null }, work);

  try {
    await q('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now())', [tenantId, "Unclear sends check"]);
    await q('insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,$3)', [randomUUID(), tenantId, { generalSettings: { defaultPhoneCountry: "IN" } }]);
    const person = async (roleName: string, permissions: object) => {
      const roleId = randomUUID(), id = randomUUID();
      await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [roleId, tenantId, roleName, permissions]);
      await q(`insert into "User" (id,"tenantId",email,name,password,"roleId",status,"updatedAt") values ($1,$2,$3,$4,$5,$6,'ACTIVE',now())`, [id, tenantId, `${id}@smoke.invalid`, roleName, "not-a-real-password", roleId]);
      return (await getCurrentUserById(id)) as any;
    };
    const admin = await person("Tenant Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const counsellor = await person("Counsellor", { recordAccess: "OWN", modules: { leads: "full" } });
    ok(admin.isTenantAdmin && !counsellor.isTenantAdmin, "an admin and a counsellor");
    const authToken = randomUUID().replaceAll("-", ""), accountSid = `AC${randomUUID().replaceAll("-", "")}`;
    const provider: any = await as(admin, () => upsertCommunicationProviderForTenant(admin, { channel: "SMS", name: "Texts", providerType: "TWILIO", config: { senderId: "+14150000000", accountSid }, secretConfig: { authToken } } as any));
    const lead: any = await as(admin, () => createLeadForTenant(admin, { name: "Asha Rao", phone: "9800000001" }));
    const own: any = await as(admin, () => createLeadForTenant(admin, { name: "Ravi Rao", phone: "9800000002" }));
    await q('update "Lead" set "ownerId" = $1 where id = $2', [counsellor.id, own.id]);

    const queue = async (over: Record<string, unknown> = {}) => (await as(admin, () => queueCommunicationForTenant(admin, { channel: "SMS", recipient: "+919800000001", entityType: "LEAD", entityId: lead.id, sourceType: "MANUAL", body: `Hello ${randomUUID()}`, ...over } as any)) as any).id as string;
    const row = (id: string) => one('select status, attempts, error, "providerMessageId", "leaseExpiresAt", "nextAttemptAt" <= now() as due from "CommunicationOutbox" where id = $1', [id]);
    const events = async (id: string) => (await q('select "eventType" from "CommunicationDeliveryEvent" where "outboxId" = $1 order by "occurredAt", "createdAt"', [id])).rows.map((event: any) => event.eventType as string);
    const expire = (id: string) => q(`update "CommunicationOutbox" set "leaseExpiresAt" = now() - interval '1 second' where id = $1 and status = 'SENDING'`, [id]);
    const due = (id: string) => q(`update "CommunicationOutbox" set "nextAttemptAt" = now() - interval '1 second' where id = $1`, [id]);
    const tick = () => processCommunicationOutbox(100);
    const outcome = async (id: string) => (await one('select a.outcome from "CommunicationOutbox" o join "Activity" a on a.id = o."activityId" where o.id = $1', [id]))?.outcome;
    let calls: URLSearchParams[] = [];
    const answers = (give: () => unknown) => { calls = []; transport((_url, init) => { calls.push(new URLSearchParams(init.body)); return give(); }); };
    const network = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
    const fail = (error: unknown) => () => { throw error; };
    const accepted = (sid: string) => () => reply(201, { sid, status: "queued" });

    // 1. Nobody knows: never again by itself, one event, no other way out.
    const fallback = { channel: "SMS", recipient: "+919800000009", body: "Instead" };
    const unclear: string[] = [];
    for (const [give, what] of [[fail(new OutboundTimeoutError(20_000)), "no answer in time"], [fail(network("ECONNRESET")), "a cut connection"], [() => reply(201, "<html>"), "an answer nobody can read"], [() => reply(502, "<html>"), "a fault on the way"]] as const) {
      const id = await queue({ payload: { fallback } });
      unclear.push(id);
      answers(give);
      await tick(); await due(id); await tick();
      const after = await row(id);
      equal([after.status, after.attempts, after.leaseExpiresAt, calls.length], ["UNKNOWN_ACCEPTANCE", 1, null, 1], `${what}: it waits, and isn't sent again`);
      equal((await events(id)).filter((type) => type !== "QUEUED"), ["UNKNOWN_ACCEPTANCE"], `${what}: one event`);
      ok(/^SMS_UNCONFIRMED: /.test(after.error), `${what}: the reason`);
    }
    equal((await one(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2`, [tenantId, fallback.recipient])).n, 0, "the other way out isn't used");

    // 2. Surely not taken: tried again, as before.
    for (const [give, what] of [[fail(network("ECONNREFUSED")), "a refused connection"], [() => reply(429, { code: 20429 }), "too many at once"], [() => reply(503, {}), "try later"]] as const) {
      const id = await queue();
      answers(give);
      await tick();
      equal([(await row(id)).status, (await row(id)).attempts], ["QUEUED", 1], `${what}: it waits for another try`);
      await due(id);
      answers(accepted(`SM${id}`));
      await tick();
      equal([(await row(id)).status, (await row(id)).providerMessageId, calls.length], ["SENT", `SM${id}`, 1], `${what}: then it is sent`);
    }
    const final = await queue({ payload: { fallback } });
    answers(() => reply(400, { code: 21211 }));
    await tick();
    equal([(await row(final)).status, (await one(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2`, [tenantId, fallback.recipient])).n], ["FAILED", 1], "a clear refusal still uses the other way out");
    await q('delete from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2', [tenantId, fallback.recipient]);

    // 3. The worker is killed: between the provider's answer and the write, and before the provider was contacted.
    const stopped = (where: string) => {
      const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1], "--stopped", where], { env: process.env, encoding: "utf8", timeout: 60_000 });
      assert.equal(child.signal, "SIGKILL", `the other worker should have been killed: ${child.stderr}`);
    };
    const taken = await queue();
    stopped("after-the-answer");
    equal((await row(taken)).status, "SENDING", "killed after the provider took it");
    answers(accepted("SM-twice"));
    await tick();
    equal([(await row(taken)).status, calls.length], ["SENDING", 0], "left alone while its time runs");
    await expire(taken); await tick(); await tick();
    equal([(await row(taken)).status, (await row(taken)).leaseExpiresAt, calls.length], ["UNKNOWN_ACCEPTANCE", null, 0], "then it waits for the provider's answer and isn't sent twice");
    equal((await events(taken)).filter((type) => type !== "QUEUED"), ["UNKNOWN_ACCEPTANCE"], "with one event");
    const untouched = await queue();
    stopped("before-the-call");
    equal((await row(untouched)).status, "SENDING", "killed before the provider was contacted");
    await expire(untouched);
    answers(accepted("SM-first"));
    await tick();
    equal([(await row(untouched)).status, calls.length], ["SENT", 1], "that one surely didn't go out, and is sent");

    // 4. The answer comes after the message was left as unclear: it still counts. And one that lost its message sends nothing.
    const slow = await queue();
    let finish: (value: unknown) => void = () => undefined;
    answers(() => new Promise((resolve) => { finish = resolve; }));
    const first = tick();
    while (!calls.length) await new Promise((resolve) => setTimeout(resolve, 20));
    await expire(slow); await tick();
    equal((await row(slow)).status, "UNKNOWN_ACCEPTANCE", "a worker that takes too long");
    finish(reply(201, { sid: "SM-slow", status: "queued" }));
    await first;
    equal([(await row(slow)).status, (await row(slow)).providerMessageId, (await row(slow)).error], ["SENT", "SM-slow", null], "its answer settles the message");

    // 5. Late delivery reports, found by our own id.
    const reportUrl = (ref: string) => `${provider.webhookUrl}?ref=${ref}`;
    const report = (ref: string, payload: Record<string, string>) => recordProviderWebhookForConfig({
      providerConfigId: provider.id, token: provider.webhookUrl.split("/").at(-1)!, payload,
      signed: { form: new URLSearchParams(payload), search: `?ref=${ref}`, headers: new Headers({ "x-twilio-signature": twilioSignature(reportUrl(ref), new URLSearchParams(payload), authToken) }) },
    });
    answers(fail(new OutboundTimeoutError(20_000)));
    const late = await queue();
    await tick();
    equal(calls[0].get("StatusCallback"), reportUrl(late), "the provider gets our own id of the message");
    equal(await outcome(late), "QUEUED", "the timeline doesn't say it was sent");
    ok((await report(late, { MessageSid: "SM-late", MessageStatus: "delivered" })).ok, "its report comes");
    equal([(await row(late)).status, (await row(late)).providerMessageId, (await row(late)).error, await outcome(late)], ["SENT", "SM-late", null, "DELIVERED"], "delivered");
    equal(((await report(late, { MessageSid: "SM-late", MessageStatus: "delivered" })) as any).duplicate, true, "a second report changes nothing");
    await report(unclear[0], { MessageSid: "SM-bad", MessageStatus: "undelivered", ErrorCode: "30005" });
    equal([(await row(unclear[0])).status, (await row(unclear[0])).error, await outcome(unclear[0])], ["FAILED", "The number isn't in use", "FAILED"], "not delivered");
    const elsewhere = randomUUID();
    ok((await report(elsewhere, { MessageSid: "SM-none", MessageStatus: "delivered" })).ok, "a report about nothing of ours");
    equal((await one(`select "outboxId" from "CommunicationDeliveryEvent" where "tenantId" = $1 and "providerMessageId" = 'SM-none'`, [tenantId])).outboxId, null, "belongs to no message");
    // The report is faster than our own write.
    const quick = await queue();
    transport(async () => { await report(quick, { MessageSid: "SM-quick", MessageStatus: "delivered" }); throw new OutboundTimeoutError(20_000); });
    await tick();
    equal([(await row(quick)).status, (await row(quick)).providerMessageId], ["SENT", "SM-quick"], "a report that comes before we give up counts too");

    // 6. Send again.
    const { sendMessageAgain } = await import("../src/lib/server/send-again");
    const press = (user: any, id: string) => as(user, () => sendMessageAgain(user, id)).then(() => "sent", (error) => error.code ?? error.message);
    equal((await Promise.all([press(admin, unclear[1]), press(admin, unclear[1])])).sort(), ["MESSAGE_NOT_WAITING", "sent"], "pressed twice at once");
    answers(accepted("SM-again"));
    await tick(); await tick();
    equal([(await row(unclear[1])).status, (await row(unclear[1])).providerMessageId, calls.length], ["SENT", "SM-again", 1], "sent once");
    equal(await press(admin, unclear[1]), "MESSAGE_NOT_WAITING", "a sent message can't be sent again");
    equal((await one(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" = 'COMMUNICATION_MESSAGE' and "entityId" = $2`, [tenantId, unclear[1]])).n, 1, "who pressed is kept");
    equal(await press(counsellor, unclear[2]), "MESSAGE_NOT_FOUND", "not on a lead they can't open");
    answers(fail(new OutboundTimeoutError(20_000)));
    const theirs = await queue({ entityId: own.id, recipient: "+919800000002" }), other = await queue({ entityId: own.id, recipient: "+919800000003" }), loose = await queue({ entityType: null, entityId: null });
    await tick();
    equal(await Promise.all([press(counsellor, other), press(counsellor, loose), press(counsellor, randomUUID())]), ["RECIPIENT_NOT_ON_RECORD", "MESSAGE_NOT_FOUND", "MESSAGE_NOT_FOUND"], "only to the lead's own number");
    const seen = (user: any, id: string) => as(user, () => listCommunicationEventsForTenant(user, { entityType: "LEAD", entityId: own.id })).then((rows: any[]) => rows.filter((item) => item.outboxId === id && item.canSendAgain).length);
    equal(await seen(counsellor, theirs), 1, "the lead's page offers it once");
    equal((await as(admin, () => listCommunicationOutboxForTenant(admin, 100))).filter((item: any) => [theirs, unclear[1]].includes(item.id)).map((item: any) => item.canSendAgain).sort(), [false, true], "the message log offers it for the waiting one only");
    equal(await press(counsellor, theirs), "sent", "on their own lead they may");
    await tick();
    equal([(await row(theirs)).status, await seen(counsellor, theirs)], ["UNKNOWN_ACCEPTANCE", 1], "unclear a second time: still one button");
    await press(admin, theirs);
    await report(theirs, { MessageSid: "SM-copy", MessageStatus: "failed", ErrorCode: "30003" });
    equal((await row(theirs)).status, "QUEUED", "the first copy's failure doesn't stop the second");
    await report(theirs, { MessageSid: "SM-copy", MessageStatus: "delivered" });
    answers(accepted("SM-needless"));
    await tick();
    equal([(await row(theirs)).status, calls.length], ["SENT", 0], "the first copy arrived after all: no second one");
    await q('insert into "AiProviderSettings" ("tenantId", "approvalRequiredForExternalSends") values ($1, true)', [tenantId]);
    answers(fail(new OutboundTimeoutError(20_000)));
    const approval = await queue({ entityId: own.id, recipient: "+919800000002" });
    await tick();
    equal([await press(counsellor, approval), await press(admin, approval)], ["APPROVAL_REQUIRED", "sent"], "where messages need approval, an admin does it");
    await q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, 'SMS', '+919800000002', 'STOP', now())`, [randomUUID(), tenantId]);
    answers(accepted("SM-blocked"));
    await tick();
    equal([(await row(approval)).status, calls.length], ["SUPPRESSED", 0], "somebody who opted out meanwhile gets nothing");

    // 7. A campaign says how many wait, apart from the ones still to be sent.
    const campaignId = randomUUID();
    await q(`insert into "MarketingCampaign" (id, "tenantId", name, channel, status, body, "createdBy") values ($1, $2, 'Unclear', 'SMS', 'COMPLETED', 'Hello', $3)`, [campaignId, tenantId, admin.id]);
    for (const outboxId of [unclear[1], unclear[2], unclear[3], final]) {
      await q(`insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "outboxId") values ($1, $2, $3, 'LEAD', $4, '+919800000001', 'QUEUED', $5)`, [randomUUID(), tenantId, campaignId, randomUUID(), outboxId]);
    }
    const stats: any = (await as(admin, () => getMarketingCampaignForTenant(admin, campaignId, { figures: false })))!.stats;
    equal([stats.recipients, stats.queued, stats.unclear, stats.sent, stats.failed], [4, 0, 2, 1, 1], "a campaign's figures");
    console.log(`Unclear sends check passed (${checks} checks)`);
  } finally {
    const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((found: any) => found.table_name as string);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    }
    await q('delete from "Tenant" where id = $1', [tenantId]);
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
