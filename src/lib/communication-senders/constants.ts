// Communications P2 WP-G (P2_PLAN §7.2; spec §9 categories, §11 sender governance, §14 routing;
// owner decision Q7 = shared + opt-in personal senders). Browser-safe constants.

/** Tenant message categories (spec §9). AUTHENTICATION and SYSTEM are platform-only, never a tenant sender's. */
export const SENDER_CATEGORIES = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"] as const;
export type SenderCategory = (typeof SENDER_CATEGORIES)[number];

export const SENDER_CATEGORY_LABELS: Record<SenderCategory, string> = {
  TRANSACTIONAL: "Transactional",
  BUSINESS_COMMUNICATION: "Business (one-to-one)",
  MARKETING: "Marketing",
};

export function isSenderCategory(value: unknown): value is SenderCategory {
  return typeof value === "string" && (SENDER_CATEGORIES as readonly string[]).includes(value);
}

export const SENDER_KINDS = ["SHARED", "PERSONAL"] as const;
export type SenderKind = (typeof SENDER_KINDS)[number];

export const SENDER_STATUSES = ["ACTIVE", "DISABLED", "ARCHIVED"] as const;
export type SenderStatus = (typeof SENDER_STATUSES)[number];

export const SENDER_PRINCIPAL_TYPES = ["ROLE", "TEAM", "USER", "AUTOMATION"] as const;
export type SenderPrincipalType = (typeof SENDER_PRINCIPAL_TYPES)[number];
export const AUTOMATION_PRINCIPALS = ["WORKFLOW", "API"] as const;
export type AutomationPrincipal = (typeof AUTOMATION_PRINCIPALS)[number];

/** Default categories a personal sender may be used for when the admin turns them on (no marketing). */
export const DEFAULT_PERSONAL_SENDER_CATEGORIES: readonly SenderCategory[] = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"];

export const SENDER_LIMITS = {
  /** Live shared senders per workspace. */
  sharedPerTenant: 50,
  /** Principals on one shared sender. */
  permissionsPerSender: 200,
  /** Live (pending or confirmed) outside Reply-To mailboxes per workspace. */
  replyToPerTenant: 20,
  /** A new confirmation link for the same mailbox at most once a minute. */
  replyToResendSeconds: 60,
  /** Confirmation links expire after 72 hours. */
  replyToTokenTtlSeconds: 72 * 3600,
  /**
   * Review M-7: each confirmation request sends a platform system email to an outside address, and the
   * live-mailbox cap alone can be cycled (request, revoke, request a new address). Rolling 24 hours,
   * counted from the audit trail (every request writes COMMUNICATION_REPLY_TO_REQUESTED):
   */
  /** ... per workspace. */
  replyToRequestsPerTenantPerDay: 20,
  /** ... per requesting person (the admin who asks). */
  replyToRequestsPerRequesterPerDay: 10,
  /** ... per target mailbox (on top of the one-a-minute resend rule). */
  replyToRequestsPerAddressPerDay: 5,
} as const;

/** Audit actions ("AuditLog" of the workspace). Tokens and links never appear in an audit row. */
export const SENDER_AUDIT = {
  CREATED: "COMMUNICATION_SENDER_CREATED",
  UPDATED: "COMMUNICATION_SENDER_UPDATED",
  ARCHIVED: "COMMUNICATION_SENDER_ARCHIVED",
  DEFAULT_CHANGED: "COMMUNICATION_SENDER_DEFAULT_CHANGED",
  SETTINGS_CHANGED: "COMMUNICATION_SENDER_SETTINGS_CHANGED",
  PERSONAL_CREATED: "COMMUNICATION_PERSONAL_SENDER_CREATED",
  PERSONAL_ARCHIVED: "COMMUNICATION_PERSONAL_SENDER_ARCHIVED",
  REPLY_TO_REQUESTED: "COMMUNICATION_REPLY_TO_REQUESTED",
  REPLY_TO_CONFIRMED: "COMMUNICATION_REPLY_TO_CONFIRMED",
  REPLY_TO_REVOKED: "COMMUNICATION_REPLY_TO_REVOKED",
} as const;

/**
 * Stable refusal codes of resolveSenderForSend (WP-J writes them on the message / returns them).
 * Each has a plain message the composer can show as it is.
 */
export const SENDER_REFUSAL_MESSAGES = {
  SENDER_REQUIRED: "Choose a sender. This workspace has no default sender you can use for this kind of message.",
  SENDER_NOT_FOUND: "That sender doesn't exist in this workspace.",
  SENDER_INACTIVE: "That sender is turned off or archived.",
  SENDER_NOT_PERMITTED: "You aren't allowed to send from that address.",
  SENDER_NOT_OWNER: "A personal sender can only be used by the person it belongs to.",
  SENDER_CATEGORY_NOT_ALLOWED: "That sender isn't allowed for this kind of message.",
  PERSONAL_SENDERS_DISABLED: "Personal senders are turned off for this workspace.",
  PERSONAL_SENDER_ADDRESS_CHANGED: "Your sign-in email changed, so your personal sender no longer matches it. Set it up again.",
  SENDER_ADDRESS_BELONGS_TO_USER: "That shared address is now someone's sign-in email, so it can't be used as a shared sender.",
  DOMAIN_UNVERIFIED: "The sender's domain isn't verified for sending right now. Check Email domains.",
  REPLY_TO_UNVERIFIED: "The sender's Reply-To address isn't confirmed. Check Email senders.",
  UNSUPPORTED_CHANNEL: "Only email senders are handled here.",
  CATEGORY_INVALID: "Unknown message category.",
  // P3 WP-3J: a bulk send or campaign chunk whose recipients match different routing rules.
  SENDER_ROUTING_AMBIGUOUS: "These recipients match different routing rules. Choose a sender, or send to them separately.",
} as const;
export type SenderRefusalCode = keyof typeof SENDER_REFUSAL_MESSAGES;
