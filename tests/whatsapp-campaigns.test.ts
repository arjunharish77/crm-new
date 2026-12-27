import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  audienceCheck, CAMPAIGN_PACE, campaignHoldMessage, canTestCampaign, FAILURES_BEFORE_HOLD, campaignMessageKey, campaignPace, campaignResults, feedRoom, frequencyCaps, holdFromQueue, LEFT_OUT, leftOutReason, legacyStats, messageCampaign,
  messageCampaignTest, overFrequencyLimit, recipientStatus, sendablePhone, sendDelaySeconds, sendingTime, SLOWED_MESSAGES_BEFORE_HOLD, TEST_REFUSALS, TEST_SEND_NOTE, TEST_SENDS_A_DAY, testSendNote, whatsAppCampaignRoute, WhatsAppCampaignError, type LeadFacts, type ResultGroup,
} from "@/lib/whatsapp/campaigns";
import { metaErrorCode, sendErrorMessage } from "@/lib/whatsapp/rules";

// Bulk WhatsApp campaigns through the workspace's own account (owner decision W11): the audience check, the
// pace and the results. The database side is checked by scripts/whatsapp-campaign-smoke.ts.

const fine: LeadFacts = { phone: "+919800000001", doNotWhatsapp: false, optedOut: false, numberTaken: false, overLimit: false, emptyBlanks: 0 };

describe("the route of a campaign", () => {
  it("is our number and a template, on a WhatsApp campaign only", () => {
    const fallbackConfig = { whatsapp: { numberId: "n1", templateId: "t1" } };
    expect(whatsAppCampaignRoute({ channel: "WHATSAPP", fallbackConfig })).toEqual({ numberId: "n1", templateId: "t1" });
    expect(whatsAppCampaignRoute({ channel: "SMS", fallbackConfig })).toBeNull();
    // An older campaign has none and keeps going through its provider.
    for (const config of [undefined, null, {}, { whatsapp: null }, { whatsapp: { numberId: "n1" } }, { whatsapp: { numberId: "", templateId: "t1" } }, "x"]) expect(whatsAppCampaignRoute({ channel: "WHATSAPP", fallbackConfig: config })).toBeNull();
  });
  it("marks each message with its campaign, and one message for each lead", () => {
    expect(messageCampaign({ name: "welcome", campaign: { id: "c1", name: " Diwali offer " } })).toEqual({ id: "c1", name: "Diwali offer" });
    expect(messageCampaign({ name: "welcome", campaign: { id: "c1" } })).toEqual({ id: "c1", name: "Campaign" });
    for (const snapshot of [null, {}, { campaign: "c1" }, { campaign: { name: "No id" } }]) expect(messageCampaign(snapshot)).toBeNull();
    expect(campaignMessageKey("c1", "lead 1")).toBe("campaign:c1:lead_1");
    expect(campaignMessageKey("c".repeat(150), "l".repeat(150))).toMatch(/^[A-Za-z0-9._:-]{8,200}$/);
  });
});

