// UI audit 2026-12-16 (PIECE-3, Batch A: SU-01, SU-02, CA-01, CA-03, DO-03, PA-02, PA-03, IN-04): one
// place that turns the stable internal codes of Communications (setup checklist `missing`, routing
// readiness blockers, template send blockers, domain drift and error codes, sender refusals, email routes,
// outbox statuses) into words a workspace admin can act on. Browser-safe and pure.
//
// Rules:
// - Tenant pages never show a raw code, and never name the vendor ("Amazon SES"): it is "our email service".
// - Platform-admin pages may show the code as secondary detail (`codeWithDetail`), never instead of words.
// - Unknown codes still read as words (humanised, with "SES" replaced for tenants), never as SHOUTED_SNAKE.
//
// API:
//   codeText(code, { audience })     -> one phrase for one code
//   codesText(codes, { audience })   -> phrases for a list, de-duplicated, order kept
//   codeWithDetail(code)             -> { text, code } for platform pages that show the code as a hint
//   emailRouteLabel(route, audience) -> SMTP / LEGACY / SES_CANARY / SES / BLOCKED in words
//   outboxStatusLabel(status)        -> QUEUED / FAILED / UNKNOWN_ACCEPTANCE … in words

import { communicationFeature } from "@/lib/communication-gates/registry";
import { humanizeEnum } from "@/lib/display/status";

export type CodeAudience = "tenant" | "platform";
type Options = { audience?: CodeAudience };

const SENDER_CATEGORY: Record<string, string> = {
  TRANSACTIONAL: "transactional",
  BUSINESS_COMMUNICATION: "business",
  MARKETING: "marketing",
};

