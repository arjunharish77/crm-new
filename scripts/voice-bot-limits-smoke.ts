/**
 * Local-only real-database check for where voice bots may call and how long (audit finding SVC-05, owner 1 Jan 2027),
 * with a stand-in Plivo; no provider is called.
 *   - a number abroad is refused on every path: a new enquiry, a call by hand, an automation step, a campaign, a call
 *     already waiting (a retry), and "Call my phone"; the call list says why, nothing is dialled and nothing is tried again;
 *   - a country added to the bot is called, its premium-rate numbers never;
 *   - the workspace's bot minutes a day: running calls count with their longest length, two calls started together can't
 *     both take the last place, waiting calls go on the next day of the workspace's time zone, incoming calls are still
 *     answered and count, and admins are told once at 80% and once at the limit, again when the limit was changed;
 *   - what counts: a machine or a call cut short counts with its length, one nobody answered doesn't, and one whose
 *     hang-up never came counts at most the bot's longest call; saving the provider keys never undoes the limit.
 * Every failed check is listed. A temporary workspace, removed afterwards. Run: tsx scripts/voice-bot-limits-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import { createServer } from "http";
import { rm } from "fs/promises";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { encryptSecretAtRest } from "../src/lib/server/secret-encryption";
import { plivoV3SignedString } from "../src/lib/server/plivo";
import * as voiceBots from "../src/lib/server/voice-bots";
import * as leads from "../src/lib/repositories/leads-postgres";
import * as automations from "../src/lib/repositories/automations-postgres";
import * as campaigns from "../src/lib/server/call-campaigns";
import { saveVoiceProviderSettings } from "../src/lib/server/voice-providers";
import { dispatchVoiceBotCalls, listVoiceBotCalls, queueTestPhoneCall, queueVoiceBotCalls } from "../src/lib/server/voice-bot-calls";
import { resetVoiceBotHealthCache } from "../src/lib/server/voice-bot-service";
import { resolveLocalStoragePath } from "../src/lib/storage/file-storage";
import { POST as plivoRoute } from "../src/app/api/integrations/telephony/plivo/[tenantId]/[action]/route";
import { withTemporaryTenantRole } from "./lib/temporary-tenant-role";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const PUBLIC_URL = "https://crm.smoke.invalid";
const AUTH_TOKEN = "smoke-plivo-token";
const OUR_NUMBER = "+918000000000";
const ABROAD = "This number is in the United Kingdom, and this bot only calls India.";
const PREMIUM = "This is a premium-rate or special number. Bots never call those.";
const HOUR = 3600_000;

async function main() {
    for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    const pool = getPool();
    const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
    let checks = 0;
    const failed: string[] = [];
    const check = (value: unknown, label: string) => { checks++; if (!value) failed.push(label); };
    const equal = (actual: unknown, expected: unknown, label: string) => { checks++; if (!isDeepStrictEqual(actual, expected)) failed.push(`${label}\n      got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };
    const until = async (condition: () => Promise<boolean>, label: string) => {
        for (let tries = 0; tries < 60; tries++) {
            if (await condition()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        failed.push(`timed out waiting: ${label}`);
    };

    const keep = ["APP_URL", "VOICE_BOT_SERVICE_URL", "VOICE_BOT_SERVICE_SECRET", "VOICE_BOT_PUBLIC_URL"] as const;
    const saved = keep.map((key) => [key, process.env[key]] as const);
    process.env.APP_URL = PUBLIC_URL;
    process.env.VOICE_BOT_SERVICE_SECRET = "limits-smoke-".repeat(4);
    process.env.VOICE_BOT_PUBLIC_URL = "wss://crm.smoke.invalid/voice-bot";
    const health = createServer((_request, response) => response.writeHead(200).end("{}"));
    await new Promise<void>((resolve) => health.listen(0, "127.0.0.1", () => resolve()));
    process.env.VOICE_BOT_SERVICE_URL = `http://127.0.0.1:${(health.address() as any).port}`;
    resetVoiceBotHealthCache();

    const dialled: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === "https://api.plivo.com/v1/Account/MASMOKE/Call/") {
            dialled.push(JSON.parse(init.body).to);
            return new Response(JSON.stringify({ request_uuid: `req-${dialled.length}` }), { status: 201 });
        }
        if (url.startsWith("https://api.plivo.com/")) return new Response(null, { status: 204 });
        if (url.startsWith("https://texttospeech.googleapis.com/")) return new Response(JSON.stringify({ audioContent: Buffer.alloc(1600).toString("base64") }), { status: 200 });
        if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
        throw new Error(`No provider may be called here: ${new URL(url).host}`);
    }) as typeof fetch;

    const tenantId = randomUUID();
    const as = <T>(run: () => Promise<T>) => runInWorkspace(tenantId, run);
    const send = async (action: string, query: Record<string, string>, form: Record<string, string>) => {
        const url = new URL(`/api/integrations/telephony/plivo/${tenantId}/${action}`, PUBLIC_URL);
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        const body = new URLSearchParams(form), nonce = randomUUID();
        const signature = createHmac("sha256", AUTH_TOKEN).update(plivoV3SignedString(url.toString(), body, nonce)).digest("base64");
        const response = await plivoRoute(new Request(url.toString().replace(PUBLIC_URL, "http://127.0.0.1:3000"), {
            method: "POST", body: body.toString(),
            headers: { "content-type": "application/x-www-form-urlencoded", "x-plivo-signature-v3": signature, "x-plivo-signature-v3-nonce": nonce },
        }), { params: Promise.resolve({ tenantId, action }) });
        return response.text();
    };
    const code = (run: () => Promise<unknown>) => as(run).then(() => "no refusal", (error: any) => error?.message as string);

    try {
        await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Voice bot limits smoke', now())`, [tenantId]);
        await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata" } }]);
        const adminRole = randomUUID(), ownerId = randomUUID();
        await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [adminRole, tenantId, { recordAccess: "ALL", modules: { admin: "full" } }]);
        await q(`insert into "User" (id, "tenantId", email, name, password, phone, "roleId", "updatedAt") values ($1, $2, $3, 'Priya Owner', 'x', '+919000000001', $4, now())`,
            [ownerId, tenantId, `owner.${ownerId.slice(0, 8)}@smoke.invalid`, adminRole]);
        const owner = { id: ownerId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any;
        for (const name of ["lead", "opportunity", "activity"]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [randomUUID(), tenantId, name]);
        await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive", "updatedAt") values ($1, $2, 'TELEPHONY', $3, true, now())`, [randomUUID(), tenantId, {
            provider: "plivo", plivoAuthId: "MASMOKE", plivoAuthTokenEncrypted: encryptSecretAtRest(AUTH_TOKEN, { purpose: "telephony.plivo_auth_token", tenantId }), outboundCallerId: OUR_NUMBER, inboundNumber: OUR_NUMBER,
            callingQuietHours: { enabled: false },
        }]);
        await as(() => saveVoiceProviderSettings(tenantId, ownerId, { groqKey: "gsk-limits-smoke", googleKey: "AIza-limits-smoke" }));
        const lead = async (name: string, phone: string, source?: string) => {
            const created: any = await as(() => leads.createLeadForTenant(owner, { name, phone, source }));
            await q(`update "Lead" set "ownerId" = $2 where id = $1`, [created.id, ownerId]);
            return created;
        };
        const bot = await as(() => voiceBots.createVoiceBot(owner, { name: "Limits smoke bot" }));
        const configure = (config: Record<string, unknown>) => as(() => voiceBots.updateVoiceBot(owner, bot.id, { config }));
        await configure({
            openingLine: "Namaste!", goal: "Help the caller.",
            voices: { hi: { provider: "google", voice: "hi-IN-Chirp3-HD-Aoede" }, en: { provider: "google", voice: "en-IN-Chirp3-HD-Aoede" } },
            calling: { days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", skipHolidays: false }, retries: { attempts: 3, gapsMinutes: [120, 1440] },
            keepAudio: false, enquiryCalls: { enabled: true, sources: ["Website"] }, dailyLimit: 1000, maxCallMinutes: 8,
        });
        await q(`update "VoiceBot" set status = 'LIVE' where id = $1`, [bot.id]);
        const callOf = async (leadId: string) => (await q(`select * from "VoiceBotCall" where "leadId" = $1 order by "createdAt" desc limit 1`, [leadId]))[0];
        const callRow = async (id: string) => (await q(`select * from "VoiceBotCall" where id = $1`, [id]))[0];
        const dispatch = () => dispatchVoiceBotCalls({ tenantId });
        const clear = () => q(`update "VoiceBotCall" set status = 'CANCELLED' where "tenantId" = $1 and status in ('QUEUED', 'DIALING', 'IN_PROGRESS')`, [tenantId]);
        const queue = async (leadId: string) => (await as(() => queueVoiceBotCalls(owner, bot.id, { targets: [{ leadId }] }))).callIds[0];

        // ---- Where a bot may call: every path, by default its own country only ------------------------------------
        const enquiry = await lead("Form Filler", "+447400123456", "Website");
        await until(async () => !!(await callOf(enquiry.id)), "the enquiry's call");
        await dispatch();
        const call = await callOf(enquiry.id);
        equal([call.trigger, call.status, call.blockedReason, call.dialedAt], ["ENQUIRY", "BLOCKED", "OTHER_COUNTRY", null], "a new enquiry with a number abroad isn't called");
        const shown = (await as(() => listVoiceBotCalls(owner, bot.id))).find((row: any) => row.id === call.id);
        equal(shown?.blockedReason, ABROAD, "the bot's call list says why");
        const premium = await lead("Premium", "+449098790123", "Website");
        await until(async () => !!(await callOf(premium.id)), "the premium enquiry's call");
        await dispatch();
        equal((await callOf(premium.id)).blockedReason, "SPECIAL_NUMBER", "nor one with a premium-rate number");

        const byHand = await as(() => queueVoiceBotCalls(owner, bot.id, { targets: [{ leadId: enquiry.id }] }));
        equal([byHand.queued, byHand.blocked[0]?.reason], [0, ABROAD], "a person who starts the call is told at once");
        await clear();

        const workflow = {
            nodes: [
                { id: "t", type: "custom", data: { type: "trigger", label: "Start" } },
                { id: "call", type: "custom", data: { type: "call_with_voice_bot", label: "Call", botId: bot.id, waitForOutcome: true, maxWaitDays: 2 } },
                { id: "after", type: "custom", data: { type: "star_lead", label: "Star" } },
            ],
            edges: [{ id: "e1", source: "t", target: "call" }, { id: "e2", source: "call", target: "after" }],
        };
        const automation = await as(() => automations.createAutomationForTenant(owner, { name: "Limits smoke", trigger: { type: "MANUAL" }, workflow, isActive: false }));
        const autoLead = await lead("Auto Abroad", "+447400123457");
        await as(() => automations.executeAutomationWorkflow(owner, automation, "LEAD", autoLead.id, autoLead, "LIVE"));
        await dispatch();
        const step = (await q(`select q."runAt", q.record -> 'voiceBotCall' as call from "VoiceBotCall" c join "AutomationQueue" q on q.id = c."automationQueueId" where c."leadId" = $1`, [autoLead.id]))[0];
        equal([step?.call?.outcome, step?.call?.blockedReason, new Date(step?.runAt).getTime() <= Date.now() + 1000], ["BLOCKED", "OTHER_COUNTRY", true], "an automation step carries on at once, as not called");
        await q(`update "AutomationQueue" set status = 'CANCELLED' where "tenantId" = $1`, [tenantId]);
        await clear();

        const campaign = await as(() => campaigns.createCallCampaignForTenant(owner, { name: "Limits campaign", dialledBy: "BOT", voiceBotId: bot.id }));
        const memberLead = await lead("Campaign Abroad", "+447400123458"), memberId = randomUUID();
        await q(`insert into "CallCampaignMember" (id, "tenantId", "campaignId", "leadId", status) values ($1, $2, $3, $4, 'PENDING')`, [memberId, tenantId, campaign.id, memberLead.id]);
        await as(() => campaigns.updateCallCampaignForTenant(owner, campaign.id, { status: "ACTIVE" }));
        await dispatch();
        equal([(await callOf(memberLead.id)).blockedReason, (await q(`select status from "CallCampaignMember" where id = $1`, [memberId]))[0].status], ["OTHER_COUNTRY", "EXHAUSTED"], "a campaign member abroad is done, not called");
        await q(`update "CallCampaign" set status = 'PAUSED' where id = $1`, [campaign.id]);
        await clear();

        // The rule is asked again right before dialling: for retries, and for calls queued before a setting changed.
        const waiting = async (phone: string, trigger: string, attempt = 1) => {
            const id = randomUUID();
            await q(`insert into "VoiceBotCall" (id, "tenantId", "botId", "firstAttemptId", attempt, trigger, priority, status, phone, "startedBy") values ($1, $2, $3, $1, $4, $5, 2, 'QUEUED', $6, $7)`, [id, tenantId, bot.id, attempt, trigger, phone, ownerId]);
            return id;
        };
        const retry = await waiting("+37120000000", "ENQUIRY", 2), ownPhone = await waiting("+12125551234", "TEST_PHONE");
        await dispatch();
        equal([(await callRow(retry)).status, (await callRow(retry)).blockedReason], ["BLOCKED", "OTHER_COUNTRY"], "a retry that was already waiting is refused before dialling");
        equal([(await callRow(ownPhone)).status, (await callRow(ownPhone)).blockedReason], ["BLOCKED", "OTHER_COUNTRY"], "so is a waiting test call");
        equal((await q(`select count(*)::int as n from "VoiceBotCall" where "tenantId" = $1 and status = 'QUEUED'`, [tenantId]))[0].n, 0, "a refused call isn't tried again");
        await clear();
        equal(await code(() => queueTestPhoneCall(owner, bot.id, "+44 7400 123456")), "VOICE_BOT_CALL_NUMBER_REFUSED", "Call my phone refuses a number abroad");
        equal(await code(() => queueTestPhoneCall(owner, bot.id, "+1 900 234 5678")), "VOICE_BOT_CALL_NUMBER_REFUSED", "and a premium-rate one");
        await clear();
        equal(dialled, [], "nothing was dialled, so nothing was paid");

        // ---- A country the admin added -------------------------------------------------------------------------------
        dialled.length = 0;
        await configure({ callCountries: ["GB"] });
        const added = await queue(enquiry.id);
        await dispatch();
        equal([(await callRow(added))?.status, dialled], ["DIALING", ["+447400123456"]], "a number of an added country is called");
        await clear();
        equal((await as(() => queueVoiceBotCalls(owner, bot.id, { targets: [{ leadId: premium.id }] }))).blocked[0]?.reason, PREMIUM, "its premium-rate numbers still aren't");
        const abroadTest = await code(() => queueTestPhoneCall(owner, bot.id, "+447400123456"));
        equal(abroadTest, "no refusal", "Call my phone follows the added country");
        await clear();
        await configure({ callCountries: [] });

        // ---- Minutes a day ----------------------------------------------------------------------------------------------
        await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]);
        const limit = (minutes: number) => q(`update "VoiceProviderSettings" set config = config || jsonb_build_object('botMinutesPerDay', $2::int) where "tenantId" = $1`, [tenantId, minutes]);
        const alerts = async () => (await q(`select title from "Notification" where "tenantId" = $1 and data ->> 'type' = 'VOICE_BOT_MINUTES' order by "createdAt"`, [tenantId])).map((row) => row.title);
        const near = (value: unknown, minutes: number) => { const wait = new Date(value as string).getTime() - Date.now(); return wait > 0 && wait <= minutes * 60_000; };
        const local = (value: unknown) => new Date(new Date(value as string).getTime() + 5.5 * HOUR).toISOString().slice(0, 16);
        const tomorrow = new Date(Date.now() + 5.5 * HOUR + 24 * HOUR).toISOString().slice(0, 10);
        const people = [] as any[];
        for (const index of [1, 2, 3, 4]) people.push(await lead(`Lead ${index}`, `987650000${index}`));
        const talk = async (id: string, seconds: number) => {
            const uuid = randomUUID();
            await send("answer", { callId: id, flow: "bot" }, { CallUUID: uuid, Direction: "outbound", From: OUR_NUMBER.slice(1), To: "919876500001" });
            await send("event", { callId: id, source: "hangup" }, { CallUUID: uuid, CallStatus: "completed", Duration: String(seconds) });
        };
        await limit(10);
        const first = await queue(people[0].id);
        await dispatch();
        equal((await callRow(first)).status, "DIALING", "under the limit, a call is placed");
        await talk(first, 490);
        equal(await alerts(), ["Voice bots have used 80% of today's minutes"], "at 80% the admin is told");
        const second = await queue(people[1].id);
        await dispatch();
        const third = await queue(people[2].id);
        await dispatch();
        equal([(await callRow(second)).status, (await callRow(third)).status], ["DIALING", "QUEUED"], "a running call counts with its longest length, so the next one waits");
        check(near((await callRow(third)).notBefore, 5), "for a few minutes only: the running call may end early");
        await talk(second, 130);
        equal(await alerts(), ["Voice bots have used 80% of today's minutes", "Voice bots have used today's 10 minutes"], "at the limit the admin is told");
        await q(`update "VoiceBotCall" set "notBefore" = now() where id = $1`, [third]);
        await dispatch();
        let held = await callRow(third);
        equal([held.status, held.blockedReason, local(held.notBefore)], ["QUEUED", "MINUTES_USED", `${tomorrow}T00:00`], "with the minutes used up, a waiting call goes on the next day, in the workspace's time zone");
        equal((await as(() => listVoiceBotCalls(owner, bot.id))).find((row: any) => row.id === third)?.blockedReason, "Today's bot minutes are used up.", "and the call list says so");
        equal(await code(() => queueTestPhoneCall(owner, bot.id, "")), "VOICE_BOT_CALL_MINUTES_USED", "Call my phone follows the limit");
        const tester = await waiting("+919000000001", "TEST_PHONE");
        await dispatch();
        equal([(await callRow(tester)).status, (await callRow(tester)).blockedReason], ["BLOCKED", "MINUTES_USED"], "a test call that was waiting isn't kept for tomorrow");
        await q(`insert into "VoiceBotNumber" (id, "tenantId", number, mode, "botId") values ($1, $2, $3, 'BOT', $4)`, [randomUUID(), tenantId, OUR_NUMBER, bot.id]);
        const incoming = randomUUID();
        check((await send("answer", {}, { CallUUID: incoming, Direction: "inbound", From: "447400123456", To: OUR_NUMBER.slice(1) })).includes("<Stream"), "an incoming call is still answered, from abroad too");
        await send("event", { source: "hangup" }, { CallUUID: incoming, CallStatus: "completed", Duration: "300", Direction: "inbound" });
        equal((await alerts()).length, 2, "each alert is sent once a day");

        // The next day.
        await q(`update "VoiceBotCall" set "dialedAt" = "dialedAt" - interval '1 day' where "tenantId" = $1`, [tenantId]);
        await q(`update "VoiceBotCall" set "notBefore" = now() where id = $1`, [third]);
        await dispatch();
        held = await callRow(third);
        equal([held.status, held.blockedReason], ["DIALING", null], "the next day it is called");
        await clear();

        // Incoming minutes count too.
        await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]);
        const finished = (seconds: number, at = new Date(), trigger = "INBOUND") => q(`insert into "VoiceBotCall" (id, "tenantId", "botId", trigger, status, phone, "dialedAt", "answeredAt", "endedAt", "durationSeconds", "processedAt") values ($1, $2, $3, $6, 'COMPLETED', '+919811111111', $4, $4, $4, $5, now())`, [randomUUID(), tenantId, bot.id, at.toISOString(), seconds, trigger]);
        await finished(601);
        const afterIncoming = await queue(people[0].id);
        await dispatch();
        equal((await callRow(afterIncoming)).status, "QUEUED", "minutes of incoming calls count");
        await clear();

        // The day is the workspace's: a call at 23:59 in India is yesterday's, whatever the day is elsewhere.
        await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]);
        const midnight = new Date(`${new Date(Date.now() + 5.5 * HOUR).toISOString().slice(0, 10)}T00:00:00+05:30`).getTime();
        await finished(3000, new Date(midnight - 60_000));
        const newDay = await queue(people[1].id);
        await dispatch();
        equal((await callRow(newDay)).status, "DIALING", "a call before midnight in the workspace counts for the day before");
        await clear();

        // Two calls started together for the last place.
        for (let round = 1; round <= 5; round++) {
            await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]);
            await finished(9 * 60);
            const pair = [await queue(people[0].id), await queue(people[1].id)];
            await Promise.all([1, 2, 3].map(() => dispatchVoiceBotCalls({ tenantId, place: async () => undefined })));
            equal((await Promise.all(pair.map(callRow))).map((row) => row.status).sort(), ["DIALING", "QUEUED"], `two calls started together: one gets the last place (round ${round})`);
            await clear();
        }

        // The setting, and letting waiting calls go when the limit is raised.
        const settings = await import("../src/lib/server/voice-bot-minutes");
        check(settings, "the setting has its functions");
        if (settings) {
            await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]);
            await finished(11 * 60);
            const stuck = await queue(people[0].id);
            await dispatch();
            equal((await as(() => settings.botMinutesToday(tenantId))), { perDay: 10, usedToday: 11, runningToday: 0 }, "today's minutes are told");
            for (const wrong of [9, 10_001, "many", null, 12.5]) equal(await code(() => settings.saveBotMinutesPerDay(owner, wrong)), "VOICE_BOT_MINUTES_INVALID", `${wrong} minutes a day isn't accepted`);
            await as(() => settings.saveBotMinutesPerDay(owner, 20));
            equal((await as(() => settings.botMinutesToday(tenantId))).perDay, 20, "a new limit is kept");
            check((await q(`select config ->> 'groqKey' as key from "VoiceProviderSettings" where "tenantId" = $1`, [tenantId]))[0].key, "and the provider keys beside it stay");
            await dispatch();
            equal((await callRow(stuck)).status, "DIALING", "calls held by the old limit go on at once");
            await clear();

            // A new limit is a new thing to be told about, the same one isn't.
            await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]);
            await q(`delete from "Notification" where "tenantId" = $1`, [tenantId]);
            await q(`delete from "VoiceProviderAlert" where "tenantId" = $1`, [tenantId]);
            const told = async () => { await settings.alertBotMinutes(tenantId); return (await alerts()).map((title) => /80%/.test(title) ? "80%" : title.replace(/\D/g, "")); };
            await as(() => settings.saveBotMinutesPerDay(owner, 10));
            await finished(11 * 60);
            equal(await told(), ["10"], "the limit of 10 is reached: told");
            await as(() => settings.saveBotMinutesPerDay(owner, 50));
            await finished(30 * 60);
            equal(await told(), ["10", "80%"], "raised to 50, and 80% of that is used: told again");
            await finished(10 * 60);
            equal(await told(), ["10", "80%", "50"], "and at the new limit");
            await as(() => settings.saveBotMinutesPerDay(owner, 50));
            await as(() => settings.saveBotMinutesPerDay(owner, 10));
            equal(await told(), ["10", "80%", "50"], "a limit they were told about today isn't told twice");

            // What a call counts.
            const usedToday = async () => (await as(() => settings.botMinutesToday(tenantId))).usedToday;
            const fresh = async () => { await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]); await as(() => settings.saveBotMinutesPerDay(owner, 600)); const id = await queue(people[0].id); await dispatch(); return id; };
            const hangup = async (id: string, status: string, seconds: string) => {
                await send("event", { callId: id, source: "hangup" }, { CallUUID: `uuid-${id}`, CallStatus: status, Duration: seconds });
                await until(async () => !!(await callRow(id))?.outcome, "the work after the call");
            };
            const machine = await fresh();
            await send("answer", { callId: machine, flow: "bot" }, { CallUUID: `uuid-${machine}` });
            await send("machine", { callId: machine }, { CallUUID: `uuid-${machine}`, Machine: "true" });
            await hangup(machine, "completed", "30");
            equal([(await callRow(machine)).status, (await callRow(machine)).answeredAt, await usedToday()], ["MACHINE", null, 0.5], "an answering machine counts with its length, and is still not an answer");
            check(!/Duration/.test((await q(`select notes from "Activity" where id = $1`, [(await callRow(machine)).activityId]))[0]?.notes ?? ""), "its activity says nothing of a talk");
            const short = await fresh();
            await hangup(short, "completed", "12");
            equal([(await callRow(short)).status, await usedToday()], ["NO_ANSWER", 0.2], "so does a call that was picked up and cut before the bot spoke");
            const unanswered = await fresh();
            await hangup(unanswered, "no-answer", "30");
            equal([(await callRow(unanswered)).status, (await callRow(unanswered)).durationSeconds, await usedToday()], ["NO_ANSWER", null, 0], "a call nobody answered counts nothing, whatever the hang-up says");
            const lost = await fresh();
            await q(`update "VoiceBotCall" set status = 'IN_PROGRESS', "answeredAt" = now() - interval '46 minutes' where id = $1`, [lost]);
            equal((await as(() => settings.botMinutesToday(tenantId))).runningToday, 8, "a call that never ends holds no more than the bot's longest call");
            await dispatch();
            equal([(await callRow(lost)).status, await usedToday()], ["COMPLETED", 8], "closed without a hang-up, it counts as the longest call");

            // Keys and the limit saved at the same moment: both stay.
            // The keys are read, then the limit is changed, then the keys are written.
            const other = await pool.connect();
            try {
                await other.query("begin");
                await other.query(`update "VoiceProviderSettings" set config = config || '{"botMinutesPerDay": 777}' where "tenantId" = $1`, [tenantId]);
                const keys = as(() => saveVoiceProviderSettings(tenantId, ownerId, { azureRegion: "centralindia" }));
                await new Promise((resolve) => setTimeout(resolve, 300));
                await other.query("commit");
                await keys;
            } finally {
                other.release();
            }
            equal((await as(() => settings.botMinutesToday(tenantId))).perDay, 777, "saving the provider keys at the same moment doesn't undo a new limit");
            await as(() => saveVoiceProviderSettings(tenantId, ownerId, { remove: ["groq"] }));
            const stored = (await q(`select config from "VoiceProviderSettings" where "tenantId" = $1`, [tenantId]))[0].config;
            equal([!!stored.groqKey, !!stored.googleKey, stored.azureRegion], [false, true, "centralindia"], "removing one key keeps the others");

            await q(`update "VoiceProviderSettings" set config = config - 'botMinutesPerDay' where "tenantId" = $1`, [tenantId]);
            equal((await as(() => settings.botMinutesToday(tenantId))).perDay, 600, "600 minutes when nothing was set");
        }
    } finally {
        globalThis.fetch = realFetch;
        health.close();
        for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
        await rm(resolveLocalStoragePath(`voice-bot-cache/${tenantId}`), { recursive: true, force: true });
        const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
        for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
        await q(`delete from "Tenant" where id = $1`, [tenantId]);
    }
    for (const label of failed) console.error(`  FAILED: ${label}`);
    console.log(`Voice bot limits smoke: ${checks - failed.length} of ${checks} checks passed`);
    if (failed.length) process.exitCode = 1;
}

withTemporaryTenantRole(main)
    .catch((error) => { console.error(error); process.exitCode = 1; })
    .finally(() => process.exit(process.exitCode ?? 0));
