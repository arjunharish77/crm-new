/** Local-only check of the SMS connectors against the database. Temporary tenants, made-up provider answers: nothing is sent. */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { SMS_CODE_DEFAULT_TEXT } from "../src/lib/sms/template-settings";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { blockNumber as blockNumberIn } from "../src/lib/server/blocked-numbers";
import {
  MessagingSettingError, listCommunicationProvidersForTenant as listProviders, processCommunicationOutbox, queueCommunicationForTenant as queueMessage, recordProviderWebhookForConfig,
  upsertCommunicationProviderForTenant as saveProvider, upsertCommunicationTemplateForTenant as saveTemplate,
} from "../src/lib/server/communications";
import { smsTransport } from "../src/lib/server/sms";
import { sendSmsCode as sendCode, smsReady as ready } from "../src/lib/server/sms/code";
import { twilioSignature } from "../src/lib/server/sms/twilio";
import { createLeadForTenant as createLead } from "../src/lib/server/crm";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

process.env.APP_URL = "https://crm.example.com";
// Each of these runs inside its workspace, as a request does: a person's, or a portal visitor's without a person.
const asPerson = <A extends any[], R>(work: (user: any, ...rest: A) => Promise<R>) => (user: any, ...rest: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, () => work(user, ...rest));
const asVisitor = <T>(tenantId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);
const blockNumber = asPerson(blockNumberIn), listCommunicationProvidersForTenant = asPerson(listProviders), queueCommunicationForTenant = asPerson(queueMessage);
const upsertCommunicationProviderForTenant = asPerson(saveProvider), upsertCommunicationTemplateForTenant = asPerson(saveTemplate), createLeadForTenant = asPerson(createLead);
const sendSmsCode = (input: Parameters<typeof sendCode>[0]) => asVisitor(input.tenantId, () => sendCode(input)), smsReady = (tenantId: string) => asVisitor(tenantId, () => ready(tenantId));
const key = () => randomUUID().replaceAll("-", "");