/** Exact codes. Tenant wording by default; PLATFORM_TEXT overrides where staff need more detail. */
const TEXT: Record<string, string> = {
  // Workspace and features (setup checklist, routing readiness)
  COMMUNICATIONS_PAUSED: "Unnatify has paused all workspace email for now",
  TENANT_INACTIVE: "This workspace isn't active",
  FEATURE_DISABLED_EMAIL: "Email through Unnatify is turned off",
  FEATURE_DISABLED_WORKFLOW: "Workflow email is turned off",
  FEATURE_DISABLED: "This feature is turned off",
  TRIAL_EXPIRED: "The trial has ended",
  SES_TENANT_NOT_ENABLED: "Sending isn't switched on for this workspace yet",
  SES_TENANT_NOT_READY: "The workspace's sending account isn't ready yet",
  SES_TENANT_PAUSED: "Sending is paused for this workspace",
  // Domains
  NO_DOMAIN: "A sending domain",
  DOMAIN_MISSING: "The sending domain was removed",
  DOMAIN_UNVERIFIED: "A verified sending domain",
  DOMAIN_NOT_VERIFIED: "The sending domain isn't verified",
  DOMAIN_DRIFTED: "A DNS record of the sending domain changed",
  DOMAIN_PROVISIONING: "Unnatify is still setting up the domain",
  DKIM_NOT_READY: "The DKIM records aren't confirmed yet",
  MAIL_FROM_NOT_READY: "The bounce subdomain isn't confirmed yet",
  // Delivery tracking
  CONFIGURATION_SET_NOT_READY: "Delivery tracking isn't set up yet",
  // Senders
  NO_SENDER: "A sender address",
  SENDER_NOT_READY: "A sender automations can use for transactional email",
  SENDER_NOT_READY_BUSINESS_COMMUNICATION: "A sender automations can use for business email",
  SENDER_NOT_READY_MARKETING: "A sender automations can use for marketing email",
  SENDER_REQUIRED: "No default sender is set",
  SENDER_NOT_FOUND: "The sender no longer exists",
  SENDER_INACTIVE: "The sender is turned off",
  SENDER_DISABLED: "The sender is turned off",
  SENDER_ARCHIVED: "The sender is archived",
  SENDER_NOT_PERMITTED: "Automations aren't allowed to use the default sender",
  SENDER_NOT_OWNER: "The sender belongs to someone else",
  SENDER_CATEGORY_NOT_ALLOWED: "The default sender isn't allowed for this kind of email",
  SENDER_ROUTING_AMBIGUOUS: "Routing rules point at more than one sender",
  SENDER_ADDRESS_BELONGS_TO_USER: "The sender address is now a team member's sign-in email",
  PERSONAL_SENDERS_DISABLED: "Personal senders are turned off",
  PERSONAL_SENDER_ADDRESS_CHANGED: "The sign-in email changed",
  CATEGORY_INVALID: "This kind of email isn't recognised",
  ASSOCIATION_MISSING: "The domain setup isn't complete",
  // Reply-To
  REPLY_TO_UNVERIFIED: "A Reply-To mailbox isn't confirmed",
  REPLY_TO_PENDING: "A Reply-To confirmation link hasn't been opened",
  // Postal address
  POSTAL_ADDRESS_REQUIRED: "Postal address",
  POSTAL_ADDRESS_FIELD_PENDING: "The postal address setting isn't available yet",
  // SMS providers (src/lib/server/sms/index.ts; the reason follows)
  SMS_REFUSED: "The SMS provider refused it",
  SMS_TEMPORARY: "The SMS provider had a problem",
  SMS_NOT_SET_UP: "The SMS provider isn't set up",
  // A send that may or may not have gone out (src/lib/server/unclear-send.ts)
  SMS_UNCONFIRMED: "The SMS provider didn't say whether it took the message",
  SMTP_UNCONFIRMED: "The mail server didn't say whether it took the email",
  HTTP_CONNECTOR_UNCONFIRMED: "The provider didn't say whether it took the message",
  SEND_INTERRUPTED: "The CRM stopped while it was sending the message",
  // Credits
  CREDIT_ACCOUNT_MISSING: "Email credits",
  PRICE_NOT_CONFIGURED: "An email price",
  NO_CREDITS_AVAILABLE: "Email credits to spend",
  INSUFFICIENT_CREDITS: "Not enough email credits",
  // Reputation
  REPUTATION_WARNING: "Bounce or complaint rates are close to the limit",
  REPUTATION_WARNED: "Bounce or complaint rates are close to the limit",
  REPUTATION_RESTRICTED: "Marketing email is held because of high bounce or complaint rates",
  REPUTATION_PAUSED: "All email is paused because of high bounce or complaint rates",
  // Templates (send blockers)
  TEMPLATE_ARCHIVED: "The template is archived",
  TEMPLATE_PURPOSE_REQUIRED: "Choose a purpose for the template",
  TEMPLATE_NOT_APPROVED: "Waiting for approval",
  TEMPLATE_REJECTED: "The template was rejected",
  TEMPLATE_HTML_NOT_RENDERED: "Save the template once to build the email",
  TEMPLATE_HTML_NOT_SANITIZED: "Save the template once so its HTML is checked",
  // Domain drift (what changed at the DNS provider or the email service)
  IDENTITY_MISSING: "The domain is no longer set up at our email service",
  DKIM_NOT_SUCCESS: "A DKIM record was removed or changed at your DNS provider",
  MAIL_FROM_CHANGED: "The bounce subdomain was changed",
  MAIL_FROM_NOT_SUCCESS: "The bounce subdomain's records were removed or changed at your DNS provider",
  TAGS_CHANGED: "The domain's settings at our email service changed",
  NOT_VERIFIED_FOR_SENDING: "The domain is no longer verified for sending",
  CONFIGURATION_SET_MISSING: "Delivery tracking was removed",
  CONFIGURATION_SET_TAGS_CHANGED: "Delivery tracking settings changed",
  CONFIGURATION_SET_SENDING_DISABLED: "Sending is switched off in delivery tracking",
  CONFIGURATION_SET_REPUTATION_METRICS_OFF: "Reputation tracking is switched off",
  CONFIGURATION_SET_ASSOCIATION_MISSING: "Delivery tracking isn't linked to the domain",
  CONFIGURATION_SET_CHECK_FAILED: "Delivery tracking couldn't be checked",
  CONFIGURATION_SET_CREATE_FAILED: "Delivery tracking couldn't be set up",
  EVENT_DESTINATION_MISSING: "Delivery reports aren't connected",
  EVENT_DESTINATION_DISABLED: "Delivery reports are switched off",
  EVENT_DESTINATION_TOPIC_CHANGED: "Delivery reports go to the wrong place",
  EVENT_DESTINATION_TYPES_CHANGED: "Some delivery reports were switched off",
  EVENT_DESTINATION_UNEXPECTED: "An unexpected delivery report destination was found",
  // Provider error codes (lastErrorCode); tenants get a neutral sentence
  SES_ACCESS_DENIED: "Our email service refused the request",
  SES_THROTTLED: "Our email service asked us to slow down",
  SES_RESOURCE_NOT_FOUND: "Our email service couldn't find the setup",
  SES_ACCOUNT_SUSPENDED: "Sending is suspended at our email service",
  SES_SENDING_PAUSED: "Sending is paused at our email service",
  SES_CREDENTIALS_UNAVAILABLE: "Our email service couldn't be reached",
  SES_AUTH_FAILED: "Our email service couldn't be reached",
  PROVISIONING_FAILED: "Setup couldn't finish",
  TRANSIENT: "A temporary problem; it is retried",
  TEMPORARY_FAILURE: "A temporary problem; it is retried",
  DNS_LOOKUP_FAILED: "DNS couldn't be checked just now",
};

