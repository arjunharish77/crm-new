import { redactForLog } from "@/lib/log-redaction";
import { randomUUID } from "crypto";
import { isIP } from "node:net";
import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import { queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { getTenantContext } from "@/lib/db/tenant-context";
import { assertCommitted } from "@/lib/db/transaction-safety";

// B21: the platform-wide audit trail ("PlatformAuditLog", migration 0169). Platform admins
// usually have no workspace, so the tenant-only "AuditLog" could never hold their actions. One
// writer, joining the caller's own transaction: a failed audit rolls the action back. The table is
// append-only in the database; this module only adds rows. Design and limits:
// docs/communications-phase-0/B21_PLATFORM_AUDIT_DESIGN.md and B21_PLATFORM_AUDIT_CONTRACT.md.

export type PlatformAuditActor =
  | { kind: "PLATFORM_ADMIN"; userId: string }
  | { kind: "USER"; userId: string }
  | { kind: "ANONYMOUS" }
  | { kind: "SYSTEM"; job: string }
  | { kind: "BOOTSTRAP"; userId: string };
export type PlatformAuditChannel = "HTTP" | "CLI" | "JOB" | "SETUP" | "SQL";
export type PlatformAuditOutcome = "SUCCEEDED" | "DENIED" | "FAILED";
type ActorKind = PlatformAuditActor["kind"];
type Snapshot = Record<string, unknown> | null | undefined;

export type PlatformAuditEntry = {
  actor: PlatformAuditActor;
  action: string;
  target: { type: string; id?: string | null; tenantId?: string | null };
  before?: Snapshot;
  after?: Snapshot;
  reason?: string | null;
  outcome?: PlatformAuditOutcome;
  channel: PlatformAuditChannel;
  requestId?: string | null;
  sourceIp?: string | null;
  metadata?: Snapshot;
};

type Rule = {
  actors: readonly ActorKind[];
  /** A reason must be given (routes check first and answer 400). */
  reason?: boolean;
  tenant: "required" | "forbidden" | "optional";
  /** May be written on a client scoped to the target workspace (app.tenant_id = target). */
  tenantClient?: boolean;
  /** The only before/after fields kept. Everything else is dropped. */
  fields: readonly string[];
};

const ADMIN = ["PLATFORM_ADMIN"] as const;
const SELF = ["USER"] as const;
const SECURITY_POLICY_FIELDS = [
  "minPasswordLength", "requireUppercase", "requireLowercase", "requireNumbers", "requireSpecialChars",
  "passwordExpiryDays", "preventPasswordReuse", "sessionTimeoutMinutes", "maxConcurrentSessions",
  "enforceSessionTimeout", "maxLoginAttempts", "lockoutDurationMinutes", "mfaEnforcementMode", "mfaEnforcedSince",
  "mfaGracePeriodDays", "privilegedActionApprovalRequired", "reassignmentApprovalRequired", "reassignmentLimitCount",
  "reassignmentLimitWindowDays",
] as const;
const FEATURE_FLAG_FIELDS = [
  "opportunityEnabled", "automationEnabled", "salesGroupsEnabled", "formBuilderEnabled", "advancedReporting",
  "apiAccessEnabled", "payoutsEnabled", "gamificationEnabled",
] as const;
const RETENTION_FIELDS = [
  "leadRetentionDays", "opportunityRetentionDays", "activityRetentionDays", "auditLogRetentionDays",
  "deletedRecordsRetentionDays", "marketplaceAppLogRetentionDays",
] as const;
const USAGE_LIMIT_FIELDS = ["maxActiveUsers", "maxPartnerLogins", "maxStorageMb", "maxMonthlyMessages"] as const;
const NETWORK_FIELDS = ["enforceIpRestrictions", "allowedIpRanges", "blockedIpRanges", "ipRestrictionsApplyToPartners"] as const;
const MCP_APP_FIELDS = ["name", "clientId", "clientIdRule", "redirectUris", "loopback", "addressRanges", "isActive"] as const;
const authEvent = (actors: readonly ActorKind[] = SELF): Rule => ({ actors, tenant: "forbidden", fields: [] });
const tenantAdmin = (fields: readonly string[], reason = false): Rule => ({ actors: ADMIN, tenant: "required", tenantClient: true, reason, fields });
const marketplace: Rule = { actors: ADMIN, tenant: "optional", fields: ["status", "trustLevel", "grantedPermissions", "versionStatus", "blockedTenantId"] };

/** Every action the writer accepts. A new action needs an entry here, not a migration. */
export const PLATFORM_AUDIT_ACTIONS: Readonly<Record<string, Rule>> = {
  // Authentication of platform (no-workspace) accounts.
  PLATFORM_PASSWORD_CHANGED: authEvent(),
  PLATFORM_PASSWORD_EXPIRED_CHANGED: authEvent(),
  PLATFORM_PASSWORD_RESET: authEvent(),
  PLATFORM_PASSWORD_RESET_REQUESTED: authEvent(["ANONYMOUS"]),
  PLATFORM_SIGN_IN: authEvent(),
  PLATFORM_SIGN_IN_FAILED: authEvent(["ANONYMOUS"]),
  // Owner decision 10 (25 Dec 2026), written by sign-in-audit.ts: a platform account locked after too many
  // wrong passwords, and a sign-in with an email no account has (the email typed is in metadata; it
  // belongs to no workspace, so it is never in a workspace's audit log).
  PLATFORM_ACCOUNT_LOCKED: authEvent(["ANONYMOUS"]),
  PLATFORM_SIGN_IN_UNKNOWN_EMAIL: authEvent(["ANONYMOUS"]),
  PLATFORM_SUSPICIOUS_SIGN_IN: authEvent(),
  PLATFORM_MFA_ENROLLED: authEvent(),
  PLATFORM_MFA_DISABLED: authEvent(),
  PLATFORM_MFA_VERIFIED: authEvent(),
  PLATFORM_MFA_VERIFIED_WITH_BACKUP_CODE: authEvent(),
  PLATFORM_MFA_VERIFICATION_FAILED: authEvent(),
  PLATFORM_MFA_CODE_REPLAYED: authEvent(),
  PLATFORM_MFA_BACKUP_CODES_REGENERATED: authEvent(),
  // A password or code asked for inside a session (session-checks.ts).
  PLATFORM_PASSWORD_CHECK_FAILED: authEvent(),
  PLATFORM_CODE_CHECK_FAILED: authEvent(),
  PLATFORM_CHECKS_STOPPED: authEvent(),
  PLATFORM_BOOTSTRAP_COMPLETED: { actors: ["BOOTSTRAP"], tenant: "forbidden", fields: ["roleId", "platformAdminId"] },
  // Written only by the PlatformAdmin database trigger; the writer refuses it.
  PLATFORM_ADMIN_MEMBERSHIP_CHANGED: { actors: [], tenant: "forbidden", fields: [] },
  // Platform admin actions on a workspace.
  TENANT_CREATED: { actors: ["PLATFORM_ADMIN", "SYSTEM"], tenant: "required", tenantClient: true, fields: ["name", "plan", "modules", "features", "limits", "adminUserId"] },
  TENANT_SUSPENDED: tenantAdmin(["status"], true),
  TENANT_REACTIVATED: tenantAdmin(["status"]),
  TENANT_MODULE_CHANGED: tenantAdmin(["moduleKey", "status", "trialEndsAt", "paused", "restored"]),
  TENANT_FEATURE_FLAGS_CHANGED: tenantAdmin([...FEATURE_FLAG_FIELDS, "modulesChanged"]),
  MODULE_ACCESS_DECIDED: tenantAdmin(["requestId", "moduleKey", "decision", "status", "trialEndsAt"]),
  MODULE_EMERGENCY_TENANT_SUSPENDED: tenantAdmin(["moduleKey", "modules", "pausedItems"], true),
  MODULE_EMERGENCY_TENANT_RESTORED: tenantAdmin(["moduleKey", "modules", "restoredItems"], true),
  IMPERSONATION_STARTED: tenantAdmin(["userId", "sessionId", "expiresAt"], true),
  IMPERSONATION_ENDED: tenantAdmin(["userId", "sessionId"]),
  IMPERSONATION_REVIEWED: { actors: ADMIN, tenant: "optional", tenantClient: true, fields: ["sessionId", "reviewedAt", "reviewNote"] },
  // Super Admin › People (platform-people-actions.ts): somebody let in again, always with a reason.
  USER_INVITATION_RESENT_BY_PLATFORM: tenantAdmin(["invitationId", "expiresAt"], true),
  USER_TWO_FACTOR_RESET_BY_PLATFORM: tenantAdmin(["twoFactor"], true),
  // Also for accounts without a workspace.
  USER_UNLOCKED_BY_PLATFORM: { actors: ADMIN, tenant: "optional", tenantClient: true, reason: true, fields: [] },
  SIGN_IN_NETWORKS_CHANGED: tenantAdmin(NETWORK_FIELDS),
  SECURITY_POLICY_CHANGED: { actors: ADMIN, tenant: "optional", tenantClient: true, fields: SECURITY_POLICY_FIELDS },
  TENANT_USAGE_LIMITS_CHANGED: tenantAdmin(USAGE_LIMIT_FIELDS),
  // Communications P2 domain setup (Q4): the per-workspace email-domain switch and limit.
  COMMUNICATION_EMAIL_DOMAINS_CHANGED: tenantAdmin(["enabled", "domainLimit"]),
  // DKIM verification restart by the provisioner (owner approval 14 Dec 2026, G-W6): state and DKIM
  // status before/after; domain, trigger (TENANT/SCHEDULED) and job id in metadata.
  COMMUNICATION_DOMAIN_DKIM_RESTARTED: { actors: ["SYSTEM"], tenant: "required", tenantClient: true, fields: ["state", "dkimStatus"] },
  // Communications P2 WP-I (comm-credit-admin.ts): manual credit settlement, always with a reason.
  COMMUNICATION_CREDIT_ACCOUNT_CHANGED: tenantAdmin(["currency", "includedQuotaPerPeriod", "postpaidEnabled", "postpaidCapCredits"], true),
  COMMUNICATION_CREDIT_GRANTED: tenantAdmin(["bucketId", "credits", "amountMinor", "currency", "expiresAt", "reference"], true),
  COMMUNICATION_CREDIT_ADJUSTED: tenantAdmin(["bucketId", "deltaCredits", "grantedCredits"], true),
  COMMUNICATION_CREDIT_SETTLEMENT_RECORDED: tenantAdmin(["amountMinor", "currency", "settlementKind", "reference"], true),
  COMMUNICATION_PRICE_VERSION_CREATED: { actors: ADMIN, tenant: "optional", tenantClient: true, reason: true, fields: ["priceVersionId", "currency", "unitPriceMinor", "unitCredits", "effectiveFrom", "label"] },
  RETENTION_POLICY_CHANGED: tenantAdmin(RETENTION_FIELDS),
  TENANT_ENVIRONMENT_CHANGED: tenantAdmin(["environment"]),
  TENANT_MAINTENANCE_BANNER_CHANGED: tenantAdmin(["maintenanceActive", "maintenanceMessage"]),
  TENANT_BRANDING_CHANGED: tenantAdmin(["displayName", "hasLogo", "hasIcon", "domain", "domainState"]),
  DEMO_DATA_SEEDED: tenantAdmin([]),
  DEMO_DATA_RESET: tenantAdmin([]),
  // Global platform state.
  PLATFORM_SECURITY_SETTINGS_CHANGED: { actors: ADMIN, tenant: "forbidden", fields: ["privilegedActionApprovalRequired"] },
  MODULE_BUNDLE_SAVED: { actors: ADMIN, tenant: "forbidden", fields: ["key", "name", "description", "modules", "sortOrder"] },
  MODULE_EMERGENCY_STARTED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["moduleKey", "tenantNotice"] },
  MODULE_EMERGENCY_LIFTED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["moduleKey", "closed"] },
  MODULE_EMERGENCY_COMMAND_COMPLETED: { actors: ADMIN, tenant: "forbidden", fields: [] },
  RETENTION_ENFORCED: { actors: ADMIN, tenant: "forbidden", fields: [] },
  // Super Admin › Failed jobs: one of the worker's queues paused or resumed (job-queue-pause.ts). The
  // queue's name is the target; a pause always has a reason.
  JOB_QUEUE_PAUSED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["paused", "heldJobs"] },
  JOB_QUEUE_RESUMED: { actors: ADMIN, tenant: "forbidden", fields: ["paused", "heldJobs"] },
  // Super Admin › AI apps (src/lib/server/mcp/platform.ts): the emergency switch, the approved apps and the
  // highest limits a workspace may set. Every one has a reason.
  MCP_STOPPED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["stopped"] },
  MCP_RESUMED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["stopped"] },
  MCP_APP_ADDED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: MCP_APP_FIELDS },
  MCP_APP_CHANGED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: MCP_APP_FIELDS },
  MCP_LIMIT_CEILINGS_CHANGED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["requestsPerMinute", "recordsPerDay", "changesPerDay", "bulkRecords"] },
  // Super Admin › Platform settings (platform-settings.ts).
  HELP_CENTRE_SHOWN: { actors: ADMIN, tenant: "forbidden", fields: ["helpCentreVisible"] },
  HELP_CENTRE_HIDDEN: { actors: ADMIN, tenant: "forbidden", fields: ["helpCentreVisible"] },
  // Platform-scoped approval requests (suspend, unsuspend, impersonation).
  PRIVILEGED_ACTION_REQUESTED: { actors: ADMIN, tenant: "optional", fields: ["actionType", "targetType", "targetId", "status"] },
  PRIVILEGED_ACTION_APPROVED: { actors: ADMIN, tenant: "optional", fields: ["actionType", "targetType", "targetId", "status"] },
  PRIVILEGED_ACTION_REJECTED: { actors: ADMIN, tenant: "optional", fields: ["actionType", "targetType", "targetId", "status"] },
  // Marketplace platform decisions.
  MARKETPLACE_PLATFORM_PERMISSIONS_APPROVED: marketplace,
  MARKETPLACE_PLATFORM_PERMISSIONS_REJECTED: marketplace,
  MARKETPLACE_APP_SUSPENDED: marketplace,
  MARKETPLACE_APP_SECRET_ROTATED: marketplace,
  MARKETPLACE_VERSION_APPROVED: marketplace,
  MARKETPLACE_VERSION_REJECTED: marketplace,
  MARKETPLACE_APP_UNPUBLISHED: marketplace,
  MARKETPLACE_APP_TRUST_LEVEL_SET: marketplace,
  MARKETPLACE_APP_TENANT_BLOCKED: marketplace,
  MARKETPLACE_APP_TENANT_UNBLOCKED: marketplace,
  // G5 credential storage (key ids, counts and purposes only; never key material or values).
  SECRET_KEYRING_LOADED: { actors: ["SYSTEM"], tenant: "forbidden", fields: [] },
  SECRET_KEY_CHECK_CREATED: { actors: ["SYSTEM"], tenant: "forbidden", fields: [] },
  SECRET_KEY_CHECK_FAILED: { actors: ["SYSTEM"], tenant: "forbidden", fields: [] },
  SECRET_KEY_CHECK_REPLACED: { actors: ["SYSTEM"], tenant: "forbidden", fields: [] },
  SECRET_KEY_CHECK_RETIRED: { actors: ["SYSTEM"], tenant: "forbidden", fields: [] },
  SECRET_DECRYPT_FAILED: { actors: ["SYSTEM"], tenant: "forbidden", fields: [] },
  SECRET_REWRAP_STARTED: { actors: ["SYSTEM"], tenant: "optional", fields: [] },
  SECRET_REWRAP_FINISHED: { actors: ["SYSTEM"], tenant: "optional", fields: [] },
  // Communications P1 WP-9: platform email suppression from a hard bounce/complaint (reason, domain
  // and ids in metadata; never the address).
  PLATFORM_EMAIL_SUPPRESSION_ADDED: { actors: ["SYSTEM"], tenant: "forbidden", fields: [] },
  // Communications P1-4.7 Super Admin console (platform-comm-console.ts). A reason is always
  // required; ids, counts, route names and domains only, never an address.
  PLATFORM_EMAIL_ROUTE_CHANGED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["systemEmailRoute"] },
  PLATFORM_EMAIL_CANARY_USER_ADDED: { actors: ADMIN, tenant: "optional", reason: true, fields: ["canaryUserIds"] },
  PLATFORM_EMAIL_CANARY_USER_REMOVED: { actors: ADMIN, tenant: "optional", reason: true, fields: ["canaryUserIds"] },
  PLATFORM_EMAIL_INTENTS_CANCELLED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: [] },
  PLATFORM_EMAIL_SUPPRESSION_MANUAL_ADDED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: [] },
  PLATFORM_EMAIL_SUPPRESSION_REVOKED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["revoked"] },
  PLATFORM_EMAIL_SUPPRESSION_REVEALED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: [] },
  PLATFORM_EMAIL_INTENT_TREATED_AS_SENT: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["status", "needsManualDecision", "errorCode"] },
  PLATFORM_EMAIL_INTENT_TREATED_AS_FAILED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["status", "needsManualDecision", "errorCode"] },
  PLATFORM_EMAIL_INTENT_FLAG_CLEARED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["status", "needsManualDecision", "errorCode"] },
  // Communications P2 WP-A (comm-gates.ts): the platform emergency stop for tenant communications.
  // Per-workspace Communications feature changes use TENANT_MODULE_CHANGED (module registry).
  COMMUNICATION_EMERGENCY_STOP_STARTED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["active", "version"] },
  COMMUNICATION_EMERGENCY_STOP_LIFTED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["active", "version"] },
  // Communications P2 WP-N (comm-email-routing.ts): a workspace's email route (LEGACY -> SES_CANARY -> SES,
  // emergency rollback), always with a reason; the daily job blocks the legacy email connector after the
  // 14-day rollback window (Q14). Counts and states only, never user ids or addresses.
  COMMUNICATION_EMAIL_ROUTING_CHANGED: tenantAdmin(["state", "canaryPercent", "canaryUserCount", "canarySources", "marketingPurposeKey", "sesSince", "legacyRollbackUntil", "version"], true),
  COMMUNICATION_EMAIL_ROUTING_BLOCKED: { actors: ["SYSTEM"], tenant: "required", tenantClient: true, fields: ["state", "legacyRollbackUntil", "blockedAt", "version"] },
  COMMUNICATION_REPUTATION_RESTORED: tenantAdmin(["scope", "scopeKey", "state", "observedState", "version"], true),
  COMMUNICATION_REPUTATION_PAUSED: tenantAdmin(["scope", "scopeKey", "state", "observedState", "version"], true),
  COMMUNICATION_REPUTATION_RESTRICTED: tenantAdmin(["scope", "scopeKey", "state", "observedState", "version"], true),
  COMMUNICATION_REPUTATION_WARMUP_CHANGED: tenantAdmin(["scope", "scopeKey", "warmupStage", "capOverride", "version"], true),
  COMMUNICATION_REPUTATION_SETTINGS_CHANGED: { actors: ADMIN, tenant: "forbidden", reason: true, fields: ["bounceWarnPpm", "bounceRestrictPpm", "bouncePausePpm", "complaintWarnPpm", "complaintRestrictPpm", "complaintPausePpm", "window7dMinAccepted", "window24hMinAccepted", "warmupBaseCap", "warmupHealthyDays", "warmupAccountSharePpm", "warmupMinAcceptedPerDay", "warmupMaxStage", "accountDailyQuota", "version"] },
};

