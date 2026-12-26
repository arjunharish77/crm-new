import { humanizeEnum } from "@/lib/display/status";

// How the audit log and My activity say what happened (UI review 23 Dec 2026, S5): "Ananya created
// badge Star caller", instead of "CREATE BADGE". The stored action and record type stay as they are;
// this file only turns them into words and, where a record has its own page, a link.

export type AuditRow = {
  action: string;
  entityType: string;
  entityId: string;
  /** The record's name: from the saved change, or looked up from the record. */
  recordName?: string | null;
  /** The lead the record belongs to, when it isn't a lead itself. */
  leadId?: string | null;
  leadName?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** "CommunicationDomain", "communication_domain" and "COMMUNICATION_DOMAIN" are one record type. */
export function auditTypeKey(entityType: string): string {
  return entityType.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[\s-]+/g, "_").toUpperCase();
}

const NOUNS: Record<string, string> = {
  ACTIVITY: "activity",
  AGENT_AVAILABILITY: "call availability",
  AI_CHANGE: "AI change",
  AI_PROMPT_TEMPLATE: "AI instructions",
  AI_PROVIDER_SETTINGS: "AI provider settings",
  API_KEY: "API key",
  APPLICATION_NUMBER_RULE: "application numbering",
  CALL_DISPOSITION: "call outcome",
  COMMAND: "command",
  COMMISSION_LEDGER: "commission entry",
  COMMUNICATION_CONSENT: "message consent",
  COMMUNICATION_CONSENT_EVENT: "message consent",
  COMMUNICATION_CONSENT_PURPOSE: "consent purpose",
  COMMUNICATION_CREDIT_ACCOUNT: "email credits",
  COMMUNICATION_CREDIT_BUCKET: "email credits",
  COMMUNICATION_CREDIT_ENTRY: "email credits",
  COMMUNICATION_DOMAIN: "email domain",
  COMMUNICATION_DOMAIN_SETTINGS: "email domain settings",
  COMMUNICATION_NOTIFICATION_SETTING: "email alerts",
  COMMUNICATION_PREFERENCE_SETTINGS: "email preferences",
  COMMUNICATION_PRICE_VERSION: "email price",
  COMMUNICATION_PROVIDER: "message provider",
  COMMUNICATION_REPLY_TO_ADDRESS: "Reply-To address",
  COMMUNICATION_ROUTING_RULE: "email routing rule",
  COMMUNICATION_SENDER_DEFAULT: "default email sender",
  COMMUNICATION_SENDER_SETTINGS: "email sender settings",
  COMMUNICATION_SENT_SNAPSHOT: "sent email",
  COMMUNICATION_SUPPRESSION: "suppressed address",
  COMMUNICATION_SUPPRESSION_ENTRY: "suppressed address",
  COMMUNICATION_TEMPLATE: "message template",
  COMMUNICATION_TEMPLATE_FOLDER: "template folder",
  COMMUNICATION_APPROVAL_POLICY: "campaign approval rule",
  CREDENTIAL: "stored credential",
  CUSTOM_REPORT: "report",
  DASHBOARD_TAB: "dashboard tab",
  DISPOSITION_FIELD: "call outcome question",
  DISPOSITION_GROUP: "call outcome group",
  DISPOSITION_OUTCOME: "call outcome",
  DISPOSITION_SETTINGS: "call outcome settings",
  DISTRIBUTION_RULE_SET: "assignment rule",
  EXPORT_REQUEST: "export",
  GAMIFICATION_POINTS_LEDGER: "points",
  GAMIFICATION_REDEMPTION: "reward claim",
  GAMIFICATION_RULE: "points rule",
  GAMIFICATION_SETTINGS: "points settings",
  IMPORT_JOB: "import",
  INBOUND_WEBHOOK_EVENT: "lead capture delivery",
  INBOUND_WEBHOOK_SECRET: "lead capture secret",
  INTEGRATION_SETTING: "integration",
  LEAD_CONTACT_FLAGS: "do-not-contact choices",
  LEAD_LIST: "list",
  MANUAL_COMMUNICATION: "message",
  MARKETING_CAMPAIGN: "campaign",
  MARKETING_COST_ENTRY: "marketing cost",
  MARKETING_FATIGUE_SETTINGS: "frequency limits",
  MARKETING_JOURNEY: "journey",
  MARKETING_JOURNEY_VERSION: "journey version",
  MARKETPLACE_APP: "marketplace app",
  MCP_ACCESS: "AI app access",
  MCP_ACTIVITY: "AI app activity",
  MCP_AGENT: "AI agent",
  MCP_CONNECTION: "AI app",
  MCP_PROMPT: "AI app prompt",
  MCP_SETTINGS: "AI app settings",
  NBA_RECOMMENDATION: "recommended action",
  NBA_RULE: "recommended action rule",
  NBA_STRATEGY: "recommended actions plan",
  NEXT_BEST_ACTION_RULE: "recommended action rule",
  PARTNER_LOGIN: "partner sign-in",
  PARTNER_PROFILE: "partner",
  RECORD_SCORE: "score",
  REPORT_ANNOTATION: "report note",
  SAVED_VIEW: "view",
  SCORING: "scores",
  SCORING_MODEL_VERSION: "scoring model",
  SECURITY_POLICY: "sign-in rules",
  SENDER_IDENTITY: "message sender",
  TELEPHONY_CALL_LOG: "call",
  TELEPHONY_CALL_QUEUE: "queued call",
  TELEPHONY_CALL_UPDATE_TOKEN: "phone system token",
  TELEPHONY_RECORDING: "call recording",
  TELEPHONY_TEST_CALL: "test call",
  TELEPHONY_WEBHOOK_SECRET: "phone system secret",
  TENANT: "workspace",
  TENANT_APP_INSTALL: "app",
  TENANT_APP_INSTALL_RECORD_SCOPE: "app record access",
  TENANT_APP_SECRET: "app secret",
  TENANT_BRANDING: "workspace branding",
  USER_BADGE: "badge",
  USER_PERMISSIONS: "user permissions",
  VOICE_BOT_NUMBER: "voice bot number",
  WHATSAPP_CONNECTION: "WhatsApp connection",
  WHATSAPP_MESSAGE: "WhatsApp message",
  WHATSAPP_TEMPLATE: "WhatsApp template",
};