/** Staff wording where the platform team needs the real cause (Super Admin pages keep "SES"). */
const PLATFORM_TEXT: Record<string, string> = {
  SES_TENANT_NOT_ENABLED: "SES tenant isn't active or sending isn't enabled",
  SES_TENANT_NOT_READY: "SES tenant isn't active",
  SES_TENANT_PAUSED: "SES tenant sending is paused",
  IDENTITY_MISSING: "SES identity missing",
  TAGS_CHANGED: "SES identity tags changed",
  SES_ACCESS_DENIED: "SES access denied",
  SES_THROTTLED: "SES throttled the request",
  SES_RESOURCE_NOT_FOUND: "SES resource not found",
  SES_ACCOUNT_SUSPENDED: "SES account suspended",
  SES_SENDING_PAUSED: "SES sending paused",
  SES_CREDENTIALS_UNAVAILABLE: "SES credentials unavailable",
  SES_AUTH_FAILED: "SES authentication failed",
  CONFIGURATION_SET_NOT_READY: "Configuration sets aren't ready",
  SENDER_NOT_READY: "No sender usable by automations for transactional mail",
};

const DOMAIN_STATE_WORDS: Record<string, string> = {
  AWAITING_DNS: "waiting for DNS records",
  VERIFICATION_TIMED_OUT: "verification timed out",
  FAILED: "setup failed",
  REVIEW_REQUIRED: "needs a review by Unnatify",
  DRIFTED: "a record changed",
};

const CONFIGURATION_STATE_WORDS: Record<string, string> = {
  MISSING: "not set up yet",
  PENDING: "being set up",
  REQUESTED: "being set up",
  PROVISIONING: "being set up",
  DRIFTED: "changed and needs attention",
  REVIEW_REQUIRED: "needs a review by Unnatify",
  FAILED: "setup failed",
};

function featureName(key: string) {
  return communicationFeature(key)?.name ?? humanizeEnum(key.replace(/^COMMUNICATIONS_/, ""));
}

