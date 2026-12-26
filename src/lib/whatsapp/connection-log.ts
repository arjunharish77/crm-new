// Settings › WhatsApp › Connection log (owner decision W17, 25 Dec 2026): how an event from Meta and a
// connection's health are put into words. Browser-safe; the database side is
// src/lib/server/whatsapp/connection-log.ts. Nothing here ever holds a message or a phone number.

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";
export type EventRow = { id: string; at: string; kind: string; result: string; tone: Tone; reason: string | null; code: string | null; tries: number; doneAt: string | null; nextTryAt: string | null };
export type HealthRow = { id: string; at: string; recordedAt: string; label: string; tone: Tone; message: string | null; before: string | null; by: string };
type Paged<Row> = { rows: Row[]; total: number; totalIsCapped?: boolean; page: number; pageSize: number };
export type ConnectionLog = {
  connections: Array<{ id: string; name: string }>;
  connectionId: string | null;
  now: { label: string; tone: Tone; message: string | null; checkedAt: string | null; lastEventAt: string | null } | null;
  events: Paged<EventRow>;
  health: Paged<HealthRow>;
  /** Events are kept this many days. */
  eventDays: number;
};

export const EVENT_RESULTS = { ALL: "All events", PROBLEMS: "With a problem", FAILED: "Failed", SKIPPED: "Skipped", WAITING: "Waiting" } as const;
export type EventResultFilter = keyof typeof EVENT_RESULTS;
/** What an event from before its kind was kept says once it is processed. */
export const KIND_NOT_KEPT = "Not kept once it is processed";

// Meta names what changed in each part of an event ("field"). The names people meet, in words.
const FIELD_NAMES: Record<string, string> = {
  message_template_status_update: "Template review", message_template_quality_update: "Template quality", template_category_update: "Template category",
  message_template_components_update: "Template change", phone_number_quality_update: "Number quality", phone_number_name_update: "Display name review",
  account_update: "Account update", account_alerts: "Account alert", account_review_update: "Account review", business_capability_update: "Account limits",
  security: "Security notice", user_preferences: "Customer's marketing choice", smb_message_echoes: "Message sent from the WhatsApp app", history: "Chat history",
};

// The kind of an event as it is kept on the event itself ("WhatsAppWebhookEvent".kind, since 26 Dec 2026):
// words from this fixed list only, joined by commas when one event carries several. A name of Meta's that
// isn't in the list is kept as "other", so nothing Meta (or anyone) writes into a body can end up in the column.
const OWN_KINDS: Record<string, string> = { customer_messages: "Messages from customers", delivery_updates: "Delivery updates", chat_update: "Chat update", other: "Another notice from Meta" };
const KIND_NAMES: Record<string, string> = { ...OWN_KINDS, ...FIELD_NAMES };
const KIND_ORDER = Object.keys(KIND_NAMES);

/** The kinds the log can be narrowed to, each a group of the kept words. */
export const EVENT_KINDS = {
  ALL: { label: "All kinds", kinds: [] as string[] },
  MESSAGES: { label: "Messages from customers", kinds: ["customer_messages"] },
  DELIVERY: { label: "Delivery updates", kinds: ["delivery_updates"] },
  TEMPLATES: { label: "Template updates", kinds: ["message_template_status_update", "message_template_quality_update", "template_category_update", "message_template_components_update"] },
  ACCOUNT: { label: "Account and number updates", kinds: ["phone_number_quality_update", "phone_number_name_update", "account_update", "account_alerts", "account_review_update", "business_capability_update", "security"] },
  OTHER: { label: "Everything else", kinds: ["chat_update", "user_preferences", "smb_message_echoes", "history", "other"] },
} as const;
export type EventKindFilter = keyof typeof EVENT_KINDS;

type Json = Record<string, unknown>;
// Meta's body is walked the way the database walks it for an event whose body is still stored
// (`$.entry[*].changes[*]`): a list's items, or the thing itself when it isn't a list.
const each = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
const part = (value: unknown, name: string): unknown => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json)[name] : undefined);

/**
 * The kind of an event, to keep when it is stored: which of Meta's parts it has, read from their names
 * alone. Null when the body has no part the log knows how to name (it then says "Couldn't be read").
 */