function lowerFirst(text: string) {
  // Keep "API key" and "SMS delivery" as they are.
  return /^[A-Z]{2}/.test(text) ? text : text.charAt(0).toLowerCase() + text.slice(1);
}

/** The record type inside a sentence: "lead", "email domain". */
export function auditNoun(entityType: string): string {
  const key = auditTypeKey(entityType);
  return NOUNS[key] ?? lowerFirst(humanizeEnum(key));
}

/** The record type on its own, for a pick list or a column: "Lead", "Email domain". */
export function auditTypeLabel(entityType: string): string {
  const noun = auditNoun(entityType);
  return noun.charAt(0).toUpperCase() + noun.slice(1);
}

const VERBS: Record<string, string> = {
  ACTIVATE: "turned on",
  ADDED: "added",
  APPROVE: "approved",
  APPROVED: "approved",
  ARCHIVE: "archived",
  ARCHIVED: "archived",
  ASSIGN: "assigned",
  BLOCK: "blocked",
  BULK_UNDO: "undid the bulk change of",
  BULK_UPDATE: "changed in bulk",
  CANCEL: "cancelled",
  CANCELLED: "cancelled",
  CLAIM: "claimed",
  CLEAR_OVERRIDE: "removed the manual value of",
  CLONED: "copied",
  CONNECT: "connected",
  CONNECTED: "connected",
  CREATE: "created",
  CREATED: "created",
  DEACTIVATE: "turned off",
  DECRYPT_USE: "used",
  DELETE: "deleted",
  DELETED: "deleted",
  DEPRECATE: "marked as outdated",
  DISCONNECT: "disconnected",
  DOWNLOAD: "downloaded",
  DRAFT_UPDATED: "edited the draft of",
  EXECUTE: "ran",
  EXPIRED: "expired",
  EXPORT: "exported",
  HANDOVER: "handed over the records of",
  HOLD: "put on hold",
  INSTALL: "installed",
  MERGE: "merged",
  MOVED: "moved",
  OVERRIDE: "set by hand",
  PLAY: "played",
  PUBLISH: "published",
  RECOMPUTE: "worked out again",
  REINSTATE: "restored",
  REJECT: "rejected",
  REJECTED: "rejected",
  RELEASE: "released",
  REMOVED: "removed",
  RENAMED: "renamed",
  REQUEST_INSTALL: "asked to install",
  REQUEST_PUBLISH: "asked to publish",
  PURGE: "deleted for good",
  RESTORE: "restored",
  RESTORED: "restored",
  REVEAL: "viewed",
  REVIEW: "reviewed",
  REVOKE: "revoked",
  REVOKED: "revoked",
  ROTATE: "replaced",
  ROTATE_KEY: "replaced the key of",
  ROTATE_SECRET: "replaced the secret of",
  ROTATE_SIGNING_SECRET: "replaced the signing secret of",
  SEND: "sent",
  SKIP: "skipped",
  SUPPRESSED: "suppressed",
  SUSPEND: "suspended",
  UNDEPRECATE: "marked as current",
  UNDO: "undid",
  UNINSTALL: "removed",
  UNMERGE: "undid the merge of",
  UPDATE: "changed",
  UPDATED: "changed",
  UPDATE_SETTINGS: "changed the settings of",
  VERSION_CREATED: "saved a new version of",
  VIEWED: "viewed",
};