/** Named CRM jobs allowed to write as SYSTEM (only for actions that list SYSTEM). */
export const PLATFORM_AUDIT_SYSTEM_JOBS: ReadonlySet<string> = new Set(["tenant-provisioning-script", "secret-keyring", "secret-access-monitor", "secret-rewrap", "communications-projection", "communications-email-routing", "communications-provisioner"]);

export const PLATFORM_AUDIT_SNAPSHOT_MAX_BYTES = 16 * 1024;
export const PLATFORM_AUDIT_METADATA_MAX_BYTES = 8 * 1024;
const ACTION_FORMAT = /^[A-Z][A-Z0-9_]{2,79}$/;
const TARGET_FORMAT = /^[A-Z][A-Z0-9_]{1,79}$/;

export class PlatformAuditError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "PlatformAuditError";
  }
}

// Backstop after the allowlist, applied at every depth of before/after/metadata: a field whose name
// looks like it carries a secret is dropped even if someone allowlists it by mistake. Policy
// settings such as "minPasswordLength" or "mfaEnforcementMode" describe rules, not secrets, so the
// patterns name secret-bearing fields precisely rather than every word containing "password".
const SECRET_NAME = [
  /password$/, /^password(hash)?$/, /hash$/, /token/, /secret/, /credential/, /authorization/, /cookie/, /sealed/,
  /signature/, /otp/, /backupcode/, /recoverycode/, /mfa(secret|code)/, /(api|private|signing|access|encryption|master|secret)key$/,
];

