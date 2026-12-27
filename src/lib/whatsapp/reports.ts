// WhatsApp reports and the message log (owner decision W17, 25 Dec 2026): the report keys, the filters,
// the words for a status, a source and a billing category, and the sums behind the rates.
// Browser-safe; the database side is src/lib/server/whatsapp/report-scope.ts, reports.ts and message-log.ts.
import type { ReportAudience } from "@/lib/report-access";
import type { ClosedLeadView } from "@/lib/whatsapp/chat-types";
import type { MessageStatus } from "@/lib/whatsapp/rules";

/** Communications › WhatsApp log. */
export const WHATSAPP_LOG_PATH = "/dashboard/communications/whatsapp-log";

// ---- The reports ---------------------------------------------------------------------------------

export type WhatsAppFilterName = "number" | "account" | "direction" | "status" | "template" | "source";
export type WhatsAppReportDefinition = {
  audience: ReportAudience;
  dates: boolean;
  /** The WhatsApp filters this report takes besides dates, person and team. */
  filters: WhatsAppFilterName[];
};

const OURS: WhatsAppFilterName[] = ["number", "account", "template", "source"];

// Everyone who may open Reports gets these: a counsellor sees their own figures, a manager their
// team's and reporting line's, an admin everyone's (src/lib/server/whatsapp/report-scope.ts).
export const WHATSAPP_REPORTS = {
  whatsapp_messages: { audience: "EVERYONE", dates: true, filters: ["number", "account", "template", "source"] },
  whatsapp_templates: { audience: "EVERYONE", dates: true, filters: ["number", "account", "source"] },
  whatsapp_people: { audience: "EVERYONE", dates: true, filters: OURS },
  whatsapp_failures: { audience: "EVERYONE", dates: true, filters: OURS },
  whatsapp_reply_times: { audience: "EVERYONE", dates: true, filters: ["number", "account"] },
  whatsapp_opt_outs: { audience: "EVERYONE", dates: true, filters: ["number", "account"] },
  whatsapp_billing: { audience: "EVERYONE", dates: true, filters: OURS },
} as const satisfies Record<string, WhatsAppReportDefinition>;

export type WhatsAppReportKey = keyof typeof WHATSAPP_REPORTS;
export const WHATSAPP_REPORT_KEYS = Object.keys(WHATSAPP_REPORTS) as WhatsAppReportKey[];
export const isWhatsAppReportKey = (key: unknown): key is WhatsAppReportKey => typeof key === "string" && Object.hasOwn(WHATSAPP_REPORTS, key);

// ---- Status, as the filters and the log say it ------------------------------------------------------

/** A message's latest status, in the groups people choose from. "Sent" is one step: taken by WhatsApp, not yet delivered. */
export const STATUS_GROUPS = {
  WAITING: { label: "Waiting to send", statuses: ["QUEUED", "SENDING"], tone: "warning" },
  SENT: { label: "Sent", statuses: ["ACCEPTED", "SENT"], tone: "neutral" },
  DELIVERED: { label: "Delivered", statuses: ["DELIVERED"], tone: "info" },
  READ: { label: "Read", statuses: ["READ"], tone: "success" },
  FAILED: { label: "Not delivered", statuses: ["FAILED"], tone: "danger" },
  UNKNOWN: { label: "Not confirmed", statuses: ["UNKNOWN"], tone: "warning" },
  RECEIVED: { label: "Received", statuses: ["RECEIVED"], tone: "info" },
} as const satisfies Record<string, { label: string; statuses: readonly MessageStatus[]; tone: "neutral" | "info" | "success" | "warning" | "danger" }>;
export type StatusGroup = keyof typeof STATUS_GROUPS;
export const STATUS_GROUP_KEYS = Object.keys(STATUS_GROUPS) as StatusGroup[];
export const isStatusGroup = (value: unknown): value is StatusGroup => typeof value === "string" && Object.hasOwn(STATUS_GROUPS, value);
export function statusGroupOf(status: string): StatusGroup {
  return STATUS_GROUP_KEYS.find((key) => (STATUS_GROUPS[key].statuses as readonly string[]).includes(status)) ?? "SENT";
}

/** Statuses of a message WhatsApp took. A delivered or read message was sent too (the campaign results count the same way). */
export const WENT_OUT: readonly MessageStatus[] = ["ACCEPTED", "SENT", "DELIVERED", "READ"];
export const WAS_DELIVERED: readonly MessageStatus[] = ["DELIVERED", "READ"];

