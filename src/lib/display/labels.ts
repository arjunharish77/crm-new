import { humanizeEnum, statusLabel } from "@/lib/display/status";

// The shared list of plain labels for stored codes on Settings and Super Admin pages (UI review
// 23 Dec 2026, S6): events, audiences, rate-limit types, platform audit entries. A page shows one of
// these, never the stored code. An unknown code still gets a readable label.

function lookup(map: Record<string, string>, value: unknown): string {
  const key = String(value ?? "").trim().toUpperCase().replace(/[\s.-]+/g, "_");
  return map[key] ?? (humanizeEnum(String(value ?? "").replace(/\./g, "_")) || "—");
}

const EVENTS: Record<string, string> = {
  LEAD_CREATED: "Lead created",
  LEAD_UPDATED: "Lead changed",
  OPPORTUNITY_CREATED: "Opportunity created",
  OPPORTUNITY_UPDATED: "Opportunity changed",
  STAGE_CHANGED: "Stage changed",
  ACTIVITY_CREATED: "Activity logged",
  ACTIVITY_UPDATED: "Activity changed",
};
/** What sets something off: "Stage changed", not `STAGE_CHANGED`. */
export const eventLabel = (value: unknown) => lookup(EVENTS, value);

const AUDIENCES: Record<string, string> = { ALL: "Everyone", INTERNAL: "Staff only", PARTNER: "Partners only" };
export const audienceLabel = (value: unknown) => lookup(AUDIENCES, value);

const RATE_LIMITS: Record<string, string> = {
  GENERAL_USER: "General use, one person",
  GENERAL_TENANT: "General use, whole workspace",
  EXPORT: "Exports",
  WEBHOOK: "Webhook deliveries",
  AUTOMATION: "Automation runs",
};
/** Which limit was reached (Super Admin > Rate limits). */
export const rateLimitLabel = (value: unknown) => lookup(RATE_LIMITS, value);