export function isSecretFieldName(name: string) {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SECRET_NAME.some(pattern => pattern.test(normalized));
}

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 200).map(item => scrub(item, depth + 1));
  if (value && typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !isSecretFieldName(key))
      .map(([key, item]) => [key, scrub(item, depth + 1)]));
  }
  if (typeof value === "string") return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  if (typeof value === "bigint") return value.toString();
  return value === undefined ? null : value;
}

/** Keeps only allowlisted top-level fields, then drops secret-looking names at every depth. */
export function redactPlatformAuditSnapshot(snapshot: Snapshot, fields: readonly string[]): Record<string, unknown> | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const kept = Object.fromEntries(fields.filter(field => Object.prototype.hasOwnProperty.call(snapshot, field)).map(field => [field, snapshot[field]]));
  const clean = scrub(kept) as Record<string, unknown>;
  return Object.keys(clean).length ? clean : null;
}

function capped(value: Record<string, unknown> | null, max: number) {
  if (value && Buffer.byteLength(JSON.stringify(value), "utf8") > max) throw new PlatformAuditError("PLATFORM_AUDIT_SNAPSHOT_TOO_LARGE");
  return value;
}

function cleanText(value: string | null | undefined, max: number) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, max) : null;
}

export type PreparedPlatformAuditRow = {
  rule: Rule;
  actorType: ActorKind;
  actorUserId: string | null;
  actorLabel: string | null;
  action: string;
  outcome: PlatformAuditOutcome;
  channel: PlatformAuditChannel;
  targetType: string;
  targetId: string | null;
  targetTenantId: string | null;
  reason: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  requestId: string | null;
  sourceIp: string | null;
};