// ---- Where a message came from --------------------------------------------------------------------

export const SOURCES = { CHAT: "A person's chat message", AUTOMATION: "Automation", CAMPAIGN: "Campaign" } as const;
export type MessageSource = keyof typeof SOURCES;
export const SOURCE_KEYS = Object.keys(SOURCES) as MessageSource[];
export const isMessageSource = (value: unknown): value is MessageSource => typeof value === "string" && Object.hasOwn(SOURCES, value);

/** The source of one message from how it is stored: a campaign's messages are an automation's with the campaign's mark. */
export function sourceOf(message: { direction: string; source: string; campaign?: unknown }): MessageSource | "CUSTOMER" {
  if (message.direction === "IN") return "CUSTOMER";
  if (message.source === "USER") return "CHAT";
  return message.campaign ? "CAMPAIGN" : "AUTOMATION";
}

// ---- Rates ----------------------------------------------------------------------------------------

export type OutCounts = { sent: number; delivered: number; read: number; replied: number; failed: number; notConfirmed: number };

/** A share from 0 to 1, or null when there is nothing to divide by (shown as a dash, never as 0%). */
export const share = (part: number, whole: number): number | null => (whole > 0 ? Math.min(1, Math.max(0, part / whole)) : null);

/**
 * The four rates of a row. Delivery, read and reply are shares of the messages WhatsApp took ("Sent");
 * the failure rate is a share of the messages that were tried: taken, refused, or never confirmed.
 */
export function outRates(counts: OutCounts) {
  const tried = counts.sent + counts.failed + counts.notConfirmed;
  return {
    deliveryRate: share(counts.delivered, counts.sent), readRate: share(counts.read, counts.sent),
    replyRate: share(counts.replied, counts.sent), failureRate: share(counts.failed, tried),
  };
}

/**
 * Each step as a share of the step before it: delivered of sent, read of delivered, replied of read (the
 * templates report shows these beside the shares of Sent; owner's answer of 26 Dec 2026). Sent is the first
 * step, so "delivered, of sent" is the same figure either way. A customer who switched read receipts off
 * can reply to a message that never shows as read, so more can reply than read: the share then stops at 100%.
 */
export function stepRates(counts: Pick<OutCounts, "sent" | "delivered" | "read" | "replied">) {
  return { deliveredOfSent: share(counts.delivered, counts.sent), readOfDelivered: share(counts.read, counts.delivered), repliedOfRead: share(counts.replied, counts.read) };
}

/** "Replied": the customer wrote in that chat within this many days after our message (the campaign results' rule). */
export const REPLIED_WITHIN_DAYS = 7;

// ---- Reply times ----------------------------------------------------------------------------------

/** How long a customer waited for the first reply from a person, in the bands the report shows. Upper bounds in seconds. */
export const REPLY_BANDS = [
  { key: "under5", label: "Under 5 minutes", under: 5 * 60 },
  { key: "under30", label: "5 to 30 minutes", under: 30 * 60 },
  { key: "under2h", label: "30 minutes to 2 hours", under: 2 * 60 * 60 },
  { key: "under24h", label: "2 to 24 hours", under: 24 * 60 * 60 },
  { key: "over24h", label: "Over a day", under: null },
] as const;
export type ReplyBand = (typeof REPLY_BANDS)[number]["key"];

export function replyBand(seconds: number): ReplyBand {
  const waited = Math.max(0, seconds);
  return (REPLY_BANDS.find((band) => band.under !== null && waited < band.under) ?? REPLY_BANDS[REPLY_BANDS.length - 1]).key;
}

/**
 * The wait that `fraction` of the waits were shorter than (0.5: the middle one; 0.9: the slowest tenth
 * waited over this). Between two waits when it falls between them, as PostgreSQL's percentile_cont does.
 */
export function percentileSeconds(waits: number[], fraction: number): number | null {
  if (!waits.length) return null;
  const sorted = [...waits].sort((a, b) => a - b);
  const place = Math.min(1, Math.max(0, fraction)) * (sorted.length - 1);
  const below = Math.floor(place);
  const above = Math.min(sorted.length - 1, below + 1);
  return sorted[below] + (sorted[above] - sorted[below]) * (place - below);
}

export type WaitFigures = { waits: number; medianSeconds: number | null; averageSeconds: number | null; slowestSeconds: number | null; bands: Record<ReplyBand, number> };

