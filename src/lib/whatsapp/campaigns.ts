// A WhatsApp campaign sent through the workspace's own WhatsApp account (owner decision W11, 25 Dec 2026):
// where it keeps its route, who is left out and why, how fast it goes and what its results say.
// Browser-safe; the database side is src/lib/server/marketing-whatsapp.ts.
import { sendErrorMessage, type MessageStatus } from "@/lib/whatsapp/rules";

/** Our number that sends, and the approved template it sends. */
export type WhatsAppCampaignRoute = { numberId: string; templateId: string };

/**
 * The route of a campaign, or null for one that goes through a generic provider as before. It is kept in
 * the campaign's `fallbackConfig` (key `whatsapp`), a free field that is part of what an approval covers,
 * so choosing another template or number sends an approved campaign back to draft. No migration.
 */
export function whatsAppCampaignRoute(campaign: { channel?: unknown; fallbackConfig?: unknown } | null | undefined): WhatsAppCampaignRoute | null {
  if (!campaign || String(campaign.channel ?? "").toUpperCase() !== "WHATSAPP") return null;
  const config = campaign.fallbackConfig && typeof campaign.fallbackConfig === "object" ? (campaign.fallbackConfig as { whatsapp?: unknown }).whatsapp : null;
  if (!config || typeof config !== "object") return null;
  const { numberId, templateId } = config as Record<string, unknown>;
  return typeof numberId === "string" && numberId && typeof templateId === "string" && templateId ? { numberId, templateId } : null;
}

/**
 * What a campaign goes to. An opportunity has its own phone (its lead's, read live), so a campaign can go to
 * opportunities too, whether or not the lead can be opened (owner decision, 27 Dec 2026). A saved view says it
 * in `audienceConfig.module`; without it, it is the view's leads, as before.
 */
export type CampaignRecords = "LEADS" | "OPPORTUNITIES";
export const campaignRecords = (campaign: { audienceType?: unknown; audienceConfig?: unknown } | null | undefined): CampaignRecords =>
  campaign?.audienceType === "SAVED_VIEW" && (campaign.audienceConfig as { module?: unknown } | null | undefined)?.module === "OPPORTUNITIES" ? "OPPORTUNITIES" : "LEADS";

/** The mark a campaign leaves on each of its messages (in the message's `templateSnapshot`). */
export type MessageCampaign = { id: string; name: string };
export function messageCampaign(snapshot: unknown): MessageCampaign | null {
  const campaign = snapshot && typeof snapshot === "object" ? (snapshot as { campaign?: unknown }).campaign : null;
  if (!campaign || typeof campaign !== "object") return null;
  const { id, name } = campaign as Record<string, unknown>;
  return typeof id === "string" && id ? { id, name: typeof name === "string" && name.trim() ? name.trim() : "Campaign" } : null;
}
/**
 * The mark of a test send (owner's answer 13, 25 Dec 2026): a person sent this campaign's message to one of
 * their leads before launch. A different key from a campaign's own messages on purpose: a test is not one of
 * the campaign's messages, so it isn't in the campaign's results, doesn't stand in for the lead's real
 * message, and isn't held or closed with the campaign (`claim` in src/lib/server/whatsapp/messages.ts).
 */
export function messageCampaignTest(snapshot: unknown): MessageCampaign | null {
  const test = snapshot && typeof snapshot === "object" ? (snapshot as { campaignTest?: unknown }).campaignTest : null;
  if (!test || typeof test !== "object") return null;
  const { id, name } = test as Record<string, unknown>;
  return typeof id === "string" && id ? { id, name: typeof name === "string" && name.trim() ? name.trim() : "Campaign" } : null;
}
/** One message for each lead of a campaign, whatever is tried twice. */
export const campaignMessageKey = (campaignId: string, leadId: string) => `campaign:${campaignId}:${leadId}`.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 200);

// ---- Pace ----------------------------------------------------------------------------------------
// A campaign puts its messages into the same queue as everyone's chat messages, a minute's worth at a
// time, so pausing or stopping leaves little behind and the queue never fills with one campaign.