/** Registry, redaction and size checks. Pure: no database access. */
export function preparePlatformAuditRow(entry: PlatformAuditEntry): PreparedPlatformAuditRow {
  const rule = Object.prototype.hasOwnProperty.call(PLATFORM_AUDIT_ACTIONS, entry.action) ? PLATFORM_AUDIT_ACTIONS[entry.action] : undefined;
  if (!rule || !ACTION_FORMAT.test(entry.action)) throw new PlatformAuditError("PLATFORM_AUDIT_ACTION_UNKNOWN");
  if (!rule.actors.includes(entry.actor?.kind)) throw new PlatformAuditError("PLATFORM_AUDIT_ACTOR_NOT_ALLOWED");
  if (!["HTTP", "CLI", "JOB", "SETUP", "SQL"].includes(entry.channel)) throw new PlatformAuditError("PLATFORM_AUDIT_CHANNEL_INVALID");
  const outcome = entry.outcome ?? "SUCCEEDED";
  if (!["SUCCEEDED", "DENIED", "FAILED"].includes(outcome)) throw new PlatformAuditError("PLATFORM_AUDIT_OUTCOME_INVALID");
  if (!entry.target || !TARGET_FORMAT.test(entry.target.type)) throw new PlatformAuditError("PLATFORM_AUDIT_TARGET_INVALID");
  const targetId = entry.target.id == null ? null : String(entry.target.id);
  const targetTenantId = entry.target.tenantId == null || entry.target.tenantId === "" ? null : String(entry.target.tenantId);
  if ((targetId && targetId.length > 200) || (targetTenantId && targetTenantId.length > 200)) throw new PlatformAuditError("PLATFORM_AUDIT_TARGET_INVALID");
  if (rule.tenant === "required" && !targetTenantId) throw new PlatformAuditError("PLATFORM_AUDIT_TENANT_REQUIRED");
  if (rule.tenant === "forbidden" && targetTenantId) throw new PlatformAuditError("PLATFORM_AUDIT_TENANT_FORBIDDEN");
  const reason = cleanText(entry.reason, 2000);
  if (rule.reason && !reason) throw new PlatformAuditError("PLATFORM_AUDIT_REASON_REQUIRED");
  const actor = entry.actor;
  const actorUserId = actor.kind === "PLATFORM_ADMIN" || actor.kind === "USER" || actor.kind === "BOOTSTRAP" ? actor.userId : null;
  if ((actor.kind === "PLATFORM_ADMIN" || actor.kind === "USER" || actor.kind === "BOOTSTRAP") && (!actorUserId || typeof actorUserId !== "string")) {
    throw new PlatformAuditError("FORBIDDEN");
  }
  if (actor.kind === "SYSTEM" && !PLATFORM_AUDIT_SYSTEM_JOBS.has(actor.job)) throw new PlatformAuditError("PLATFORM_AUDIT_ACTOR_NOT_ALLOWED");
  const ip = cleanText(entry.sourceIp, 64);
  return {
    rule,
    actorType: actor.kind,
    actorUserId,
    actorLabel: actor.kind === "SYSTEM" ? actor.job : null,
    action: entry.action,
    outcome,
    channel: entry.channel,
    targetType: entry.target.type,
    targetId,
    targetTenantId,
    reason,
    before: capped(redactPlatformAuditSnapshot(entry.before, rule.fields), PLATFORM_AUDIT_SNAPSHOT_MAX_BYTES),
    after: capped(redactPlatformAuditSnapshot(entry.after, rule.fields), PLATFORM_AUDIT_SNAPSHOT_MAX_BYTES),
    metadata: capped(entry.metadata ? scrub(entry.metadata) as Record<string, unknown> : null, PLATFORM_AUDIT_METADATA_MAX_BYTES),
    requestId: cleanText(entry.requestId ?? getTenantContext()?.requestId ?? null, 200),
    sourceIp: ip && isIP(ip) ? ip : null,
  };
}

