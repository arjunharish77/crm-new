// Owner decision 14 December 2026 (P2 LEDGER, "simple do-not-contact flags"): the four lead flags.
// Client-safe (no server imports): the lead card, the bulk dialogs, the permission templates page and the
// server all share these names. The flag keys are the "Lead" column names and the field-permission keys.

export const CONTACT_FLAGS = ["doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp"] as const;
export type ContactFlag = (typeof CONTACT_FLAGS)[number];
export type ContactFlags = Record<ContactFlag, boolean>;

export const CONTACT_FLAG_LABELS: Record<ContactFlag, string> = {
  doNotEmail: "Do not Email",
  doNotCall: "Do not Call",
  doNotSms: "Do not SMS",
  doNotWhatsapp: "Do not WhatsApp",
};

export const CONTACT_FLAG_DESCRIPTIONS: Record<ContactFlag, string> = {
  doNotEmail: "No email of any kind is sent to this lead. Set automatically when they unsubscribe, an email hard-bounces or they report spam.",
  doNotCall: "No calls: click-to-call, call campaigns and voice-bot calls are blocked.",
  doNotSms: "No SMS messages are sent.",
  doNotWhatsapp: "No WhatsApp messages are sent.",
};

/** The flag that governs a channel. */
export const FLAG_FOR_CHANNEL = { EMAIL: "doNotEmail", PHONE: "doNotCall", SMS: "doNotSms", WHATSAPP: "doNotWhatsapp" } as const satisfies Record<string, ContactFlag>;

export const NO_CONTACT_FLAGS: ContactFlags = Object.freeze({ doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false });

export function isContactFlag(value: unknown): value is ContactFlag {
  return typeof value === "string" && (CONTACT_FLAGS as readonly string[]).includes(value);
}

/** Flags of a row ("Lead" columns), false for anything missing. */
export function contactFlagsOf(row: Partial<Record<ContactFlag, unknown>> | null | undefined): ContactFlags {
  return {
    doNotEmail: row?.doNotEmail === true,
    doNotCall: row?.doNotCall === true,
    doNotSms: row?.doNotSms === true,
    doNotWhatsapp: row?.doNotWhatsapp === true,
  };
}

export type ContactFlagChanges = Partial<ContactFlags>;

/**
 * A change request ({ doNotEmail: true, doNotSms: false, ... }): only the four keys, booleans only, at
 * least one. Anything else is refused, never ignored.
 */
export function parseContactFlagChanges(input: unknown): { ok: true; changes: ContactFlagChanges } | { ok: false; code: "FLAGS_INVALID" | "FLAGS_EMPTY" } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "FLAGS_INVALID" };
  const changes: ContactFlagChanges = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!isContactFlag(key) || typeof value !== "boolean") return { ok: false, code: "FLAGS_INVALID" };
    changes[key] = value;
  }
  if (!Object.keys(changes).length) return { ok: false, code: "FLAGS_EMPTY" };
  return { ok: true, changes };
}

/** Where a change came from (the "LeadContactFlagChange".source values). */
export const FLAG_CHANGE_SOURCES = [
  "USER", "BULK", "UNSUBSCRIBE", "UNSUBSCRIBE_UNDO", "HARD_BOUNCE", "COMPLAINT", "SUPPRESSED_ADDRESS", "LEGACY_LINK", "LEGACY_ADMIN", "MIGRATION",
] as const;
export type FlagChangeSource = (typeof FLAG_CHANGE_SOURCES)[number];

export const FLAG_CHANGE_SOURCE_LABELS: Record<FlagChangeSource, string> = {
  USER: "Changed by a team member",
  BULK: "Bulk update by a team member",
  UNSUBSCRIBE: "The person unsubscribed",
  UNSUBSCRIBE_UNDO: "The person undid their unsubscribe",
  HARD_BOUNCE: "An email to this address hard-bounced",
  COMPLAINT: "The person reported an email as spam",
  SUPPRESSED_ADDRESS: "The address is on the suppression list",
  LEGACY_LINK: "The person used an old unsubscribe link",
  LEGACY_ADMIN: "Set from the old consent records",
  MIGRATION: "Carried over from the earlier opt-out records",
};

/**
 * The history label, made more specific by the reference where it names a channel (P3 WP-3M): flags that
 * arrived with a lead from a CSV import, the API or the website push are stored as BULK / USER changes
 * (0197's source list) with sourceRef "import:<job>", "api-key:<key>", "api:leads" or "inbound-webhook".
 */
export function flagChangeLabel(source: FlagChangeSource, sourceRef?: string | null): string {
  const ref = sourceRef ?? "";
  if (ref.startsWith("import:")) return "Imported from a CSV file";
  if (ref.startsWith("api-key:")) return "Sent with the lead through the API";
  if (ref === "api:leads") return "Set with the lead by a team member";
  if (ref === "inbound-webhook") return "Sent with the lead by your website (inbound webhook)";
  return FLAG_CHANGE_SOURCE_LABELS[source] ?? source;
}

/** Bulk update limits: at most this many records per request, written in batches of BULK_BATCH_SIZE. */
export const BULK_CONTACT_FLAGS_MAX = 5000;
export const BULK_CONTACT_FLAGS_BATCH_SIZE = 200;

export type BulkSkipReason = "NOT_FOUND" | "NO_LINKED_LEAD" | "FIELD_NOT_EDITABLE";

export const BULK_SKIP_REASON_LABELS: Record<BulkSkipReason, string> = {
  NOT_FOUND: "Not found or not visible to you",
  NO_LINKED_LEAD: "No linked lead",
  FIELD_NOT_EDITABLE: "You can't edit this field",
};