describe("who is left out", () => {
  it("nobody, when everything is in order", () => expect(leftOutReason(fine)).toBeNull());
  it("gives each kind of lead its own reason", () => {
    expect(leftOutReason({ ...fine, phone: null })).toBe("NO_PHONE");
    expect(leftOutReason({ ...fine, doNotWhatsapp: true })).toBe("DO_NOT_WHATSAPP");
    expect(leftOutReason({ ...fine, optedOut: true })).toBe("OPTED_OUT");
    expect(leftOutReason({ ...fine, numberTaken: true })).toBe("SAME_NUMBER");
    expect(leftOutReason({ ...fine, overLimit: true })).toBe("FREQUENCY_LIMIT");
    expect(leftOutReason({ ...fine, emptyBlanks: 2 })).toBe("EMPTY_BLANK");
  });
  it("counts a lead once, under the first reason that applies", () => {
    expect(leftOutReason({ phone: null, doNotWhatsapp: true, optedOut: true, numberTaken: true, overLimit: true, emptyBlanks: 1 })).toBe("NO_PHONE");
    expect(leftOutReason({ ...fine, doNotWhatsapp: true, optedOut: true, emptyBlanks: 1 })).toBe("DO_NOT_WHATSAPP");
    expect(leftOutReason({ ...fine, overLimit: true, emptyBlanks: 1 })).toBe("FREQUENCY_LIMIT");
  });
  it("sends only to a number in international form that isn't waiting for review", () => {
    expect(sendablePhone({ phone: "+919800000001" })).toBe("+919800000001");
    for (const lead of [{ phone: "9800000001" }, { phone: "+91 98000 00001" }, { phone: null }, {}, { phone: "+919800000001", phoneReviewReason: "INVALID" }, { phone: "+12" }]) expect(sendablePhone(lead)).toBeNull();
  });
  it("adds up to the audience, in plain words, without the reasons nobody has", () => {
    const check = audienceCheck(10, 10, { NO_PHONE: 2, EMPTY_BLANK: 1, OPTED_OUT: 0 });
    expect(check).toEqual({ total: 10, checked: 10, willGet: 7, leftOut: [{ reason: "NO_PHONE", label: LEFT_OUT.NO_PHONE, count: 2 }, { reason: "EMPTY_BLANK", label: LEFT_OUT.EMPTY_BLANK, count: 1 }] });
    expect(audienceCheck(50_000, 12_000, { DO_NOT_WHATSAPP: 500 }).willGet).toBe(11_500);
    expect(Object.values(LEFT_OUT).every((words) => /^[A-Z][A-Za-z' ,]+$/.test(words))).toBe(true);
  });
});

describe("the workspace's frequency limits", () => {
  const settings = { dailyCapPerContact: 2, weeklyCapPerContact: null, monthlyCapPerContact: "10", channelCaps: { WHATSAPP: 1, EMAIL: 5 } };
  it("reads the limits that are set", () => {
    expect(frequencyCaps(settings)).toEqual({ daily: 2, weekly: null, monthly: 10, channelDaily: 1 });
    for (const none of [null, undefined, {}, { dailyCapPerContact: 0, channelCaps: { WHATSAPP: 0 } }]) expect(frequencyCaps(none)).toBeNull();
  });
  it("leaves out a lead who already has as many as a limit allows", () => {
    const caps = frequencyCaps({ dailyCapPerContact: 2, weeklyCapPerContact: 5, monthlyCapPerContact: 10 });
    expect(overFrequencyLimit(caps, { day: 1, week: 1, month: 1, channelDay: 1 })).toBe(false);
    expect(overFrequencyLimit(caps, { day: 2, week: 2, month: 2, channelDay: 0 })).toBe(true);
    expect(overFrequencyLimit(caps, { day: 0, week: 5, month: 5, channelDay: 0 })).toBe(true);
    expect(overFrequencyLimit(caps, { day: 0, week: 0, month: 10, channelDay: 0 })).toBe(true);
    expect(overFrequencyLimit(frequencyCaps(settings), { day: 1, week: 1, month: 1, channelDay: 1 })).toBe(true);
    expect(overFrequencyLimit(caps, undefined)).toBe(false);
    expect(overFrequencyLimit(null, { day: 99, week: 99, month: 99, channelDay: 99 })).toBe(false);
  });
});

describe("the pace", () => {
  it("is the campaign's messages a minute, within what the queue can carry", () => {
    expect(campaignPace(60)).toBe(60);
    expect(campaignPace("240")).toBe(240);
    expect(campaignPace(5_000)).toBe(CAMPAIGN_PACE.max);
    for (const unset of [undefined, null, 0, -5, "fast", Number.NaN]) expect(campaignPace(unset)).toBe(CAMPAIGN_PACE.standard);
  });
  it("never lets more than a minute's worth wait in the queue", () => {
    expect(feedRoom(120, 0)).toBe(120);
    expect(feedRoom(120, 50)).toBe(70);
    // The worker is behind, or Meta asked to slow down: nothing more is queued until the queue drains.
    expect(feedRoom(120, 120)).toBe(0);
    expect(feedRoom(120, 500)).toBe(0);
  });
  it("spreads a round's messages over the minute, in order", () => {
    expect([0, 1, 2, 59, 60, 119].map((index) => sendDelaySeconds(index, 120))).toEqual([0, 0, 1, 29, 30, 59]);
    expect([0, 1, 5].map((index) => sendDelaySeconds(index, 6))).toEqual([0, 10, 50]);
    const delays = Array.from({ length: 600 }, (_, index) => sendDelaySeconds(index, 600));
    expect(delays.every((delay, index) => delay >= 0 && delay <= 59 && (index === 0 || delay >= delays[index - 1]))).toBe(true);
  });
  it("says how long a large audience takes", () => {
    expect(sendingTime(500, 120)).toBeNull();
    expect(sendingTime(6_000, 120)).toBe("about 50 minutes");
    expect(sendingTime(50_000, 120)).toBe("about 7 hours");
    expect(sendingTime(50_000, 600)).toBe("about 85 minutes");
  });
});

describe("Meta's sending limit", () => {
  it("has its own reason, apart from \"slow down\"", () => {
    expect([metaErrorCode(131048), metaErrorCode(131064)]).toEqual(["SENDING_LIMIT", "SENDING_LIMIT"]);
    expect([metaErrorCode(130429), metaErrorCode(80007), metaErrorCode(131056)]).toEqual(["RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"]);
    expect(sendErrorMessage("SENDING_LIMIT")).toMatch(/limit/);
    expect(sendErrorMessage("CAMPAIGN_STOPPED")).toMatch(/stopped/);
  });
  it("stops the campaign at the first refused message, and after many \"slow down\" answers", () => {
    expect(holdFromQueue({ limited: 0, slowed: 0 })).toBeNull();
    expect(holdFromQueue({ limited: 1, slowed: 0 })).toBe("SENDING_LIMIT");
    expect(holdFromQueue({ limited: 0, slowed: SLOWED_MESSAGES_BEFORE_HOLD - 1 })).toBeNull();
    expect(holdFromQueue({ limited: 0, slowed: SLOWED_MESSAGES_BEFORE_HOLD })).toBe("RATE_LIMITED");
    expect(holdFromQueue({ limited: 3, slowed: 50 })).toBe("SENDING_LIMIT");
    expect(campaignHoldMessage("SENDING_LIMIT")).toMatch(/Resume/);
    expect(campaignHoldMessage("SOMETHING_ELSE")).toBeNull();
  });
  it("stops once when most of the last messages failed, whatever the reason Meta gave", () => {
    const quiet = { limited: 0, slowed: 0 };
    expect(holdFromQueue({ ...quiet, recentFailed: FAILURES_BEFORE_HOLD, recentSent: 0 })).toBe("MANY_FAILURES");
    expect(holdFromQueue({ ...quiet, recentFailed: 60, recentSent: 60 })).toBe("MANY_FAILURES");
    // A few numbers that aren't on WhatsApp are every list's lot.
    expect(holdFromQueue({ ...quiet, recentFailed: FAILURES_BEFORE_HOLD - 1, recentSent: 0 })).toBeNull();
    expect(holdFromQueue({ ...quiet, recentFailed: 30, recentSent: 200 })).toBeNull();
    // Someone looked and pressed Resume: it carries on.
    expect(holdFromQueue({ ...quiet, recentFailed: 500, recentSent: 0, failuresSeen: true })).toBeNull();
    expect(holdFromQueue({ limited: 1, slowed: 0, recentFailed: 500, recentSent: 0, failuresSeen: true })).toBe("SENDING_LIMIT");
    expect(campaignHoldMessage("MANY_FAILURES")).toMatch(/Resume/);
  });

  it("stops every time when the refusals are about the account, not the leads", () => {
    const quiet = { limited: 0, slowed: 0 };
    expect(holdFromQueue({ ...quiet, recentAccount: 5 })).toBe("ACCOUNT_FAILURES");
    expect(holdFromQueue({ ...quiet, recentAccount: 4 })).toBeNull();
    // Also after someone resumed past failures about the leads: an outage would fail everyone who is left.
    expect(holdFromQueue({ ...quiet, recentAccount: 5, recentFailed: 500, recentSent: 0, failuresSeen: true })).toBe("ACCOUNT_FAILURES");
    expect(campaignHoldMessage("ACCOUNT_FAILURES")).toMatch(/Nothing was lost/);
  });

  it("checks the campaign's status when a message is sent, and releases nothing in the Resume request", () => {
    const messages = readFileSync("src/lib/server/whatsapp/messages.ts", "utf8");
    const claim = messages.slice(messages.indexOf("async function claim("), messages.indexOf("async function record("));
    expect(claim).toMatch(/from "MarketingCampaign" where "tenantId" = \$1 and id = \$2/);
    expect(claim).toMatch(/"CAMPAIGN_STOPPED"/);
    const feed = readFileSync("src/lib/server/marketing-whatsapp.ts", "utf8");
    const changed = feed.slice(feed.indexOf("export async function whatsAppCampaignStatusChanged"), feed.indexOf("async function holdCampaign"));
    expect(changed).not.toMatch(/releaseQueued\(/);
    expect(changed).toMatch(/retryRefused: true/);
    // The round reads the status again, under a lock, before it lets anything go.
    expect(feed).toMatch(/from "MarketingCampaign" where "tenantId" = \$1 and id = \$2 for share/);
  });
});

describe("a campaign's results", () => {
  const group = (over: Partial<ResultGroup>): ResultGroup => ({ recipientStatus: "QUEUED", reason: null, messageStatus: null, errorCode: null, count: 1, replied: 0, ...over });
  const groups = [
    group({ messageStatus: "QUEUED", count: 4 }), group({ messageStatus: "SENDING", count: 1 }), group({ recipientStatus: "PENDING", count: 2 }),
    group({ messageStatus: "ACCEPTED", count: 3 }), group({ messageStatus: "SENT", count: 5 }), group({ messageStatus: "DELIVERED", count: 7, replied: 2 }), group({ messageStatus: "READ", count: 6, replied: 3 }),
    group({ messageStatus: "FAILED", errorCode: "NOT_REACHABLE", count: 2 }), group({ messageStatus: "FAILED", errorCode: "CAMPAIGN_STOPPED", count: 3 }), group({ messageStatus: "FAILED", errorCode: null, count: 1 }),
    group({ messageStatus: "UNKNOWN", errorCode: "NO_ANSWER", count: 1 }),
    group({ recipientStatus: "SUPPRESSED", reason: "NO_PHONE", count: 2 }), group({ recipientStatus: "SUPPRESSED", reason: "OPTED_OUT", count: 1 }), group({ recipientStatus: "FAILED", reason: "ERROR", count: 1 }),
  ];
  it("counts each step from the messages; delivered and read are also sent", () => {
    const results = campaignResults(groups);
    expect([results.recipients, results.queued, results.sent, results.delivered, results.read, results.replied, results.notDelivered, results.notConfirmed, results.leftOut]).toEqual([39, 7, 21, 13, 6, 5, 6, 1, 4]);
    expect(results.queued + results.sent + results.notDelivered + results.notConfirmed + results.leftOut).toBe(results.recipients);
  });
  it("groups what wasn't delivered and who was left out by reason, in plain words", () => {
    const results = campaignResults(groups);
    expect(results.notDeliveredReasons).toEqual([
      { reason: "The campaign was stopped before this message was sent.", count: 3 },
      { reason: "WhatsApp couldn't deliver to this number. It may not be on WhatsApp.", count: 2 },
      { reason: "WhatsApp gave no reason.", count: 1 },
    ]);
    expect(results.leftOutReasons).toEqual([{ reason: LEFT_OUT.NO_PHONE, count: 2 }, { reason: "Couldn't be prepared for sending", count: 1 }, { reason: LEFT_OUT.OPTED_OUT, count: 1 }]);
    expect(JSON.stringify(results)).not.toMatch(/NOT_REACHABLE|NO_PHONE|CAMPAIGN_STOPPED/);
  });
  it("fits the figures the Campaigns list already reads", () => {
    expect(legacyStats(campaignResults(groups))).toMatchObject({ recipients: 39, queued: 7, sent: 21, failed: 7, suppressed: 4, replied: 5, delivered: 13, read: 6 });
    expect(campaignResults([])).toMatchObject({ recipients: 0, queued: 0, sent: 0, notDeliveredReasons: [], leftOutReasons: [] });
  });
  it("gives each recipient one status, with its reason", () => {
    const row = (over: Partial<ResultGroup>) => recipientStatus(group(over));
    expect(row({ recipientStatus: "SUPPRESSED", reason: "DO_NOT_WHATSAPP" })).toEqual({ label: "Left out", tone: "neutral", note: LEFT_OUT.DO_NOT_WHATSAPP });
    expect(row({ recipientStatus: "PENDING" }).label).toBe("Waiting to send");
    expect(row({ messageStatus: "QUEUED", errorCode: "SENDING_LIMIT" })).toMatchObject({ label: "Waiting to send", note: expect.stringMatching(/limit/) });
    expect(row({ messageStatus: "ACCEPTED" }).label).toBe("Sent");
    expect(row({ messageStatus: "DELIVERED" }).label).toBe("Delivered");
    expect(row({ messageStatus: "READ" })).toMatchObject({ label: "Read", tone: "success" });
    expect(row({ messageStatus: "FAILED", errorCode: "NOT_REACHABLE" })).toMatchObject({ label: "Not delivered", tone: "danger", note: expect.stringMatching(/couldn't deliver/) });
    expect(row({ messageStatus: "UNKNOWN", errorCode: "NO_ANSWER" }).label).toBe("Not confirmed");
  });
});

describe("refusals", () => {
  it("come in words, with a status the screen can show", () => {
    const error = new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_BLANKS");
    expect([error.code, error.status, /Templates/.test(error.userMessage)]).toEqual(["WHATSAPP_CAMPAIGN_BLANKS", 400, true]);
    expect(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_OFF").status).toBe(409);
  });
});

// ---- The owner's answers of 25 Dec 2026: one frequency limit across both routes (12), a test send (13) ----

describe("one frequency limit per lead across both WhatsApp routes (owner's answer 12)", () => {
  const read = (path: string) => readFileSync(path, "utf8");
  it("is counted in one place, which both routes call", () => {
    const shared = read("src/lib/server/marketing-frequency.ts");
    // The outbox (every channel; this channel for its own daily limit), and what campaigns and automations sent through the account.
    expect(shared).toContain(`from "CommunicationOutbox" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = any($2::text[]) and "createdAt" >= now() - interval '30 days' and status <> 'SUPPRESSED'`);
    expect(shared).toContain(`m.direction = 'OUT' and m.source = 'AUTOMATION' and m.status <> 'FAILED' and m."occurredAt" >= now() - interval '30 days'`);
    expect(shared).toContain(`and $3 = 'WHATSAPP')::int as "channelDay"`);
    // The account route and the older route both read it from there, and neither keeps a copy of the count.
    const account = read("src/lib/server/marketing-whatsapp.ts"), older = read("src/lib/server/communications.ts");
    expect(account).toContain(`await leadMarketingCounts(tenantId, ids, "WHATSAPP", tx)`);
    expect(account).not.toMatch(/from "CommunicationOutbox"/);
    const cap = older.slice(older.indexOf("async function checkFatigueCap("), older.indexOf("export async function getFatigueSettingsForTenant"));
    expect(cap).toContain(`if (entityType === "LEAD" || entityType === "OPPORTUNITY") {`);
    expect(cap).toContain(`await leadMarketingCounts(tenantId, [entityId], channel, client)`);
    expect(cap).toContain(`DAILY_CAP: have.day, WEEKLY_CAP: have.week, MONTHLY_CAP: have.month, CHANNEL_DAILY_CAP: have.channelDay`);
    // People's own chat messages are answers: never counted (and so a test send isn't either).
    expect(shared).not.toMatch(/source = 'USER'|source in \(/);
  });
  it("reads nothing when there is nobody to count for", async () => {
    const { leadMarketingCounts } = await import("@/lib/server/marketing-frequency");
    const asked: string[] = [];
    const client = { query: async (sql: string) => { asked.push(sql); return { rows: [] }; } };
    expect((await leadMarketingCounts("t1", [], "WHATSAPP", client as never)).size).toBe(0);
    expect(asked).toEqual([]);
  });
  it("adds the two routes together for each lead", async () => {
    const { leadMarketingCounts } = await import("@/lib/server/marketing-frequency");
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = { query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return { rows: sql.includes(`"CommunicationOutbox"`) ? [{ id: "l1", day: 1, week: 2, month: 3, channelDay: 1 }] : [{ id: "l1", day: 1, week: 1, month: 4, channelDay: 1 }, { id: "l2", day: 0, week: 1, month: 1, channelDay: 0 }] };
    } };
    const counts = await leadMarketingCounts("t1", ["l1", "l2", "l3"], "WHATSAPP", client as never);
    expect(Object.fromEntries(counts)).toEqual({ l1: { day: 2, week: 3, month: 7, channelDay: 2 }, l2: { day: 0, week: 1, month: 1, channelDay: 0 } });
    expect(calls.map((call) => call.params)).toEqual([["t1", ["l1", "l2", "l3"], "WHATSAPP"], ["t1", ["l1", "l2", "l3"], "WHATSAPP"]]);
    // With the limits of the screen: one a day is already used by a message through the account alone.
    expect(overFrequencyLimit(frequencyCaps({ dailyCapPerContact: 1 }), counts.get("l1"))).toBe(true);
    expect(overFrequencyLimit(frequencyCaps({ dailyCapPerContact: 1 }), counts.get("l2"))).toBe(false);
  });
});

describe("a test send to one of my leads (owner's answer 13)", () => {
  const read = (path: string) => readFileSync(path, "utf8");
  it("is offered until the campaign is launched", () => {
    for (const status of ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"]) expect(canTestCampaign({ status })).toBe(true);
    for (const status of ["RUNNING", "PAUSED", "COMPLETED", "CANCELLED", undefined]) expect(canTestCampaign({ status })).toBe(false);
    // A campaign paused before it ever started was never launched; one that started is past testing whatever its status says.
    expect(canTestCampaign({ status: "APPROVED", launchState: { startedAt: "2026-12-25T10:00:00Z" } })).toBe(false);
    expect(canTestCampaign(null)).toBe(false);
  });
  it("is marked under its own key, so it is never taken for one of the campaign's messages", () => {
    const snapshot = { name: "welcome", campaignTest: { id: "c1", name: " Diwali offer " } };
    expect(messageCampaignTest(snapshot)).toEqual({ id: "c1", name: "Diwali offer" });
    expect(messageCampaign(snapshot)).toBeNull();
    expect(messageCampaignTest({ campaign: { id: "c1", name: "Diwali offer" } })).toBeNull();
    expect([messageCampaignTest(null), messageCampaignTest({ campaignTest: { name: "No id" } })]).toEqual([null, null]);
  });
  it("is not caught by the rule that a campaign's message follows its campaign's status, and doesn't weaken it", () => {
    const messages = read("src/lib/server/whatsapp/messages.ts");
    const claim = messages.slice(messages.indexOf("async function claim("), messages.indexOf("async function record("));
    // The rule reads `campaign` only, as before; a test is stored under `campaignTest`.
    expect(claim).toContain(`const campaignId = message.templateSnapshot?.campaign?.id;`);
    expect(claim).not.toContain("campaignTest");
    expect(claim).toContain(`if (!campaign || !["RUNNING", "COMPLETED"].includes(campaign.status)) {`);
    expect(messages).toContain(`...(input.campaignTest ? { campaignTest: { id: input.campaignTest.id, name: input.campaignTest.name } } : {}),`);
    // The worker's order, the campaign's results and "this chat already got this campaign" all read `campaign` too.
    expect(messages).toContain(`order by ("templateSnapshot" -> 'campaign' is not null), "nextAttemptAt"`);
    expect(read("src/lib/server/marketing-whatsapp.ts")).toContain(`const OF_CAMPAIGN = \`m."templateSnapshot" -> 'campaign' ->> 'id'\`;`);
  });
  it("goes through the campaign's own check and the chat's own path, as a person's message", () => {
    const source = read("src/lib/server/marketing-whatsapp.ts");
    const test = source.slice(source.indexOf("export async function sendWhatsAppCampaignTest("), source.indexOf("// ---- Pause, resume, stop"));
    // Record access; the person's own sending limit; WhatsApp on for this person; before launch, one at a time; the limit.
    expect(test).toContain(`await getLeadForTenant(user as never, leadId)`);
    expect(test).toContain(`await withinSendLimit(user as WhatsAppUser);`);
    expect(test).toContain(`await requireWhatsApp(tx, user as WhatsAppUser, "write");`);
    expect(test).toMatch(/from "MarketingCampaign" where "tenantId" = \$1 and id = \$2 for update/);
    expect(test).toContain(`if (!canTestCampaign(now)) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LAUNCHED");`);
    expect(test).toContain(`if (tests >= TEST_SENDS_A_DAY) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LIMIT");`);
    // The campaign's defaults for this lead, by the campaign's own check (no frequency limit: a test isn't counted either).
    expect(test).toContain(`await checkLeads(tx, { tenantId, numberId: loaded.number.id, template: loaded.template, caps: null, campaignId: null }, [opportunity ? opportunitySubject({ ...opportunity, lead }) : leadSubject(lead)], new Map());`);
    expect(test).toContain(`if (loaded.unmatched.length) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_BLANKS");`);
    // A new chat only from a number this person's team may use (W16); stored by the chat's own function as a person's message.
    expect(test).toContain(`if (!chat) await numberForNewChat(tx, user as WhatsAppUser, tenantId, loaded.number.id);`);
    expect(test).toMatch(/source: "USER", sentBy: user\.id, idempotencyKey: key, kind: "TEMPLATE", template: loaded\.template, values: item\.values,/);
    expect(test).toContain(`campaignTest: { id: campaign.id, name },`);
    // Never a recipient of the campaign, and never a message under the campaign's own key.
    expect(test).not.toMatch(/recordLead\(|MarketingCampaignRecipient|campaignMessageKey|campaign: \{ id/);
    expect(test).toContain(`await dispatchMessage(tenantId, stored.messageId)`);
  });
  it("says why a lead can't get it, and how many tests a campaign may send", () => {
    expect(TEST_SENDS_A_DAY).toBe(10);
    expect(Object.keys(TEST_REFUSALS).sort()).toEqual(["DO_NOT_WHATSAPP", "EMPTY_BLANK", "NO_PHONE", "OPTED_OUT", "SAME_NUMBER"]);
    const words = (reason: keyof typeof TEST_REFUSALS) => new WhatsAppCampaignError(TEST_REFUSALS[reason]).userMessage;
    expect([words("DO_NOT_WHATSAPP"), words("OPTED_OUT"), words("NO_PHONE")]).toEqual(["Not sent: this lead is marked Do not WhatsApp.", "Not sent: this lead opted out by replying STOP.", "Not sent: this lead has no valid phone number."]);
    expect(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LIMIT")).toMatchObject({ status: 429, userMessage: expect.stringContaining("10 test sends in the last 24 hours") });
    expect(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LEAD").status).toBe(404);
    // A typed-in number is still refused, and now says where the test send is.
    expect(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NO_TEST").userMessage).toContain("Send a test to one of my leads");
  });
  it("tells the person that Meta bills it and that the lead still gets the campaign", () => {
    expect(TEST_SEND_NOTE).toContain("Meta bills it like any template message.");
    expect(TEST_SEND_NOTE).toContain("the lead still gets the campaign when it is launched");
    expect(/[0-9]/.test(TEST_SEND_NOTE)).toBe(false);
    const page = read("src/components/marketing/message-campaign-page.tsx");
    expect(page).toContain("<Section title={`Send a test to one of my ${recordWord(records, false)}`}>");
    expect(page).toContain(`<RecordPicker id="campaign-test-lead"`);
    expect(page).toContain(`body: JSON.stringify({ [records === "OPPORTUNITIES" ? "opportunityId" : "leadId"]: testLead.id, requestKey: testKey(testLead.id) })`);
    expect(page).toContain(`description: testSendNote(records), confirmLabel: "Send test"`);
    expect(testSendNote("LEADS")).toBe(TEST_SEND_NOTE);
  });
  it("shows in the chat and on the Activity tab as a test of the campaign", () => {
    expect(read("src/components/whatsapp/message-bubble.tsx")).toContain("ours && message.campaignTest ? `Test of campaign: ${message.campaignTest}` : null");
    expect(read("src/lib/server/whatsapp/conversations.ts")).toContain(`campaignTest: messageCampaignTest(row.templateSnapshot)?.name ?? null,`);
    const timeline = read("src/lib/server/whatsapp/timeline.ts");
    expect(timeline).toContain("${test ? ` (test of campaign: ${test.name})` : \"\"}");
    expect(timeline).toContain(`...field("Test of campaign", "TEXT", test?.name ?? null),`);
  });
  it("the route takes a lead for an account campaign and still a typed-in recipient for the older routes", () => {
    const route = read("src/app/api/marketing/campaigns/[id]/test-send/route.ts");
    expect(route).toContain(`const user = await requireTenantAdmin(request);`);
    expect(route).toContain(`if (!body?.recipient && !leadId && !opportunityId) return badRequest("Test recipient is required");`);
    expect(route).toContain(`if (error instanceof WhatsAppError) return userMessage(error.userMessage, error.status);`);
    const engine = read("src/lib/server/marketing-communications.ts");
    expect(engine).toContain(`if (!leadId) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NO_TEST", campaignRecords(campaign));`);
    expect(engine).toContain(`return sendWhatsAppCampaignTest(user, campaign, leadId, requestKey ?? null);`);
  });
});