// Clients opened by this module on the owner pool. The membership recheck reuses them, so an
// audited platform operation never needs a second owner connection (finite pools, B08/B09).
const ownerClients = new WeakSet<object>();

const SAVED_PLATFORM_ADMIN_SQL = `select p.id from "PlatformAdmin" p join "User" u on u.id = p."userId"
  where u.id = $1 and p."isActive" = true and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
  order by p."createdAt", p.id limit 1`;
const SAVED_PLATFORM_ACCOUNT_SQL = `select u.id from "User" u
  where u.id = $1 and u."tenantId" is null and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' limit 1`;

/**
 * Adds one platform audit row on `client`, inside the caller's transaction. Any error propagates
 * so the caller's whole change rolls back; it never retries on another connection.
 * `authorityClient`: an owner connection the caller already holds, used for the saved-membership
 * recheck (defaults to `client` in legacy mode or on this module's own owner clients).
 */
export async function writePlatformAuditRow(client: Queryable, entry: PlatformAuditEntry, options: { authorityClient?: Queryable } = {}): Promise<string> {
  if (!client) throw new PlatformAuditError("PLATFORM_AUDIT_CLIENT_REQUIRED");
  const row = preparePlatformAuditRow(entry);
  // Scope: a client scoped to a workspace may only write that workspace's tenant-target rows.
  // Under restricted execution the INSERT policy is the second boundary.
  const scope = (await client.query<{ tenant: string }>("select coalesce(current_setting('app.tenant_id', true), '') as tenant")).rows[0]?.tenant ?? "";
  if (scope && (!row.rule.tenantClient || scope !== row.targetTenantId)) throw new PlatformAuditError("PLATFORM_AUDIT_SCOPE_INVALID");
  // Actor verification: a supplied id or flag is never authority; reread saved state.
  let actorPlatformAdminId: string | null = null;
  if (row.actorType === "PLATFORM_ADMIN") {
    const authority = options.authorityClient ?? (ownerClients.has(client) || process.env.ENFORCE_TENANT_RLS !== "true" ? client : undefined);
    const saved = await queryOneAsSystem<{ id: string }>(SAVED_PLATFORM_ADMIN_SQL, [row.actorUserId], ...(authority ? [authority] as const : []));
    if (!saved) throw new PlatformAuditError("FORBIDDEN");
    actorPlatformAdminId = saved.id;
  } else if (row.actorType === "USER" || row.actorType === "BOOTSTRAP") {
    // Platform-account events run on fixed-purpose owner clients (B08, bootstrap, standalone).
    const saved = await queryOneAsSystem<{ id: string }>(SAVED_PLATFORM_ACCOUNT_SQL, [row.actorUserId], client);
    if (!saved) throw new PlatformAuditError("FORBIDDEN");
  }
  const id = randomUUID();
  // occurredAt and dbRole are stamped by the insert trigger. No RETURNING: the restricted role
  // has no SELECT on this table.
  await client.query(
    `insert into "PlatformAuditLog" (id, "actorType", "actorUserId", "actorPlatformAdminId", "actorLabel", channel, action, outcome,
       "targetType", "targetId", "targetTenantId", reason, before, after, metadata, "requestId", "sourceIp")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17)`,
    [id, row.actorType, row.actorUserId, actorPlatformAdminId, row.actorLabel, row.channel, row.action, row.outcome,
      row.targetType, row.targetId, row.targetTenantId, row.reason,
      row.before ? JSON.stringify(row.before) : null, row.after ? JSON.stringify(row.after) : null,
      row.metadata ? JSON.stringify(row.metadata) : null, row.requestId, row.sourceIp],
  );
  return id;
}