/**
 * The figures of a set of answered waits (seconds): the usual wait, the average, what the slowest tenth
 * waited over, and how many fall in each band. The reply-times report works them out twice from the same
 * waits: once by the clock and once in working hours (owner's answer of 26 Dec 2026).
 */
export function waitFigures(waits: number[]): WaitFigures {
  const bands = Object.fromEntries(REPLY_BANDS.map((band) => [band.key, 0])) as Record<ReplyBand, number>;
  for (const wait of waits) bands[replyBand(wait)] += 1;
  return {
    waits: waits.length, medianSeconds: percentileSeconds(waits, 0.5), slowestSeconds: percentileSeconds(waits, 0.9),
    averageSeconds: waits.length ? waits.reduce((sum, wait) => sum + wait, 0) / waits.length : null, bands,
  };
}

/** The middle value of a list of waits, in seconds; null for an empty list. */
export function medianSeconds(waits: number[]): number | null {
  if (!waits.length) return null;
  const sorted = [...waits].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// ---- Meta's billing categories --------------------------------------------------------------------

/** The categories Meta bills by, in the order the report lists them. Counts only: Meta sets and changes the prices. */
export const BILLING_CATEGORIES = { marketing: "Marketing", utility: "Utility", authentication: "Authentication", service: "Service" } as const;
const BILLING_ORDER = Object.keys(BILLING_CATEGORIES);

/** Meta's word for a category as people read it; a category Meta adds later keeps its own name. */
export function billingCategoryName(category: string | null | undefined): string | null {
  const key = String(category ?? "").trim().toLowerCase();
  if (!key) return null;
  if (key in BILLING_CATEGORIES) return BILLING_CATEGORIES[key as keyof typeof BILLING_CATEGORIES];
  const words = key.replace(/[^a-z0-9]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : null;
}
export const billingOrder = (category: string) => { const index = BILLING_ORDER.indexOf(category.toLowerCase()); return index === -1 ? BILLING_ORDER.length : index; };

// ---- Opt-outs -------------------------------------------------------------------------------------

/**
 * "STOP" on its own, as isStopRequest in rules.ts reads it, written for PostgreSQL (`~*` on the trimmed
 * text). tests/whatsapp-reports.test.ts holds the two together.
 */
export const STOP_WORDS = ["stop", "unsubscribe", "opt ?out", "stop ?all", "band karo", "बंद करो", "बंद करें", "रोकें"] as const;
export const STOP_PATTERN_SQL = `^[[:space:]]*(${STOP_WORDS.join("|")})[.![:space:]]*$`;

// ---- The log --------------------------------------------------------------------------------------

export const LOG_PAGE_SIZES = [25, 50, 100] as const;
export const DIRECTIONS = { OUT: "Sent", IN: "Received" } as const;
export type Direction = keyof typeof DIRECTIONS;

/** One row of the log, as the browser gets it. */
export type LogRow = {
  id: string; at: string; direction: Direction;
  /** The lead, linked when there is one (or its opportunity, when the lead is closed to this person); else the customer as the chat names them. Never a hidden number. */
  who: ClosedLeadView & { leadId: string | null; name: string; phone: string | null; phoneHidden: boolean };
  number: { phone: string; name: string | null };
  /** "Template: Order update", one line of the text, or the kind of file. */
  line: string | null;
  source: MessageSource | "CUSTOMER";
  sourceText: string;
  sender: string | null;
  status: StatusGroup;
  statusText: string;
};
export type LogPage = { rows: LogRow[]; next: string | null; total: number; totalIsCapped: boolean };
/** The log counts up to this many matches; past it the page says "more than". */
export const LOG_COUNT_LIMIT = 10_000;

export type LogStep = { label: string; at: string | null };
export type LogDetail = LogRow & {
  chatId: string;
  steps: LogStep[];
  /** Why it wasn't delivered, wasn't confirmed or is still waiting, in the chat's words. */
  note: { label: string; text: string } | null;
  billing: { category: string; billable: boolean } | null;
  campaign: string | null;
  template: string | null;
};

export type LogOption = { id: string; name: string };
export type LogOptions = {
  numbers: LogOption[]; accounts: LogOption[]; templates: LogOption[]; people: LogOption[]; teams: LogOption[];
  /** Whether the Export button is offered; the export itself is checked again when it is asked for. */
  canExport: boolean;
};