export function eventKindOf(payload: unknown): string | null {
  const found = new Set<string>();
  let fields = false;
  for (const entry of each(part(payload, "entry"))) {
    for (const change of each(part(entry, "changes"))) {
      const field = part(change, "field");
      const value = part(change, "value");
      const messages = each(part(value, "messages")).length > 0, statuses = each(part(value, "statuses")).length > 0;
      if (messages) found.add("customer_messages");
      if (statuses) found.add("delivery_updates");
      if (field === undefined) continue;
      if (field === "messages") fields = true;
      else found.add(typeof field === "string" && Object.hasOwn(FIELD_NAMES, field) ? field : "other");
    }
  }
  // "messages" with neither a message nor a delivery update in the whole event: a chat update.
  if (fields && !found.has("customer_messages") && !found.has("delivery_updates")) found.add("chat_update");
  return found.size ? KIND_ORDER.filter((kind) => found.has(kind)).join(",") : null;
}

/** A kept kind in words; null when nothing was kept (or nothing of it is known any more). */
export function keptKindName(kind: string | null | undefined): string | null {
  const names = String(kind ?? "").split(",").map((word) => word.trim()).filter((word) => Object.hasOwn(KIND_NAMES, word)).map((word) => KIND_NAMES[word]);
  return names.length ? [...new Set(names)].join(", ") : null;
}

/**
 * What kind of event it was, from the names of its parts: for an event stored before the kind was kept.
 * Such an event's body is cleared once it is processed, so its kind isn't known any more.
 */
export function eventKindName(event: { fields: string[]; messages: boolean; statuses: boolean; state: string }): string {
  const kinds = new Set<string>();
  if (event.messages) kinds.add("Messages from customers");
  if (event.statuses) kinds.add("Delivery updates");
  for (const field of event.fields) {
    if (field === "messages") { if (!event.messages && !event.statuses) kinds.add("Chat update"); }
    else kinds.add(FIELD_NAMES[field] ?? "Another notice from Meta");
  }
  if (kinds.size) return [...kinds].join(", ");
  return event.state === "PROCESSED" ? KIND_NOT_KEPT : "Couldn't be read";
}

const FAILURES: Record<string, string> = {
  UNREADABLE: "Meta's event couldn't be read, so nothing was done with it.",
  PROCESSING_FAILED: "The CRM couldn't work on this event.",
  ACCOUNT_NOT_CONNECTED: "It was for a WhatsApp account that isn't connected in this workspace. If the same Meta app serves another account, connect that account here too.",
};

/** What became of an event: processed, waiting for its turn or another try, skipped, or failed, with the reason. */
export function eventResult(event: { state: string; errorCode: string | null; attempts: number }): { result: string; tone: Tone; reason: string | null; code: string | null } {
  const known = event.errorCode ? FAILURES[event.errorCode] ?? null : null;
  // A reason without words of its own keeps its code small beside the sentence, for support.
  const code = event.errorCode && !known ? event.errorCode : null;
  if (event.state === "FAILED") return { result: "Failed", tone: "danger", reason: known ?? "The CRM couldn't work on this event. A message or a delivery mark may be missing: tell Unnatify support.", code };
  if (event.state === "PENDING") {
    if (event.attempts > 0) return { result: "Being tried again", tone: "warning", reason: known ?? "The last try didn't work. It is tried again by itself, up to 8 times.", code };
    return { result: "Waiting to be processed", tone: "neutral", reason: null, code: null };
  }
  if (event.errorCode) return { result: "Skipped", tone: "warning", reason: known ?? "Nothing in it was for this workspace.", code };
  return { result: "Processed", tone: "success", reason: event.attempts > 1 ? `Worked on try ${event.attempts}.` : null, code: null };
}

/** A connection's health in a word. `message`: what Meta refused, in the words the settings page uses. */
export function healthWords(health: string, message: string | null): { label: string; tone: Tone; message: string | null } {
  if (health === "OFF") return { label: "Switched off", tone: "neutral", message: null };
  if (health === "ERROR") return { label: "Needs attention", tone: "danger", message: message ?? "Meta refused the last check." };
  if (health === "OK") return { label: "Working", tone: "success", message: null };
  return { label: "Not checked yet", tone: "neutral", message: null };
}
