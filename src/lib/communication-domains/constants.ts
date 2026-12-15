// P2 domain setup: the WP-A subset (P2_PLAN §6, §7.3) and the fixed AWS facts the slice uses.
//
// Feature key: COMMUNICATIONS_EMAIL_DOMAINS. Unlike the module catalog ("missing means enabled",
// audit F13), this key is MISSING MEANS DISABLED: it lives in "CommunicationDomainSettings"
// (migration 0173), whose absent row or default row is off. Only a Super Admin changes it (Q4).
//
// Action: communication.domain.manage. The codebase has no per-action permission registry (role
// permissions are module levels, src/lib/module-access.ts), so the action maps onto the existing
// permission name for workspace administration: Tenant Admin (requireTenantAdmin), as decided in Q4.
export const COMMUNICATIONS_EMAIL_DOMAINS_FEATURE = "COMMUNICATIONS_EMAIL_DOMAINS" as const;
export const COMMUNICATION_DOMAIN_MANAGE_ACTION = "communication.domain.manage" as const;
export const COMMUNICATION_DOMAIN_ACTIONS = {
  [COMMUNICATION_DOMAIN_MANAGE_ACTION]: { requires: "TENANT_ADMIN", feature: COMMUNICATIONS_EMAIL_DOMAINS_FEATURE },
} as const;

/** AWS account and region of the SES tenants (P0-35, P1 Q1; P1 ledger AWS facts). Not secret. */
export const COMM_SES_ACCOUNT_ID = "433464105528";
export const COMM_SES_REGION = "ap-south-1";

export const MAX_DOMAIN_LIMIT = 50;
/** Owner input I2 (2026-12-13): 3 domains per workspace unless the Super Admin changes it. */
export const DEFAULT_DOMAIN_LIMIT = 3;

/** Audit actions ("AuditLog" for the workspace, "PlatformAuditLog" for the Super Admin switch). */
export const DOMAIN_AUDIT = {
  ADDED: "COMMUNICATION_DOMAIN_ADDED",
  RECHECKED: "COMMUNICATION_DOMAIN_RECHECKED",
  REMOVAL_REQUESTED: "COMMUNICATION_DOMAIN_REMOVAL_REQUESTED",
  /** A Tenant Admin's "Check again" queued a DKIM verification restart (14 Dec 2026, G-W6). */
  DKIM_RESTART_REQUESTED: "COMMUNICATION_DOMAIN_DKIM_RESTART_REQUESTED",
  /** A Tenant Admin's "Retry setup" on a domain whose setup failed (15 Dec 2026). */
  SETUP_RETRIED: "COMMUNICATION_DOMAIN_SETUP_RETRIED",
  SETTINGS_CHANGED: "COMMUNICATION_EMAIL_DOMAINS_CHANGED",
} as const;