// Actions that already say the whole thing; the record's name (a person, usually) follows after "for".
const EVENTS: Record<string, string> = {
  COMMUNICATION_DOMAIN_DKIM_RESTARTED: "restarted the email domain check",
  COMMUNICATION_NOTIFICATION_SETTINGS_UPDATED: "changed the email alerts",
  COMM_CAMPAIGN_APPROVAL_DECIDED: "decided a campaign approval",
  COMM_CAMPAIGN_APPROVAL_INVALIDATED: "changed a campaign after approval, so it needs approval again",
  COMM_CAMPAIGN_APPROVAL_REQUESTED: "asked for campaign approval",
  COMM_CAMPAIGN_AUDIENCE_FROZEN: "fixed the campaign's recipients",
  COMM_CAMPAIGN_CREATED: "created the campaign",
  COMM_CAMPAIGN_RESEND_REQUESTED: "asked to send the campaign again",
  COMM_CAMPAIGN_RUN_CANCELLED: "cancelled the campaign's sending",
  COMM_CAMPAIGN_TRANSITION: "moved the campaign to a new status",
  COMM_CAMPAIGN_UPDATED: "changed the campaign",
  COMM_CAMPAIGN_VERSION_FROZEN: "locked the campaign's content",
  DECRYPT_FAILED: "couldn't open a stored credential",
  IMPERSONATE: "signed in as another user",
  IMPERSONATION_ENDED: "stopped acting as another user",
  IMPERSONATION_STARTED: "signed in as another user",
  LOGIN: "signed in",
  LOGIN_FAILED: "failed to sign in",
  ACCOUNT_LOCKED: "was locked out after too many wrong passwords",
  LOGOUT: "signed out",
  MFA_ADMIN_RESET: "reset two-factor sign-in",
  PASSWORD_RESET_TOKEN_ISSUED: "sent a password reset link",
  PERMISSION_CHANGE_REQUESTED: "asked to change permissions",
  APPROVE_PERMISSION_CHANGE: "approved a permission change",
  REJECT_PERMISSION_CHANGE: "rejected a permission change",
  PRIVILEGED_ACTION_APPROVED: "approved a sensitive admin change",
  PRIVILEGED_ACTION_REJECTED: "rejected a sensitive admin change",
  PRIVILEGED_ACTION_REQUESTED: "asked for a sensitive admin change",
  REQUIRED_PASSWORD_CHANGE_COMPLETED: "set a new password",
  RETENTION_ENFORCED: "removed old data under the retention rules",
  SECURITY_POLICY_NETWORKS_UPDATED: "changed the sign-in networks",
  SUSPICIOUS_LOGIN_NEW_IP: "signed in from a new network",
  TENANT_BRANDING_UPDATED: "changed the workspace branding",
  TENANT_DOMAIN_ADDED: "added a custom domain",
  TENANT_DOMAIN_CONNECTED: "connected a custom domain",
  TENANT_DOMAIN_DNS_CHECKED: "checked the custom domain's DNS",
  TENANT_DOMAIN_REMOVED: "removed a custom domain",
  USER_INVITATION_ACCEPTED: "accepted an invitation",
  USER_INVITATION_CREATED: "sent an invitation",
  USER_INVITATION_RESENT: "sent an invitation again",
  USER_INVITATION_REVOKED: "cancelled an invitation",
  USER_TEMPORARY_PASSWORD_SET: "set a temporary password",
  WHATSAPP_CONNECTION_HEALTH_CHANGED: "recorded a change in the health of the WhatsApp connection",
};