export const CAMPAIGN_PACE = { standard: 120, min: 1, max: 600 } as const;

/** Messages a minute, from the campaign's own setting. */
export function campaignPace(value: unknown): number {
  const number = Math.trunc(Number(value));
  if (!Number.isFinite(number) || number < CAMPAIGN_PACE.min) return CAMPAIGN_PACE.standard;
  return Math.min(CAMPAIGN_PACE.max, number);
}

/** How many more messages may be queued now: never more than one minute's worth waiting to go. */
export function feedRoom(pace: number, waiting: number): number {
  return Math.max(0, campaignPace(pace) - Math.max(0, Math.trunc(waiting) || 0));
}

/** When the nth message queued in this round is due, in seconds from now: spread evenly over the minute. */
export function sendDelaySeconds(index: number, pace: number): number {
  return Math.min(59, Math.floor((Math.max(0, index) * 60) / campaignPace(pace)));
}

/** "about 7 hours" for an audience at a pace; null when it is over in minutes. */
export function sendingTime(recipients: number, pace: unknown): string | null {
  const minutes = Math.ceil(Math.max(0, recipients) / campaignPace(pace));
  if (minutes < 10) return null;
  if (minutes < 90) return `about ${Math.round(minutes / 5) * 5} minutes`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} hour${hours === 1 ? "" : "s"}`;
}

// ---- A test send before launch ------------------------------------------------------------------------

/** Test sends of one campaign in 24 hours. Each is a real template message that Meta bills. */
export const TEST_SENDS_A_DAY = 10;
/** A test is for trying the message before anyone gets it: until the campaign is launched. */
export const canTestCampaign = (campaign: { status?: unknown; launchState?: { startedAt?: unknown } | null } | null | undefined): boolean =>
  !!campaign && ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"].includes(String(campaign.status)) && !campaign.launchState?.startedAt;
export const TEST_SEND_NOTE = "The lead gets the campaign's real message on WhatsApp, filled with that lead's own values, and it shows in their chat as a test. Meta bills it like any template message. It doesn't count as the campaign's message: the lead still gets the campaign when it is launched.";
export const testSendNote = (records: CampaignRecords): string => (records === "LEADS" ? TEST_SEND_NOTE
  : "The campaign's real message goes to this opportunity's phone on WhatsApp, filled with its own values, and shows in its chat as a test. Meta bills it like any template message. It doesn't count as the campaign's message: the opportunity still gets the campaign when it is launched.");

// ---- Why a campaign stopped by itself -----------------------------------------------------------------

export const CAMPAIGN_HOLDS = {
  SENDING_LIMIT: "Meta is limiting how many messages this WhatsApp account can send for now. Nothing was lost. See the account's limit and quality rating in WhatsApp Manager, then press Resume (usually the next day) to send to the rest.",
  RATE_LIMITED: "Meta kept asking the CRM to slow down. Press Resume to carry on; choose fewer messages a minute if it happens again.",
  WHATSAPP_OFF: "WhatsApp is switched off for this workspace, so the campaign stopped. Resume it when WhatsApp is on again.",
  NUMBER_UNAVAILABLE: "The number this campaign sends from is no longer connected. Reconnect it in Settings › WhatsApp, then press Resume.",
  TEMPLATE_UNAVAILABLE: "Meta no longer accepts this campaign's template, or it was hidden. Once the template is approved again, press Resume.",
  MANY_FAILURES: "Most of the last messages were not delivered, so the campaign stopped before sending more. The Results tab says why. If the reason is about the list (numbers that aren't on WhatsApp), press Resume to carry on: it won't stop for this again.",
  ACCOUNT_FAILURES: "WhatsApp is not taking this campaign's messages (the Results tab says why: the connection, a payment, or a problem at WhatsApp), so the campaign stopped before sending more. Nothing was lost: when it is fixed, press Resume and those messages are sent again.",
  BLANKS_UNMATCHED: "A blank of this campaign's template is no longer matched to a field, so nobody would get it. Match it in Settings › WhatsApp › Templates, then press Resume.",
  TEMPLATE_NOT_ON_NUMBER: "This campaign's template may no longer be sent from the campaign's number: the template was limited to other numbers. Allow this number for it in Settings › WhatsApp › Templates, then press Resume.",
  // Campaigns through another provider, SMS and the older email campaigns (marketing-communications.ts).
  TEMPLATE_REJECTED: "This campaign's template was rejected, so the campaign stopped before sending more. A started campaign can't change its template: cancel it, and start a new one with the corrected template.",
  TEMPLATE_NOT_APPROVED: "Your workspace sends only approved templates and this campaign's template isn't approved, so the campaign stopped before sending more. Once the template is approved, press Resume.",
  OFFER_ENDED: "The end time of this template's offer has passed, so the campaign stopped before sending more. Set a later end in Settings › WhatsApp › Templates, then press Resume.",
} as const;
export type CampaignHold = keyof typeof CAMPAIGN_HOLDS;
export const campaignHoldMessage = (reason: unknown): string | null => (typeof reason === "string" && reason in CAMPAIGN_HOLDS ? CAMPAIGN_HOLDS[reason as CampaignHold] : null);

/** This many of a campaign's messages waiting after Meta's "slow down" means the campaign should stop and say so. */
export const SLOWED_MESSAGES_BEFORE_HOLD = 10;

/** This many of the last quarter hour's messages not delivered, and at least as many as went out, stops the campaign once. */
export const FAILURES_BEFORE_HOLD = 20;

/** This many messages refused because of the account, the number or the template, or never answered, stops the campaign every time. */
export const ACCOUNT_FAILURES_BEFORE_HOLD = 5;

/**
 * What the campaign's own messages say about carrying on. `limited`: messages Meta refused for the
 * sending limit since the campaign last started or resumed. `slowed`: messages that have been asked to
 * wait three times or more. `recentFailed` and `recentSent`: of the messages queued in the last quarter
 * hour, how many were not delivered for any other reason, and how many WhatsApp took. That last rule is the
 * net under the others: whatever code Meta answers with, a campaign never goes on failing message after
 * message. It stops once; after someone has looked and pressed Resume (`failuresSeen`) it carries on.
 * `recentAccount`: messages since the last Resume that were refused because of the account, the number or
 * the template, or never answered. Those are not about the leads, so they stop the campaign every time.
 */
export function holdFromQueue(queue: { limited: number; slowed: number; recentFailed?: number; recentSent?: number; recentAccount?: number; failuresSeen?: boolean }): CampaignHold | null {
  if (queue.limited > 0) return "SENDING_LIMIT";
  if (queue.slowed >= SLOWED_MESSAGES_BEFORE_HOLD) return "RATE_LIMITED";
  // About the account, not the leads (an outage, a sign-in that ran out, a payment problem): carrying on would
  // fail everyone who is left, so this stops the campaign each time, also after `failuresSeen`.
  if ((queue.recentAccount ?? 0) >= ACCOUNT_FAILURES_BEFORE_HOLD) return "ACCOUNT_FAILURES";
  const failed = queue.recentFailed ?? 0;
  return !queue.failuresSeen && failed >= FAILURES_BEFORE_HOLD && failed >= (queue.recentSent ?? 0) ? "MANY_FAILURES" : null;
}

// ---- Who is left out ------------------------------------------------------------------------------

export const LEFT_OUT = {
  NO_PHONE: "No valid phone number",
  DO_NOT_WHATSAPP: "Marked Do not WhatsApp",
  OPTED_OUT: "Opted out by replying STOP",
  /** Opportunities only: one message for each student, however many opportunities they have in the audience. */
  SAME_STUDENT: "Another opportunity of the same lead gets it",
  SAME_NUMBER: "Same number as another lead, who gets it",
  FREQUENCY_LIMIT: "Over the workspace's frequency limit",
  EMPTY_BLANK: "A blank of the template is empty for this lead",
} as const;
export type LeftOutReason = keyof typeof LEFT_OUT;
export const LEFT_OUT_ORDER = Object.keys(LEFT_OUT) as LeftOutReason[];
/** The words that differ for a campaign to opportunities. */
const LEFT_OUT_OPPORTUNITY: Partial<Record<LeftOutReason, string>> = { SAME_NUMBER: "Same number as another lead", EMPTY_BLANK: "A blank of the template is empty for this opportunity" };
/** `ERROR`: something about this one lead or opportunity stopped the CRM from preparing its message. */
export const leftOutWords = (reason: unknown, records: CampaignRecords = "LEADS"): string => (typeof reason === "string" && reason in LEFT_OUT
  ? (records === "OPPORTUNITIES" ? LEFT_OUT_OPPORTUNITY[reason as LeftOutReason] : undefined) ?? LEFT_OUT[reason as LeftOutReason] : reason === "ERROR" ? "Couldn't be prepared for sending" : "Left out");

/** Whether a lead's number can be written to on WhatsApp: the same rule as the lead's WhatsApp button. */
export function sendablePhone(lead: { phone?: unknown; phoneReviewReason?: unknown }): string | null {
  const phone = typeof lead.phone === "string" ? lead.phone : "";
  return !lead.phoneReviewReason && /^\+[0-9]{6,15}$/.test(phone) ? phone : null;
}

export type FrequencyCaps = { daily: number | null; weekly: number | null; monthly: number | null; channelDaily: number | null };
export type FrequencyCounts = { day: number; week: number; month: number; channelDay: number };

/** The workspace's frequency limits (Settings › Sending rules) as numbers; a limit of 0 or none is no limit. */
export function frequencyCaps(settings: { dailyCapPerContact?: unknown; weeklyCapPerContact?: unknown; monthlyCapPerContact?: unknown; channelCaps?: unknown } | null | undefined): FrequencyCaps | null {
  if (!settings) return null;
  const cap = (value: unknown) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : null; };
  const channels = settings.channelCaps && typeof settings.channelCaps === "object" ? (settings.channelCaps as Record<string, unknown>) : {};
  const caps = { daily: cap(settings.dailyCapPerContact), weekly: cap(settings.weeklyCapPerContact), monthly: cap(settings.monthlyCapPerContact), channelDaily: cap(channels.WHATSAPP) };
  return caps.daily || caps.weekly || caps.monthly || caps.channelDaily ? caps : null;
}

/** True when one more message would pass a limit: the lead already has as many as the limit allows. */
export function overFrequencyLimit(caps: FrequencyCaps | null, counts: FrequencyCounts | null | undefined): boolean {
  if (!caps) return false;
  const have = counts ?? { day: 0, week: 0, month: 0, channelDay: 0 };
  return (caps.daily !== null && have.day >= caps.daily) || (caps.weekly !== null && have.week >= caps.weekly)
    || (caps.monthly !== null && have.month >= caps.monthly) || (caps.channelDaily !== null && have.channelDay >= caps.channelDaily);
}

export type LeadFacts = {
  /** The number WhatsApp can be sent to, or null. */
  phone: string | null;
  doNotWhatsapp: boolean;
  /** The customer wrote STOP on this number, or the number is on the WhatsApp opt-out list. */
  optedOut: boolean;
  /** Another lead already has the chat with this number, or comes earlier in the same audience. */
  numberTaken: boolean;
  /** An earlier opportunity of the same lead gets this campaign's message, or already has it. */
  sameStudent?: boolean;
  overLimit: boolean;
  /** How many of the template's blanks have no value for this lead. */
  emptyBlanks: number;
};

/** Why this lead or opportunity doesn't get the campaign, or null when they do. One reason each, in this order. */
export function leftOutReason(facts: LeadFacts): LeftOutReason | null {
  if (!facts.phone) return "NO_PHONE";
  if (facts.doNotWhatsapp) return "DO_NOT_WHATSAPP";
  if (facts.optedOut) return "OPTED_OUT";
  if (facts.sameStudent) return "SAME_STUDENT";
  if (facts.numberTaken) return "SAME_NUMBER";
  if (facts.overLimit) return "FREQUENCY_LIMIT";
  if (facts.emptyBlanks > 0) return "EMPTY_BLANK";
  return null;
}

export type AudienceCheck = {
  /** Leads or opportunities in the audience that the person launching may see. */
  total: number;
  /** How many of them were looked at; fewer than `total` when a very large audience ran out of time. */
  checked: number;
  willGet: number;
  leftOut: Array<{ reason: LeftOutReason; label: string; count: number }>;
};

export function audienceCheck(total: number, checked: number, counts: Partial<Record<LeftOutReason, number>>, records: CampaignRecords = "LEADS"): AudienceCheck {
  const leftOut = LEFT_OUT_ORDER.map((reason) => ({ reason, label: leftOutWords(reason, records), count: counts[reason] ?? 0 })).filter((item) => item.count > 0);
  return { total, checked, willGet: Math.max(0, checked - leftOut.reduce((sum, item) => sum + item.count, 0)), leftOut };
}

// ---- Results ----------------------------------------------------------------------------------------

/** The kind of record a recipient row (`entityType`) is about. */
const recordsOf = (row: { entityType?: string }): CampaignRecords => (row.entityType === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS");
/** One group of a campaign's recipients, as the database counts them. */
export type ResultGroup = { entityType?: string; recipientStatus: string; reason: string | null; messageStatus: MessageStatus | null; errorCode: string | null; count: number; replied: number };

export type CampaignResults = {
  /** Leads handled so far: sent to, waiting, or left out. */
  recipients: number;
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  notDelivered: number;
  notDeliveredReasons: Array<{ reason: string; count: number }>;
  notConfirmed: number;
  leftOut: number;
  leftOutReasons: Array<{ reason: string; count: number }>;
};

const WENT_OUT: ReadonlySet<string> = new Set(["ACCEPTED", "SENT", "DELIVERED", "READ"]);

/**
 * A campaign's figures from its messages as they are now. "Sent" counts every message WhatsApp took, so a
 * delivered or read one is in Sent too; the page reads Sent, Delivered, Read as steps of the same message.
 */
export function campaignResults(groups: ResultGroup[]): CampaignResults {
  const results: CampaignResults = { recipients: 0, queued: 0, sent: 0, delivered: 0, read: 0, replied: 0, notDelivered: 0, notDeliveredReasons: [], notConfirmed: 0, leftOut: 0, leftOutReasons: [] };
  const failed = new Map<string, number>(), left = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, count: number) => map.set(key, (map.get(key) ?? 0) + count);
  for (const group of groups) {
    const count = Number(group.count) || 0;
    results.recipients += count;
    results.replied += Number(group.replied) || 0;
    const status = group.messageStatus;
    if (!status) {
      // No message: left out with a reason, or its turn hasn't come (the row is made just before the message).
      if (group.recipientStatus === "SUPPRESSED" || group.recipientStatus === "FAILED") { results.leftOut += count; add(left, leftOutWords(group.reason, recordsOf(group)), count); }
      else results.queued += count;
    } else if (status === "QUEUED" || status === "SENDING") results.queued += count;
    else if (status === "FAILED") { results.notDelivered += count; add(failed, sendErrorMessage(group.errorCode) ?? "WhatsApp gave no reason.", count); }
    else if (status === "UNKNOWN") results.notConfirmed += count;
    else if (WENT_OUT.has(status)) {
      results.sent += count;
      if (status === "DELIVERED" || status === "READ") results.delivered += count;
      if (status === "READ") results.read += count;
    }
  }
  const sorted = (map: Map<string, number>) => [...map].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  results.notDeliveredReasons = sorted(failed);
  results.leftOutReasons = sorted(left);
  return results;
}

/** The figures in the shape the Campaigns list and the older campaign page already read. */
export function legacyStats(results: CampaignResults) {
  return {
    recipients: results.recipients, queued: results.queued, sent: results.sent, failed: results.notDelivered + results.notConfirmed, suppressed: results.leftOut,
    opened: results.read, clicked: 0, replied: results.replied, bounced: 0, unsubscribed: 0, delivered: results.delivered, read: results.read,
  };
}

export const RECIPIENT_FILTERS = ["ALL", "WAITING", "SENT", "DELIVERED", "READ", "REPLIED", "NOT_DELIVERED", "LEFT_OUT"] as const;
export type RecipientFilter = (typeof RECIPIENT_FILTERS)[number];
export const RECIPIENT_FILTER_LABELS: Record<RecipientFilter, string> = {
  ALL: "All", WAITING: "Waiting to send", SENT: "Sent", DELIVERED: "Delivered", READ: "Read", REPLIED: "Replied", NOT_DELIVERED: "Not delivered", LEFT_OUT: "Left out",
};

/** One recipient's status in a word, with its reason when there is one. */
export function recipientStatus(row: { entityType?: string; recipientStatus: string; reason: string | null; messageStatus: MessageStatus | null; errorCode: string | null }): { label: string; tone: "neutral" | "info" | "success" | "warning" | "danger"; note: string | null } {
  const status = row.messageStatus;
  if (!status) {
    return row.recipientStatus === "SUPPRESSED" || row.recipientStatus === "FAILED" ? { label: "Left out", tone: "neutral", note: leftOutWords(row.reason, recordsOf(row)) } : { label: "Waiting to send", tone: "warning", note: null };
  }
  if (status === "QUEUED" || status === "SENDING") return { label: "Waiting to send", tone: "warning", note: status === "QUEUED" ? sendErrorMessage(row.errorCode) : null };
  if (status === "FAILED") return { label: "Not delivered", tone: "danger", note: sendErrorMessage(row.errorCode) ?? "WhatsApp gave no reason." };
  if (status === "UNKNOWN") return { label: "Not confirmed", tone: "warning", note: sendErrorMessage(row.errorCode) };
  if (status === "READ") return { label: "Read", tone: "success", note: null };
  if (status === "DELIVERED") return { label: "Delivered", tone: "info", note: null };
  return { label: "Sent", tone: "neutral", note: null };
}

// ---- Refusals, in words for the person at the campaign screen ------------------------------------------

export const CAMPAIGN_REFUSALS = {
  WHATSAPP_CAMPAIGN_OFF: ["WhatsApp isn't switched on for this workspace, or no account is connected. Connect one in Settings › WhatsApp, or send through another provider.", 409],
  WHATSAPP_CAMPAIGN_PAUSED: ["WhatsApp sending is paused for this workspace for now. Try again later.", 409],
  WHATSAPP_CAMPAIGN_NUMBER: ["Choose one of your connected WhatsApp numbers to send from.", 400],
  WHATSAPP_CAMPAIGN_TEMPLATE: ["Choose a template that Meta has approved and the CRM can send, from the same account as the number.", 400],
  WHATSAPP_CAMPAIGN_BLANKS: ["A blank of this template isn't matched to a field yet, so nobody would get it. Match it in Settings › WhatsApp › Templates.", 400],
  WHATSAPP_CAMPAIGN_OFFER_ENDED: ["The end time of this template's offer has passed, so nobody would get it. Set a later end, or \"ends some time after sending\", in Settings › WhatsApp › Templates.", 400],
  WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER: ["This template may not be sent from this number. Choose another template or number, or allow the number for it in Settings › WhatsApp › Templates.", 400],
  WHATSAPP_CAMPAIGN_AUDIENCE: ["A campaign through your WhatsApp account goes to a lead list or a view, so each message lands in its own chat.", 400],
  WHATSAPP_CAMPAIGN_ONE_MESSAGE: ["A campaign through your WhatsApp account sends one template. For several messages over time, use a journey or an automation.", 400],
  WHATSAPP_CAMPAIGN_NO_TEST: ["A campaign through your WhatsApp account can't send a test to a typed-in number. Use \"Send a test to one of my leads\" on the campaign's page.", 409],
  WHATSAPP_CAMPAIGN_TEST_LEAD: ["Choose a lead you can open.", 404],
  WHATSAPP_CAMPAIGN_TEST_LAUNCHED: ["A test can be sent until the campaign is launched. This campaign has already started.", 409],
  WHATSAPP_CAMPAIGN_TEST_LIMIT: [`This campaign has had ${TEST_SENDS_A_DAY} test sends in the last 24 hours, and Meta bills each one. Try again tomorrow.`, 429],
  WHATSAPP_CAMPAIGN_TEST_NO_PHONE: ["Not sent: this lead has no valid phone number.", 409],
  WHATSAPP_CAMPAIGN_TEST_DO_NOT_WHATSAPP: ["Not sent: this lead is marked Do not WhatsApp.", 409],
  WHATSAPP_CAMPAIGN_TEST_OPTED_OUT: ["Not sent: this lead opted out by replying STOP.", 409],
  WHATSAPP_CAMPAIGN_TEST_SAME_NUMBER: ["Not sent: another lead has the chat with this number.", 409],
  WHATSAPP_CAMPAIGN_TEST_EMPTY_BLANK: ["Not sent: a blank of the template is empty for this lead. The campaign would leave this lead out too.", 409],
} as const;
export type CampaignRefusal = keyof typeof CAMPAIGN_REFUSALS;
/** The words that differ for a campaign to opportunities. */
const REFUSALS_OPPORTUNITY: Partial<Record<CampaignRefusal, string>> = {
  WHATSAPP_CAMPAIGN_NO_TEST: "A campaign through your WhatsApp account can't send a test to a typed-in number. Use \"Send a test to one of my opportunities\" on the campaign's page.",
  WHATSAPP_CAMPAIGN_TEST_LEAD: "Choose an opportunity you can open and change.",
  WHATSAPP_CAMPAIGN_TEST_NO_PHONE: "Not sent: this opportunity has no valid phone number.",
  WHATSAPP_CAMPAIGN_TEST_DO_NOT_WHATSAPP: "Not sent: this opportunity's phone is marked Do not WhatsApp.",
  WHATSAPP_CAMPAIGN_TEST_OPTED_OUT: "Not sent: this opportunity's phone opted out by replying STOP.",
  WHATSAPP_CAMPAIGN_TEST_EMPTY_BLANK: "Not sent: a blank of the template is empty for this opportunity. The campaign would leave it out too.",
};

/** Why a test can't go to this lead, as a refusal with the reason. The frequency limit never stops a test (it isn't counted either), and a test looks at one opportunity only. */
export const TEST_REFUSALS: Record<Exclude<LeftOutReason, "FREQUENCY_LIMIT" | "SAME_STUDENT">, CampaignRefusal> = {
  NO_PHONE: "WHATSAPP_CAMPAIGN_TEST_NO_PHONE", DO_NOT_WHATSAPP: "WHATSAPP_CAMPAIGN_TEST_DO_NOT_WHATSAPP", OPTED_OUT: "WHATSAPP_CAMPAIGN_TEST_OPTED_OUT",
  SAME_NUMBER: "WHATSAPP_CAMPAIGN_TEST_SAME_NUMBER", EMPTY_BLANK: "WHATSAPP_CAMPAIGN_TEST_EMPTY_BLANK",
};

export class WhatsAppCampaignError extends Error {
  readonly status: number;
  readonly userMessage: string;
  constructor(readonly code: CampaignRefusal, records: CampaignRecords = "LEADS") {
    super(code);
    this.name = "WhatsAppCampaignError";
    const [words, status] = CAMPAIGN_REFUSALS[code];
    this.userMessage = (records === "OPPORTUNITIES" ? REFUSALS_OPPORTUNITY[code] : undefined) ?? words;
    this.status = status;
  }
}

/** Shown wherever a WhatsApp campaign is checked or launched. No prices: Meta sets and changes them. */
export const META_BILLING_NOTE = "Meta bills the owner of the WhatsApp Business account for each template message, by the template's category and the recipient's country.";
export const LEFT_OUT_NOTE = "A lead with an empty blank is left out with that reason. Nobody gets a message with a hole in it.";
export const leftOutNote = (records: CampaignRecords): string => (records === "LEADS" ? LEFT_OUT_NOTE : LEFT_OUT_NOTE.replace("A lead", "An opportunity"));
/** "lead" or "leads", "opportunity" or "opportunities". */
export const recordWord = (records: CampaignRecords, one: boolean): string => (records === "OPPORTUNITIES" ? (one ? "opportunity" : "opportunities") : one ? "lead" : "leads");
