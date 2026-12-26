// WhatsApp rules shared by the server and the chat screen (docs/crm/WHATSAPP_DESIGN.md). Browser-safe.

/** Free text is allowed for 24 hours from the customer's last message; after that only a template. */
export const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Meta's limit for a text message. */
export const MAX_TEXT_LENGTH = 4096;

export type MessageStatus = "RECEIVED" | "QUEUED" | "SENDING" | "ACCEPTED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "UNKNOWN";

export function replyWindow(lastInboundAt: Date | string | null | undefined, now: Date = new Date()): { open: boolean; closesAt: string | null; msLeft: number } {
  const last = lastInboundAt ? new Date(lastInboundAt).getTime() : Number.NaN;
  if (!Number.isFinite(last)) return { open: false, closesAt: null, msLeft: 0 };
  const closes = last + REPLY_WINDOW_MS;
  const msLeft = Math.max(0, closes - now.getTime());
  return { open: msLeft > 0, closesAt: new Date(closes).toISOString(), msLeft };
}

// Delivery only moves forward: Meta's updates can arrive late or out of order (a "sent" after a "read").
const STATUS_RANK: Record<MessageStatus, number> = { RECEIVED: 0, QUEUED: 1, SENDING: 2, UNKNOWN: 3, ACCEPTED: 4, SENT: 5, DELIVERED: 6, READ: 7, FAILED: 8 };

/** The status after an update. A failure counts only until the message is known to be delivered. */
/**
 * What a message's own entry on the lead's timeline says about it (owner, 25 Dec 2026: one entry for each
 * message, with its latest status). "Sent to WhatsApp" and "Sent" are one word there.
 */
export const TIMELINE_STATUS: Record<MessageStatus, string> = {
  RECEIVED: "Received", QUEUED: "Waiting to send", SENDING: "Sending", ACCEPTED: "Sent", SENT: "Sent", DELIVERED: "Delivered", READ: "Read", FAILED: "Not delivered", UNKNOWN: "Not confirmed",
};

export function nextStatus(current: MessageStatus, update: "SENT" | "DELIVERED" | "READ" | "FAILED"): MessageStatus {
  if (current === "RECEIVED") return current;
  if (update === "FAILED") return current === "DELIVERED" || current === "READ" ? current : "FAILED";
  if (current === "FAILED") return update === "SENT" ? "FAILED" : update;
  return STATUS_RANK[update] > STATUS_RANK[current] ? update : current;
}

/** "STOP" on its own, in the ways people write it: no more templates to this customer. */
export function isStopRequest(text: string | null | undefined): boolean {
  return /^(stop|unsubscribe|opt ?out|stop ?all|band karo|बंद करो|बंद करें|रोकें)[.!\s]*$/iu.test(String(text ?? "").trim());
}

/** "START" on its own takes a STOP back. */
export function isStartRequest(text: string | null | undefined): boolean {
  return /^(start|unstop|subscribe)[.!\s]*$/i.test(String(text ?? "").trim());
}

/**
 * What a customer's message asks for: typed text, or the tap of a quick-reply button ("Stop" under a
 * marketing template arrives as a button answer, not as text).
 */
export function optOutRequest(kind: string, body: string | null | undefined): "STOP" | "START" | null {
  if (kind !== "TEXT" && kind !== "REPLY") return null;
  return isStopRequest(body) ? "STOP" : isStartRequest(body) ? "START" : null;
}

export function phoneFromWaId(value: unknown): string | null {
  const digits = String(value ?? "").replace(/^\+/, "");
  return /^[0-9]{6,15}$/.test(digits) ? `+${digits}` : null;
}

const digitsOf = (value: string | null | undefined) => String(value ?? "").replace(/\D/g, "");

/**
 * The chat the lead's WhatsApp button opens: the one with the lead's number as it is now. A chat with a
 * number the lead no longer has is never chosen (the caller then opens one by the current number). A lead
 * with no usable number can only have a chat with someone known by their WhatsApp id alone.
 * `chats` are the lead's own, newest first.
 */
export function leadChatFor<T extends { contactPhone: string | null }>(chats: T[], leadPhone: string | null): T | null {
  const wanted = digitsOf(leadPhone);
  return chats.find((chat) => (wanted ? digitsOf(chat.contactPhone) === wanted : !chat.contactPhone)) ?? null;
}

/**
 * Whether a message from someone who isn't a lead makes a lead (owner decision W4). Never when leads
 * already have this number: two leads sharing it is why the chat wasn't linked, and a third would only
 * add a duplicate.
 */
export function makesLead(mode: string | null | undefined, chat: { leadId: string | null; contactPhone: string | null }, leadsWithNumber: number): boolean {
  return mode === "CREATE_LEAD" && !chat.leadId && !!chat.contactPhone && leadsWithNumber === 0;
}

/** After Meta refused the access token, sends are closed at once for this long instead of asking Meta each time. */
export const DEAD_TOKEN_PAUSE_MS = 10 * 60 * 1000;
/** Problems a send found on the connection. A later accepted send proves them gone. */
export const SEND_HEALTH_CODES: readonly string[] = ["TOKEN_INVALID", "PERMISSION_MISSING", "PAYMENT_REQUIRED", "ACCOUNT_BLOCKED"];

/**
 * True while a send can't work: Meta refused the token moments ago. One send is let through after the
 * pause, so a token that works again is noticed without an admin.
 */