// "COMMUNICATION_TEMPLATE_RENAMED" on a COMMUNICATION_TEMPLATE is "RENAMED".
function shortAction(action: string, entityType: string): string {
  const prefix = `${auditTypeKey(entityType)}_`;
  const upper = action.toUpperCase();
  return upper.startsWith(prefix) ? upper.slice(prefix.length) : upper;
}

/** The action on its own, for the action pick list: "Created", "Signed in from a new network". */
export function auditActionLabel(action: string): string {
  const upper = action.toUpperCase();
  const text = EVENTS[upper] ?? VERBS[upper] ?? humanizeEnum(upper);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export type AuditSentence = {
  /** "created badge" or "signed in from a new network". */
  what: string;
  /** The record's own name, or "" when none is known. */
  name: string;
  /** Joins `what` and `name` ("" or "for"). */
  joiner: "" | "for";
};

/** What happened, in words. `{actor} {what} {joiner} {name}` reads as one sentence. */
export function auditSentence(row: AuditRow): AuditSentence {
  const upper = row.action.toUpperCase();
  const type = auditTypeKey(row.entityType);
  if (type === "COMMAND") return { what: "used the command", name: humanizeEnum(row.entityId), joiner: "" };
  const ownName = row.recordName?.trim() || "";
  const event = EVENTS[upper];
  if (event) return { what: event, name: ownName || row.leadName || "", joiner: ownName || row.leadName ? "for" : "" };
  const verb = VERBS[shortAction(upper, type)] ?? VERBS[upper];
  const noun = auditNoun(type);
  const what = verb ? `${verb} ${noun}` : `did “${humanizeEnum(upper)}” on ${noun}`;
  if (ownName) return { what, name: ownName, joiner: "" };
  return { what, name: row.leadName || "", joiner: row.leadName ? "for" : "" };
}

export function auditSentenceText(actor: string, row: AuditRow): string {
  const { what, joiner, name } = auditSentence(row);
  return [actor, what, joiner, name].filter(Boolean).join(" ");
}

// Records with their own page. Everything else that has a Settings page opens that page.
const RECORD_PAGES: Record<string, (id: string) => string> = {
  LEAD: (id) => `/dashboard/leads/${id}`,
  OPPORTUNITY: (id) => `/dashboard/opportunities/${id}`,
  CASE: (id) => `/dashboard/cases/${id}`,
  APPLICATION: (id) => `/dashboard/applications/${id}`,
  TASK: (id) => `/dashboard/tasks?taskId=${id}`,
  FORM: (id) => `/dashboard/forms/${id}`,
  LEAD_LIST: (id) => `/dashboard/lists/${id}`,
  AUTOMATION: (id) => `/dashboard/automations-v2/${id}`,
  VOICE_BOT: (id) => `/dashboard/voice-bots/${id}`,
  COMMUNICATION_TEMPLATE: (id) => `/dashboard/communications/templates/${id}`,
};

const SETTINGS = "/dashboard/settings";
const ADMIN_PAGES: Record<string, string> = {
  API_KEY: `${SETTINGS}/security/api-keys`,
  ACTIVITY_TYPE: `${SETTINGS}/data/activity-types`,
  ASSIGNMENT_RULE: `${SETTINGS}/automation/assignment-rules`,
  BADGE: `${SETTINGS}/rewards/gamification`,
  CALL_CAMPAIGN: `${SETTINGS}/calling/campaigns`,
  CALL_SCRIPT: `${SETTINGS}/calling/scripts`,
  COMMISSION_RULE: `${SETTINGS}/rewards/commission-rules`,
  COMMUNICATION_DOMAIN: "/dashboard/communications/domains",
  COMMUNICATION_ROUTING_RULE: `${SETTINGS}/messaging/email-routing`,
  DISPOSITION_FIELD: `${SETTINGS}/calling/outcomes`,
  DISPOSITION_GROUP: `${SETTINGS}/calling/outcomes`,
  DISPOSITION_OUTCOME: `${SETTINGS}/calling/outcomes`,
  DISTRIBUTION_RULE_SET: `${SETTINGS}/automation/assignment-rules`,
  DUPLICATE_RULE: `${SETTINGS}/data/duplicates`,
  GAMIFICATION_RULE: `${SETTINGS}/rewards/gamification`,
  LEAD_SCORING_RULE: `${SETTINGS}/automation/lead-scoring`,
  MCP_ACCESS: `${SETTINGS}/integrations/ai-apps`,
  MCP_ACTIVITY: `${SETTINGS}/integrations/ai-apps?section=activity`,
  MCP_AGENT: `${SETTINGS}/integrations/ai-apps?section=agents`,
  MCP_CONNECTION: `${SETTINGS}/integrations/ai-apps?section=connections`,
  MCP_PROMPT: `${SETTINGS}/integrations/ai-apps?section=prompts`,
  MCP_SETTINGS: `${SETTINGS}/integrations/ai-apps?section=settings`,
  NBA_RULE: `${SETTINGS}/automation/recommended-actions`,
  NEXT_BEST_ACTION_RULE: `${SETTINGS}/automation/recommended-actions`,
  PRIVACY_REQUEST: `${SETTINGS}/security/privacy-requests`,
  ROLE: `${SETTINGS}/access/roles`,
  SECURITY_POLICY: `${SETTINGS}/security/networks`,
  SENDER_IDENTITY: "/dashboard/communications/senders",
  TEAM: `${SETTINGS}/access/teams`,
  TENANT_BRANDING: `${SETTINGS}/workspace/branding`,
  USER: `${SETTINGS}/access/users`,
  USER_PERMISSIONS: `${SETTINGS}/access/users`,
  WHATSAPP_CONNECTION: `${SETTINGS}/messaging/whatsapp`,
  WHATSAPP_TEMPLATE: `${SETTINGS}/messaging/whatsapp`,
};

/**
 * Where the entry's record opens, or null: a deleted record has no page, and Settings pages are for
 * admins. The page itself still checks that this person may open the record.
 */
export function auditHref(row: AuditRow, viewer: { isAdmin: boolean }): string | null {
  const type = auditTypeKey(row.entityType);
  const deleted = ["DELETE", "DELETED", "PURGE"].includes(shortAction(row.action, type));
  const page = RECORD_PAGES[type];
  if (page) return deleted ? null : page(encodeURIComponent(row.entityId));
  // An activity, note or call has no page of its own: its lead does.
  if (row.leadId) return RECORD_PAGES.LEAD(encodeURIComponent(row.leadId));
  return viewer.isAdmin ? ADMIN_PAGES[type] ?? null : null;
}

/** The change as field rows (label, before, after), for the detail view. */
export function auditFieldChanges(changes: { before?: unknown; after?: unknown; diff?: unknown } | null | undefined): Array<{ field: string; label: string; before: string; after: string }> {
  const object = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
  const diff = object(changes?.diff);
  const pairs = Object.entries(diff).filter(([, value]) => value && typeof value === "object" && !Array.isArray(value) && ("before" in (value as object) || "after" in (value as object))) as Array<[string, { before?: unknown; after?: unknown }]>;
  const before = object(changes?.before);
  const after = object(changes?.after);
  const rows = pairs.length
    ? pairs.map(([field, value]) => ({ field, before: value.before, after: value.after }))
    : [...new Set([...Object.keys(before), ...Object.keys(after)])].map((field) => ({ field, before: before[field], after: after[field] }));
  return rows
    .filter((row) => !HIDDEN_FIELDS.has(row.field) && JSON.stringify(row.before ?? null) !== JSON.stringify(row.after ?? null))
    .map((row) => ({ field: row.field, label: fieldLabel(row.field), before: plainValue(row.before), after: plainValue(row.after) }));
}

const HIDDEN_FIELDS = new Set(["id", "tenantId", "createdAt", "updatedAt", "deletedAt", "deletedBy", "createdBy", "updatedBy", "hash", "objectId"]);

/** "ownerId" -> "Owner", "conversionProbability" -> "Conversion probability". */
export function fieldLabel(field: string): string {
  const words = field.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/_?(id|ids)$/i, "") || field;
  return humanizeEnum(words.toUpperCase());
}

function plainValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.every((item) => typeof item !== "object") ? value.join(", ") || "—" : `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const name = record.name ?? record.title ?? record.label;
    return typeof name === "string" && name ? name : JSON.stringify(value);
  }
  return String(value);
}