async function main() {
  for (const value of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, values: unknown[] = []) => pool.query(sql, values);
  const one = async (sql: string, values: unknown[] = []) => (await q(sql, values)).rows[0] as any;
  const tenants = [randomUUID(), randomUUID()];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks++; };
  const ok = (value: unknown, what: string) => { assert.ok(value, what); checks++; };

  // The only way out of a connector. Every log line is kept, to look for codes and keys in it at the end.
  let answer: { status: number; body: unknown } = { status: 200, body: {} };
  const calls: { url: string; init: any }[] = [];
  smsTransport.fetch = (async (url: string, init: any) => {
    calls.push({ url: String(url), init });
    return { status: answer.status, ok: answer.status < 300, headers: new Headers(), text: JSON.stringify(answer.body), truncated: false };
  }) as unknown as typeof smsTransport.fetch;
  const logged: string[] = [];
  for (const level of ["log", "warn", "error", "info"] as const) {
    const write = console[level].bind(console);
    console[level] = (...values: unknown[]) => { logged.push(values.map((value) => (value instanceof Error ? value.stack : typeof value === "string" ? value : JSON.stringify(value))).join(" ")); write(...values); };
  }

  try {
    const admins: any[] = [];
    for (const tenantId of tenants) {
      const roleId = randomUUID(), userId = randomUUID();
      await q('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now())', [tenantId, "SMS connectors check"]);
      await q('insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,$3)', [randomUUID(), tenantId, { generalSettings: { defaultPhoneCountry: "IN" } }]);
      await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [roleId, tenantId, "Tenant Admin", { recordAccess: "ALL" }]);
      await q('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [userId, tenantId, `${userId}@smoke.invalid`, "Admin", "not-a-real-password", roleId]);
      admins.push({ id: userId, tenantId, roleId, isTenantAdmin: true });
    }
    const [admin, other] = admins;
    const authKey = key(), authToken = key(), accountSid = `AC${key()}`;
    const code = (to: string, over: Record<string, unknown> = {}) => sendSmsCode({ tenantId: admin.tenantId, to, code: "739251", purpose: "PORTAL_CODE", ...over });

    // The check in the database.
    for (const [channel, type, fine] of [["SMS", "MSG91", true], ["SMS", "PLIVO", true], ["SMS", "TWILIO", true], ["EMAIL", "MSG91", false], ["WHATSAPP", "TWILIO", false], ["SMS", "OTHER", false], ["EMAIL", "SMTP", true]] as const) {
      const saved = await q('insert into "CommunicationProviderConfig" (id,"tenantId",channel,"providerType",name,"isActive") values ($1,$2,$3,$4,$5,false)', [randomUUID(), other.tenantId, channel, type, randomUUID()]).then(() => true, () => false);
      equal(saved, fine, `${type} on ${channel}`);
    }

    // Saving.
    equal([await smsReady(admin.tenantId), await code("9800000001")], [false, { ok: false, reason: "NOT_CONFIGURED" }], "without a provider no code can go");
    const save = (over: Record<string, unknown>) => upsertCommunicationProviderForTenant(admin, { channel: "SMS", name: "Texts", providerType: "MSG91", ...over } as any);
    const says = async (over: Record<string, unknown>, words: RegExp) => { await assert.rejects(save(over), (error: any) => error instanceof MessagingSettingError && words.test(error.message)); checks++; };
    await says({ config: { senderId: "CAMPUS" } }, /Auth key/);
    await says({ config: {}, secretConfig: { authKey } }, /Sender ID/);
    await says({ channel: "EMAIL", config: { senderId: "CAMPUS" }, secretConfig: { authKey } }, /SMS only/);
    const msg91: any = await save({ config: { senderId: "CAMPUS", dltEntityId: "110000001", endpointUrl: "https://example.com" }, secretConfig: { authKey: ` ${authKey} `, other: "x" } });
    equal([msg91.providerType, msg91.config, msg91.secretConfig], ["MSG91", { senderId: "CAMPUS", dltEntityId: "110000001" }, { authKey: "********" }], "only its own settings are kept, and the key isn't shown");
    ok(msg91.webhookUrl.startsWith("https://crm.example.com/api/communications/webhooks/provider/"), "its report address is shown once");
    await save({ config: { senderId: "CAMPUS" } });
    equal(await smsReady(admin.tenantId), true, "saving without the key keeps it");
    ok(!JSON.stringify(await one('select config, "secretConfig" from "CommunicationProviderConfig" where id = $1', [msg91.id])).includes(authKey), "the key is sealed");
    equal(await smsReady(other.tenantId), false, "another workspace has none");

    // A message from the outbox, through the template's MSG91 copy.
    const lead = await createLeadForTenant(admin, { name: "Asha Rao", phone: "9800000001" });
    await assert.rejects(upsertCommunicationTemplateForTenant(admin, { channel: "SMS", name: "Bad", body: "Hi", metadata: { sms: { dltTemplateId: "1 2" } } }), MessagingSettingError); checks++;
    const template = await upsertCommunicationTemplateForTenant(admin, { channel: "SMS", name: "Welcome", body: "Hi {{leadName}}, thank you for asking about {{course}}.", metadata: { note: 1, sms: { dltTemplateId: " 1107161 ", msg91TemplateId: "flow123", msg91Variables: { leadName: "NAME" }, junk: true } } });
    equal(template.metadata, { note: 1, sms: { dltTemplateId: "1107161", msg91TemplateId: "flow123", msg91Variables: { leadName: "NAME" } } }, "a template keeps its ids");
    const queue = (over: Record<string, unknown>) => queueCommunicationForTenant(admin, { channel: "SMS", recipient: "+919800000001", entityType: "LEAD", entityId: lead.id, sourceType: "MANUAL", ...over } as any) as Promise<any>;
    const row = (id: string) => one('select status, error, attempts, "providerMessageId" from "CommunicationOutbox" where id = $1', [id]);
    answer = { status: 200, body: { type: "success", message: "request-0001" } };
    const first = await queue({ templateId: template.id, tokens: { leadName: "Asha", course: "BBA" } });
    await processCommunicationOutbox(100);
    equal([(await row(first.id)).status, (await row(first.id)).providerMessageId], ["SENT", "request-0001"], "it is sent");
    equal(JSON.parse(calls.at(-1)!.init.body), { template_id: "flow123", sender: "CAMPUS", short_url: "0", recipients: [{ NAME: "Asha", course: "BBA", mobiles: "919800000001" }] }, "through MSG91's template, with its names");
    // The same words from an automation, which leaves only the finished text; and words nobody registered.
    answer = { status: 200, body: { type: "success", message: "request-0002" } };
    await queue({ body: "Hi Ravi, thank you for asking about B.Com. (Hons)." });
    await processCommunicationOutbox(100);
    equal(JSON.parse(calls.at(-1)!.init.body).recipients, [{ NAME: "Ravi", course: "B.Com. (Hons)", mobiles: "919800000001" }], "found from the text alone");
    answer = { status: 200, body: { type: "error", message: "quoted text", code: "211" } };
    const refused = await queue({ body: "Something nobody registered" });
    await processCommunicationOutbox(100);
    equal([(await row(refused.id)).status, (await row(refused.id)).attempts, (await row(refused.id)).error], ["FAILED", 1, "SMS_REFUSED: the DLT template ID is missing (MSG91 211)"], "a refusal for good isn't tried again");
    answer = { status: 503, body: {} };
    const waits = await queue({ body: "Something for later" });
    await processCommunicationOutbox(100);
    equal([(await row(waits.id)).status, (await row(waits.id)).attempts], ["QUEUED", 1], "a passing problem is tried again");
    await q(`update "CommunicationOutbox" set status = 'CANCELLED' where id = $1`, [waits.id]).catch(() => q('delete from "CommunicationOutbox" where id = $1', [waits.id]));

    // MSG91's report: no signature, only the secret address.
    const token = (url: string) => url.split("/").at(-1)!;
    const report = (id: string, url: string, payload: Record<string, string>, headers: Record<string, string> = {}) =>
      recordProviderWebhookForConfig({ providerConfigId: id, token: token(url), payload, signed: { form: new URLSearchParams(payload), search: "", headers: new Headers(headers) } });
    equal(await report(msg91.id, `${msg91.webhookUrl}x`, { requestId: "request-0001", status: "1" }), { ok: false, reason: "INVALID_TOKEN" }, "a wrong address is refused");
    ok((await report(msg91.id, msg91.webhookUrl, { requestId: "request-0001", status: "1", telNum: "919800000001", price: "1" })).ok, "a report arrives");
    equal((await one(`select "eventType", "entityId", "providerPayload" from "CommunicationDeliveryEvent" where "tenantId" = $1 and "providerMessageId" = 'request-0001' and "eventType" = 'DELIVERED'`, [admin.tenantId])),
      { eventType: "DELIVERED", entityId: lead.id, providerPayload: { status: "1", eventType: "DELIVERED", providerMessageId: "request-0001" } }, "it belongs to the message's lead, without the number");
    equal(((await report(msg91.id, msg91.webhookUrl, { requestId: "request-0001", status: "1" })) as any).duplicate, true, "a second one changes nothing");

    // Codes.
    answer = { status: 200, body: { type: "success", message: "request-code" } };
    const outboxBefore = (await one('select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1', [admin.tenantId])).n;
    const usedBefore = (await one(`select coalesce(sum(count),0)::int as n from "TenantUsageCounter" where "tenantId" = $1 and metric = 'MONTHLY_MESSAGES'`, [admin.tenantId])).n;
    equal(await code("98000 00002"), { ok: true, providerMessageId: "request-code" }, "a code is sent");
    equal(new URLSearchParams(calls.at(-1)!.init.body).get("message"), SMS_CODE_DEFAULT_TEXT.replace("{{code}}", "739251"), "with the usual words");
    equal((await one('select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1', [admin.tenantId])).n, outboxBefore, "nothing in the outbox");
    equal((await one(`select coalesce(sum(count),0)::int as n from "TenantUsageCounter" where "tenantId" = $1 and metric = 'MONTHLY_MESSAGES'`, [admin.tenantId])).n, usedBefore + 1, "it counts for the month");
    const kept = await one(`select "eventType", "providerPayload", "outboxId", "entityId" from "CommunicationDeliveryEvent" where "tenantId" = $1 and "eventType" = 'CODE_SENT'`, [admin.tenantId]);
    equal(kept, { eventType: "CODE_SENT", providerPayload: { provider: "MSG91", to: "******0002", purpose: "PORTAL_CODE" }, outboxId: null, entityId: null }, "only that one went out is kept");
    const chosen = await upsertCommunicationTemplateForTenant(admin, { channel: "SMS", name: "Code", body: "{{code}} is your code for {{place}}.", tokenDefaults: { place: "the portal" }, metadata: { sms: { dltTemplateId: "2207", msg91TemplateId: "flowcode", msg91Variables: { code: "OTP" } } } });
    ok((await code("9800000002", { templateId: chosen.id })).ok, "a chosen template");
    equal(JSON.parse(calls.at(-1)!.init.body).recipients, [{ OTP: "739251", place: "the portal", mobiles: "919800000002" }], "goes through its MSG91 copy");
    const noCode = await upsertCommunicationTemplateForTenant(admin, { channel: "SMS", name: "No code", body: "Welcome to the portal" });
    const hole = await upsertCommunicationTemplateForTenant(admin, { channel: "SMS", name: "Hole", body: "{{leadName}}, {{code}} is your code" });
    const elsewhere = await upsertCommunicationTemplateForTenant(other, { channel: "SMS", name: "Code", body: "{{code}} is your code" });
    const before = calls.length;
    for (const [templateId, what] of [[noCode.id, "a template without {{code}}"], [hole.id, "a field without a value"], [elsewhere.id, "another workspace's template"], ["nothing", "no such template"]]) equal(await code("9800000002", { templateId }), { ok: false, reason: "NOT_CONFIGURED" }, what);
    equal(await code("12"), { ok: false, reason: "REFUSED" }, "half a number");
    equal(await code("9800000002", { code: "73 92" }), { ok: false, reason: "REFUSED" }, "not a code");
    await blockNumber(admin, "SMS", { number: "9800000003" });
    equal(await code("+91 98000-00003"), { ok: false, reason: "REFUSED" }, "a blocked number");
    await q('update "Lead" set "doNotSms" = true where id = $1', [lead.id]);
    ok((await code("9800000001")).ok, "Do not SMS doesn't hold back a code they asked for");
    await q('update "Lead" set "doNotSms" = false where id = $1', [lead.id]);
    await q('insert into "TenantUsageLimit" ("tenantId", "maxMonthlyMessages") values ($1, 0)', [admin.tenantId]);
    const counted = async () => (await one(`select coalesce(sum(count), 0)::int as count from "TenantUsageCounter" where "tenantId" = $1 and metric = 'MONTHLY_MESSAGES'`, [admin.tenantId])).count, used = await counted();
    ok((await code("9800000002")).ok, "nor does the month's limit");
    equal(await counted(), used + 1, "but it counts");
    equal((await queueCommunicationForTenant(admin, { channel: "SMS", recipient: "+919800000002", body: "News", sourceType: "MANUAL" })).status, "SUPPRESSED", "any other SMS is held back");
    await q('delete from "TenantUsageLimit" where "tenantId" = $1', [admin.tenantId]);
    await q(`update "CommunicationEmergencyStop" set active = true, reason = 'SMS connectors check', "startedBy" = 'check', "startedAt" = now(), version = version + 1 where id = 'singleton'`);
    try {
      equal(await code("9800000002"), { ok: false, reason: "TEMPORARY" }, "the emergency stop");
    } finally {
      await q(`update "CommunicationEmergencyStop" set active = false, "liftedBy" = 'check', "liftedAt" = now(), "liftReason" = 'SMS connectors check done', version = version + 1 where id = 'singleton'`);
    }
    equal(calls.length, before + 2, "only the two codes that may go reached the provider");
    answer = { status: 200, body: { type: "error", message: "739251", code: "202" } };
    equal(await code("9800000002"), { ok: false, reason: "REFUSED" }, "the provider refuses the number");
    answer = { status: 500, body: "739251" };
    equal(await code("9800000002"), { ok: false, reason: "TEMPORARY" }, "the provider is down");

    // Another company under the same name: the old key isn't kept for it.
    await says({ providerType: "TWILIO", config: { senderId: "+14150000000", accountSid } }, /Auth token/);
    const twilio: any = await save({ providerType: "TWILIO", config: { senderId: "+14150000000", accountSid }, secretConfig: { authToken } });
    equal([twilio.id, twilio.secretConfig], [msg91.id, { authToken: "********" }], "the same row, with the new key only");
    answer = { status: 201, body: { sid: "SM0001", status: "queued" } };
    const viaTwilio = await queue({ body: "Your class starts at 9" });
    await processCommunicationOutbox(100);
    equal((await row(viaTwilio.id)).providerMessageId, "SM0001", "sent by the new one");
    equal(new URLSearchParams(calls.at(-1)!.init.body).get("StatusCallback"), `${msg91.webhookUrl}?ref=${viaTwilio.id}`, "with our report address and our own id of the message");
    const failed = { MessageSid: "SM0001", MessageStatus: "undelivered", ErrorCode: "30005", To: "+919800000001" };
    equal(await report(twilio.id, msg91.webhookUrl, failed), { ok: false, reason: "INVALID_SIGNATURE" }, "an unsigned report is refused");
    equal(await report(twilio.id, msg91.webhookUrl, failed, { "x-twilio-signature": createHmac("sha1", key()).update("x").digest("base64") }), { ok: false, reason: "INVALID_SIGNATURE" }, "so is a wrong signature");
    const signed = (payload: Record<string, string>) => report(twilio.id, msg91.webhookUrl, payload, { "x-twilio-signature": twilioSignature(msg91.webhookUrl, new URLSearchParams(payload), authToken) });
    ok((await signed(failed)).ok, "a signed one is taken");
    equal((await one(`select "providerPayload"->>'reason' as reason from "CommunicationDeliveryEvent" where "tenantId" = $1 and "eventType" = 'UNDELIVERED'`, [admin.tenantId])).reason, "The number isn't in use", "with the reason in words");
    equal((await signed({ MessageSid: "SM0001", MessageStatus: "sent" })) as any, { ok: true, eventId: null, duplicate: false, connector: true }, "on its way: nothing to keep");
    ok((await signed({ MessageSid: "SM9", SmsStatus: "received", From: "+919800000005", Body: "Stop" })).ok, "a reply");
    equal(await code("9800000005"), { ok: false, reason: "REFUSED" }, "who replied STOP gets no more SMS");
    equal((await listCommunicationProvidersForTenant(admin)).length, 1, "one provider in the list");

    // Any web API can send a code too; one that can't be reached is a passing problem.
    await save({ providerType: "GENERIC_HTTP", config: { endpointUrl: "https://sms.invalid/send" }, secretConfig: {} });
    equal([await smsReady(admin.tenantId), await code("9800000002")], [true, { ok: false, reason: "TEMPORARY" }], "a web API that doesn't answer");
    equal((await listCommunicationProvidersForTenant(admin))[0].secretConfig, {}, "the last company's key is gone");
    await q('update "CommunicationProviderConfig" set "isActive" = false where "tenantId" = $1', [admin.tenantId]);
    equal([await smsReady(admin.tenantId), await code("9800000002")], [false, { ok: false, reason: "NOT_CONFIGURED" }], "switched off");

    // The code and the keys are nowhere: not in a table of this workspace, not in a log.
    const secrets = ["739251", authKey, authToken];
    const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((found: any) => found.table_name as string);
    for (const table of tables) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) continue;
      const rows = (await q(`select t::text as row from "${table}" t where "tenantId"::text = $1`, [admin.tenantId])).rows;
      for (const secret of secrets) assert.ok(!rows.some((found: any) => found.row.includes(secret)), `a secret is in ${table}`);
    }
    for (const secret of secrets) assert.ok(!logged.some((line) => line.includes(secret)), "a secret is in the log");
    checks += 2;
    console.log(`SMS connectors check passed (${checks} checks)`);
  } finally {
    for (const tenantId of tenants) {
      const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
      }
      await q('delete from "Tenant" where id = $1', [tenantId]);
    }
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