const STATUSES: Record<string, string> = {
  APPLIED: "Applied",
  EXECUTED: "Done",
  ERROR: "Error",
  OK: "Working",
  PROMOTED: "In use",
  RETIRED: "Retired",
  SUCCESS: "Successful",
  SUCCEEDED: "Done",
  DENIED: "Refused",
  RINGING: "Ringing",
};
/** Any other stored status in words. */
export function plainStatus(value: unknown): string {
  const key = String(value ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  return STATUSES[key] ?? statusLabel("lifecycle", value);
}

const CHANNELS: Record<string, string> = {
  EMAIL: "Email",
  SMS: "SMS",
  WHATSAPP: "WhatsApp",
  PHONE: "Phone",
  WEB: "Web",
  HTTP: "On the website",
  CLI: "Command line",
  JOB: "Background job",
  SETUP: "First-time setup",
  SQL: "Directly in the database",
};
export const channelLabel = (value: unknown) => lookup(CHANNELS, value);

// The platform audit trail: every action the writer accepts (PLATFORM_AUDIT_ACTIONS in
// lib/server/platform-audit.ts; a test keeps the two lists the same).
export const PLATFORM_ACTION_LABELS: Record<string, string> = {
  PLATFORM_PASSWORD_CHANGED: "Password changed",
  PLATFORM_PASSWORD_EXPIRED_CHANGED: "Expired password changed",
  PLATFORM_PASSWORD_RESET: "Password reset",
  PLATFORM_PASSWORD_RESET_REQUESTED: "Password reset requested",
  PLATFORM_SIGN_IN: "Signed in",
  PLATFORM_SIGN_IN_FAILED: "Sign-in failed",
  PLATFORM_ACCOUNT_LOCKED: "Account locked after wrong passwords",
  PLATFORM_SIGN_IN_UNKNOWN_EMAIL: "Sign-in failed: no account has this email",
  PLATFORM_SUSPICIOUS_SIGN_IN: "Signed in from a new network",
  PLATFORM_MFA_ENROLLED: "Two-factor sign-in turned on",
  PLATFORM_MFA_DISABLED: "Two-factor sign-in turned off",
  PLATFORM_MFA_VERIFIED: "Two-factor code accepted",
  PLATFORM_MFA_VERIFIED_WITH_BACKUP_CODE: "Two-factor backup code used",
  PLATFORM_MFA_VERIFICATION_FAILED: "Two-factor code refused",
  PLATFORM_MFA_CODE_REPLAYED: "Two-factor code used twice",
  PLATFORM_MFA_BACKUP_CODES_REGENERATED: "New two-factor backup codes made",
  PLATFORM_PASSWORD_CHECK_FAILED: "Wrong current password",
  PLATFORM_CODE_CHECK_FAILED: "Wrong two-factor code in a session",
  PLATFORM_CHECKS_STOPPED: "Too many wrong passwords or codes in a session",
  PLATFORM_BOOTSTRAP_COMPLETED: "First Super Admin set up",
  PLATFORM_ADMIN_MEMBERSHIP_CHANGED: "Super Admin access changed",
  TENANT_CREATED: "Workspace created",
  TENANT_SUSPENDED: "Workspace suspended",
  TENANT_REACTIVATED: "Workspace unsuspended",
  TENANT_MODULE_CHANGED: "Workspace module changed",
  TENANT_FEATURE_FLAGS_CHANGED: "Workspace features changed",
  MODULE_ACCESS_DECIDED: "Module request decided",
  MODULE_EMERGENCY_TENANT_SUSPENDED: "Module paused for a workspace",
  MODULE_EMERGENCY_TENANT_RESTORED: "Module restored for a workspace",
  IMPERSONATION_STARTED: "Signed in as someone else",
  IMPERSONATION_ENDED: "Stopped acting as someone else",
  IMPERSONATION_REVIEWED: "Impersonation reviewed",
  USER_INVITATION_RESENT_BY_PLATFORM: "Invitation sent again",
  USER_TWO_FACTOR_RESET_BY_PLATFORM: "Two-factor sign-in reset",
  USER_UNLOCKED_BY_PLATFORM: "Account unlocked",
  SIGN_IN_NETWORKS_CHANGED: "Sign-in networks changed",
  SECURITY_POLICY_CHANGED: "Security policy changed",
  TENANT_USAGE_LIMITS_CHANGED: "Workspace limits changed",
  COMMUNICATION_EMAIL_DOMAINS_CHANGED: "Email domain access changed",
  COMMUNICATION_DOMAIN_DKIM_RESTARTED: "Email domain check restarted",
  COMMUNICATION_CREDIT_ACCOUNT_CHANGED: "Email credit account changed",
  COMMUNICATION_CREDIT_GRANTED: "Email credits added",
  COMMUNICATION_CREDIT_ADJUSTED: "Email credits corrected",
  COMMUNICATION_CREDIT_SETTLEMENT_RECORDED: "Email credit payment recorded",
  COMMUNICATION_PRICE_VERSION_CREATED: "Email price set",
  RETENTION_POLICY_CHANGED: "Data retention changed",
  TENANT_ENVIRONMENT_CHANGED: "Workspace environment changed",
  TENANT_MAINTENANCE_BANNER_CHANGED: "Maintenance banner changed",
  TENANT_BRANDING_CHANGED: "Workspace branding or domain changed",
  DEMO_DATA_SEEDED: "Demo data added",
  DEMO_DATA_RESET: "Demo data reset",
  PLATFORM_SECURITY_SETTINGS_CHANGED: "Platform security settings changed",
  MODULE_BUNDLE_SAVED: "Module bundle saved",
  MODULE_EMERGENCY_STARTED: "Module stopped for everyone",
  MODULE_EMERGENCY_LIFTED: "Module stop lifted",
  MODULE_EMERGENCY_COMMAND_COMPLETED: "Module stop finished",
  RETENTION_ENFORCED: "Old data removed",
  PRIVILEGED_ACTION_REQUESTED: "Approval requested",
  PRIVILEGED_ACTION_APPROVED: "Approval given",
  PRIVILEGED_ACTION_REJECTED: "Approval rejected",
  MARKETPLACE_PLATFORM_PERMISSIONS_APPROVED: "App permissions approved",
  MARKETPLACE_PLATFORM_PERMISSIONS_REJECTED: "App permissions rejected",
  MARKETPLACE_APP_SUSPENDED: "App suspended",
  MARKETPLACE_APP_SECRET_ROTATED: "App secret replaced",
  MARKETPLACE_VERSION_APPROVED: "App version approved",
  MARKETPLACE_VERSION_REJECTED: "App version rejected",
  MARKETPLACE_APP_UNPUBLISHED: "App unpublished",
  MARKETPLACE_APP_TRUST_LEVEL_SET: "App trust level set",
  MARKETPLACE_APP_TENANT_BLOCKED: "App blocked for a workspace",
  MARKETPLACE_APP_TENANT_UNBLOCKED: "App unblocked for a workspace",
  SECRET_KEYRING_LOADED: "Encryption keys loaded",
  SECRET_KEY_CHECK_CREATED: "Encryption key check created",
  SECRET_KEY_CHECK_FAILED: "Encryption key check failed",
  SECRET_KEY_CHECK_REPLACED: "Encryption key check replaced",
  SECRET_KEY_CHECK_RETIRED: "Encryption key check retired",
  SECRET_DECRYPT_FAILED: "Stored credential couldn't be opened",
  SECRET_REWRAP_STARTED: "Credential re-encryption started",
  SECRET_REWRAP_FINISHED: "Credential re-encryption finished",
  PLATFORM_EMAIL_SUPPRESSION_ADDED: "Email address suppressed automatically",
  PLATFORM_EMAIL_ROUTE_CHANGED: "Platform email route changed",
  PLATFORM_EMAIL_CANARY_USER_ADDED: "Trial user added for platform email",
  PLATFORM_EMAIL_CANARY_USER_REMOVED: "Trial user removed from platform email",
  PLATFORM_EMAIL_INTENTS_CANCELLED: "Queued platform emails cancelled",
  PLATFORM_EMAIL_SUPPRESSION_MANUAL_ADDED: "Email address suppressed by hand",
  PLATFORM_EMAIL_SUPPRESSION_REVOKED: "Email suppression lifted",
  PLATFORM_EMAIL_SUPPRESSION_REVEALED: "Suppressed address viewed",
  PLATFORM_EMAIL_INTENT_TREATED_AS_SENT: "Platform email marked as sent",
  PLATFORM_EMAIL_INTENT_TREATED_AS_FAILED: "Platform email marked as failed",
  PLATFORM_EMAIL_INTENT_FLAG_CLEARED: "Platform email check cleared",
  COMMUNICATION_EMERGENCY_STOP_STARTED: "All workspace messages stopped",
  COMMUNICATION_EMERGENCY_STOP_LIFTED: "Workspace messages allowed again",
  COMMUNICATION_EMAIL_ROUTING_CHANGED: "Workspace email route changed",
  COMMUNICATION_EMAIL_ROUTING_BLOCKED: "Old email route blocked",
  COMMUNICATION_REPUTATION_RESTORED: "Workspace sending restored",
  COMMUNICATION_REPUTATION_PAUSED: "Workspace sending paused",
  COMMUNICATION_REPUTATION_RESTRICTED: "Workspace marketing paused",
  COMMUNICATION_REPUTATION_WARMUP_CHANGED: "Email warm-up changed",
  COMMUNICATION_REPUTATION_SETTINGS_CHANGED: "Email reputation limits changed",
  JOB_QUEUE_PAUSED: "Job queue paused",
  JOB_QUEUE_RESUMED: "Job queue resumed",
  MCP_STOPPED: "AI apps stopped everywhere",
  MCP_RESUMED: "AI apps started again",
  MCP_APP_ADDED: "AI app added",
  MCP_APP_CHANGED: "AI app changed",
  MCP_LIMIT_CEILINGS_CHANGED: "AI app limits changed",
  HELP_CENTRE_SHOWN: "Help centre shown",
  HELP_CENTRE_HIDDEN: "Help centre hidden",
};
export const platformActionLabel = (value: unknown) => lookup(PLATFORM_ACTION_LABELS, value);

/** "1 workspace", "2 workspaces". */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-IN")} ${count === 1 ? one : many}`;
}