/** "No default sender" -> "no default sender"; acronyms ("SES access denied", "DNS …") stay as they are. */
function lowerFirst(text: string) {
  if (!text || /^[A-Z]{2}/.test(text)) return text;
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Last resort: readable words, and no vendor name on tenant pages. */
function fallback(code: string, audience: CodeAudience) {
  const words = humanizeEnum(code.replace(/:/g, "_")) || code;
  if (audience === "platform") return words;
  return words.replace(/\bSES\b/gi, "email service").replace(/\bAmazon\b/gi, "").replace(/\s{2,}/g, " ").trim();
}

function exact(code: string, audience: CodeAudience): string | undefined {
  return (audience === "platform" ? PLATFORM_TEXT[code] : undefined) ?? TEXT[code];
}

export function codeText(code: string | null | undefined, options: Options = {}): string {
  const audience = options.audience ?? "tenant";
  const raw = String(code ?? "").trim();
  if (!raw) return "";
  const known = exact(raw, audience);
  if (known) return known;

  // FEATURE_OFF_<FEATURE> / TRIAL_EXPIRED_<FEATURE> (setup checklist)
  let match = /^FEATURE_OFF_(.+)$/.exec(raw);
  if (match) return `${featureName(match[1])} turned on by Unnatify`;
  match = /^TRIAL_EXPIRED_(.+)$/.exec(raw);
  if (match) return `${featureName(match[1])}: the trial has ended`;

  // DNS_PENDING:<STATE>
  match = /^DNS_PENDING:(.+)$/.exec(raw);
  if (match) return match[1] === "VERIFICATION_TIMED_OUT" ? "DNS records (verification timed out; check again)" : "DNS records at your DNS provider";

  // DOMAIN_<STATE>[:<ERROR>]
  match = /^DOMAIN_(FAILED|REVIEW_REQUIRED|DRIFTED)(?::(.+))?$/.exec(raw);
  if (match) {
    const base = `Domain ${DOMAIN_STATE_WORDS[match[1]]}`;
    return match[2] ? `${base} (${lowerFirst(codeText(match[2], options))})` : base;
  }

  // CONFIGURATION_SET_<TX|MKT>_<STATE>
  match = /^CONFIGURATION_SET_(TX|MKT)_(.+)$/.exec(raw);
  if (match) {
    const kind = match[1] === "TX" ? "transactional" : "marketing";
    return `Delivery tracking for ${kind} email ${CONFIGURATION_STATE_WORDS[match[2]] ?? "isn't ready"}`;
  }

  // <SENDER_CATEGORY>:<REFUSAL> (setup checklist sender item)
  match = /^(TRANSACTIONAL|BUSINESS_COMMUNICATION|MARKETING):(.+)$/.exec(raw);
  if (match) return `A default sender for ${SENDER_CATEGORY[match[1]]} email (${lowerFirst(codeText(match[2], options))})`;

  // Any other "<A>:<B>": both halves in words
  if (raw.includes(":")) {
    const [head, ...rest] = raw.split(":");
    return `${codeText(head, options)} (${lowerFirst(codeText(rest.join(":"), options))})`;
  }
  return fallback(raw, audience);
}

export function codesText(codes: ReadonlyArray<string | null | undefined> | null | undefined, options: Options = {}): string[] {
  const out: string[] = [];
  for (const code of codes ?? []) {
    const text = codeText(code, options);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/** For Super Admin pages: words first, the stable code kept as secondary detail (e.g. a title tooltip). */
export function codeWithDetail(code: string | null | undefined): { text: string; code: string } {
  return { text: codeText(code, { audience: "platform" }), code: String(code ?? "") };
}

const ROUTE_TEXT: Record<string, { tenant: string; platform: string }> = {
  SMTP: { tenant: "Your own mail server", platform: "SMTP (current mail server)" },
  LEGACY: { tenant: "Your own connector", platform: "Legacy connector" },
  SES_CANARY: { tenant: "Trial of Unnatify email", platform: "SES canary (staff only)" },
  SES: { tenant: "Unnatify email", platform: "SES (everyone)" },
  BLOCKED: { tenant: "Unnatify email only", platform: "Unnatify email (legacy retired)" },
};

export function emailRouteLabel(route: string | null | undefined, audience: CodeAudience = "tenant"): string {
  const key = String(route ?? "").trim().toUpperCase();
  return ROUTE_TEXT[key]?.[audience] ?? fallback(key, audience);
}

const OUTBOX_STATUS: Record<string, string> = {
  QUEUED: "Queued",
  PENDING: "Waiting",
  PROCESSING: "Sending",
  SENDING: "Sending",
  SENT: "Sent",
  DELIVERED: "Delivered",
  ACCEPTED: "Accepted",
  FAILED: "Failed",
  BOUNCED: "Bounced",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
  DEAD: "Gave up",
  DEAD_LETTER: "Gave up",
  SKIPPED: "Skipped",
  SUPPRESSED: "Suppressed",
  UNKNOWN_ACCEPTANCE: "Waiting for the provider's answer",
  NEEDS_MANUAL_DECISION: "Needs a decision",
};

export function outboxStatusLabel(status: string | null | undefined): string {
  const key = String(status ?? "").trim().toUpperCase();
  return OUTBOX_STATUS[key] ?? (humanizeEnum(key) || "—");
}