export function tokenKnownDead(connection: { health?: string | null; healthCode?: string | null; checkedAt?: Date | string | null }, now: Date = new Date()): boolean {
  if (connection.health !== "ERROR" || connection.healthCode !== "TOKEN_INVALID" || !connection.checkedAt) return false;
  const checked = new Date(connection.checkedAt).getTime();
  return Number.isFinite(checked) && now.getTime() - checked < DEAD_TOKEN_PAUSE_MS;
}

// ---- What went wrong, in words an agent can act on ----------------------------------------------
export const SEND_ERRORS = {
  WINDOW_CLOSED: "The 24-hour reply time is over. Send a template instead.",
  DO_NOT_WHATSAPP: "This lead is marked Do not WhatsApp.",
  OPTED_OUT: "The customer asked not to get WhatsApp messages, so templates can't be sent. You can still answer while the reply time is open.",
  NOT_REACHABLE: "WhatsApp couldn't deliver to this number. It may not be on WhatsApp.",
  LIMITED_BY_META: "Meta held this message back to limit how many marketing messages the customer gets. Try again another day.",
  PAYMENT_REQUIRED: "Meta needs a payment method on the WhatsApp Business account. Ask an admin.",
  TOKEN_INVALID: "The WhatsApp connection is no longer signed in. Ask an admin to reconnect it.",
  PERMISSION_MISSING: "The WhatsApp connection is missing a permission. Ask an admin to check it.",
  TEMPLATE_UNAVAILABLE: "Meta no longer accepts this template. Choose another one.",
  TEMPLATE_VALUES: "The template's blanks weren't filled the way Meta expects.",
  ACCOUNT_BLOCKED: "Meta has restricted this WhatsApp account. Ask an admin.",
  FILE_REFUSED: "WhatsApp didn't accept this file. Save it again in a common format and try once more.",
  NOT_ON_TEST_LIST: "Meta's test number can write only to phones on its list. Add this number under \"To\" on the app's API Setup page in Meta.",
  UNSUPPORTED: "WhatsApp doesn't accept this kind of message for this customer.",
  RATE_LIMITED: "Too many messages are going out. The message will be tried again.",
  // Meta codes 131048 (its limit for this number, often after messages were blocked or reported) and 131064 (a limit after a
  // template was used outside its category). Meta gives no fixed time, so the text names where to look instead of promising one.
  SENDING_LIMIT: "Meta is limiting how many messages this WhatsApp account can send for now. See the account's limit and quality rating in WhatsApp Manager.",
  CAMPAIGN_STOPPED: "The campaign was stopped before this message was sent.",
  LEAD_GONE: "The lead was deleted before this campaign message was sent.",
  UNAVAILABLE: "WhatsApp had a problem and didn't take this message. Try again.",
  CONNECTION_OFF: "This WhatsApp connection is switched off.",
  TOO_LATE: "Sending was paused for more than a day, so this message was not sent.",
  OFFER_ENDED: "The offer's end time has passed, so this message was not sent. Set a later end for the offer in Settings › WhatsApp › Templates.",
  NO_ANSWER: "WhatsApp didn't confirm this message, so it may or may not have arrived. It won't be sent again by itself.",
  REFUSED: "WhatsApp refused this message.",
} as const;
export type SendErrorCode = keyof typeof SEND_ERRORS;

export function sendErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return SEND_ERRORS[code as SendErrorCode] ?? SEND_ERRORS.REFUSED;
}

const META_CODES: Record<number, SendErrorCode> = {
  1: "UNAVAILABLE", 2: "UNAVAILABLE", 131000: "UNAVAILABLE", 131016: "UNAVAILABLE",
  0: "TOKEN_INVALID", 190: "TOKEN_INVALID", 3: "PERMISSION_MISSING", 10: "PERMISSION_MISSING",
  4: "RATE_LIMITED", 80007: "RATE_LIMITED", 130429: "RATE_LIMITED", 131056: "RATE_LIMITED", 133016: "RATE_LIMITED",
  // How many people the account may write to (Meta's messaging limit, a moving 24 hours). Waiting a few
  // seconds doesn't help: a campaign stops and is resumed later (src/lib/whatsapp/campaigns.ts).
  131048: "SENDING_LIMIT", 131064: "SENDING_LIMIT",
  131047: "WINDOW_CLOSED", 131026: "NOT_REACHABLE", 131021: "NOT_REACHABLE", 130472: "LIMITED_BY_META", 131049: "LIMITED_BY_META", 131050: "OPTED_OUT",
  131042: "PAYMENT_REQUIRED", 368: "ACCOUNT_BLOCKED", 131031: "ACCOUNT_BLOCKED", 130497: "ACCOUNT_BLOCKED",
  132000: "TEMPLATE_VALUES", 132005: "TEMPLATE_VALUES", 132007: "TEMPLATE_VALUES", 132012: "TEMPLATE_VALUES",
  132001: "TEMPLATE_UNAVAILABLE", 132015: "TEMPLATE_UNAVAILABLE", 132016: "TEMPLATE_UNAVAILABLE",
  131052: "FILE_REFUSED", 131053: "FILE_REFUSED",
  131051: "UNSUPPORTED", 131062: "UNSUPPORTED",
  131030: "NOT_ON_TEST_LIST",
};

export function metaErrorCode(code: unknown): SendErrorCode {
  // No code at all isn't code 0 (Meta's "sign in again"): Number(null) would say it is.
  if (code === null || code === undefined || (typeof code === "string" && !code.trim())) return "REFUSED";
  const number = Number(code);
  if (!Number.isFinite(number)) return "REFUSED";
  if (number >= 200 && number <= 299) return "PERMISSION_MISSING";
  return META_CODES[number] ?? "REFUSED";
}