async function ownerTransaction<T>(settings: { tenantId: string; userId: string }, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  ownerClients.add(client);
  try {
    await client.query("begin");
    try {
      // Transaction-local values override anything left on a reused connection.
      await client.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.role_id', '', true)", [settings.tenantId, settings.userId]);
      const result = await work(client);
      assertCommitted(await client.query("commit"));
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    ownerClients.delete(client);
    client.release();
  }
}

/**
 * The fixed platform-admin transaction for actions that change platform or workspace state on the
 * owner pool (they already used the system pool statement by statement). Rechecks saved active
 * membership on this same connection before the work, so a revoked admin changes nothing.
 * `tenantId` scopes the connection to the target workspace, which the workspace's own audit copy
 * (writeAuditRow) requires.
 */
export async function withPlatformAdminTransaction<T>(
  actor: { id: string },
  scope: { tenantId?: string | null },
  work: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  if (!actor?.id) throw new Error("FORBIDDEN");
  return ownerTransaction({ tenantId: scope.tenantId ?? "", userId: actor.id }, async client => {
    if (!(await queryOneAsSystem(SAVED_PLATFORM_ADMIN_SQL, [actor.id], client))) throw new Error("FORBIDDEN");
    return work(client);
  });
}

/** True when `client` is one of this module's owner connections (for the tenant audit copy). */
export function isPlatformOwnerClient(client: Queryable) {
  return ownerClients.has(client);
}

/**
 * Documented exceptions only (design 6.3): events with no surrounding transaction (sign-in, MFA,
 * reset request), summaries after per-tenant transactions, actions whose existing statements run
 * one by one. Opens its own short owner transaction.
 */
export async function writePlatformAuditStandalone(entry: PlatformAuditEntry): Promise<string> {
  return ownerTransaction({ tenantId: "", userId: "" }, client => writePlatformAuditRow(client, entry));
}

/** Standalone and never throwing: a failure is logged (action and error code, never values). */
export async function recordPlatformAuditBestEffort(entry: PlatformAuditEntry): Promise<string | null> {
  try {
    return await writePlatformAuditStandalone(entry);
  } catch (error) {
    console.error(JSON.stringify({
      ts: new Date().toISOString(), level: "error", msg: "PLATFORM_AUDIT_WRITE_FAILED", action: entry.action,
      error: error instanceof Error ? redactForLog(error.message).slice(0, 200) : "unknown",
    }));
    return null;
  }
}

/**
 * The workspace's own "AuditLog" copy of a platform admin's action on it (design 6.4), written on
 * the same owner transaction as the platform row. writeAuditRow verifies the saved membership.
 */
export async function writePlatformTenantCopy(
  tx: Queryable,
  actorId: string,
  tenantId: string,
  row: { action: string; entityType: string; entityId: string; before?: unknown; after?: unknown; diff?: unknown; extraMetadata?: Record<string, unknown> | null },
) {
  const { writeAuditRow } = await import("@/lib/server/audit-write");
  return writeAuditRow({ id: actorId, tenantId, isPlatformAdmin: true }, row, tx, { authorityClient: tx });
}
