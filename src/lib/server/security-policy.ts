import { randomUUID } from "crypto";
import { query, queryOne, execute, queryAsSystem, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";

// "SecurityPolicy" is a pre-existing table (db-bootstrap/base-schema.sql) that had zero
// backing code anywhere in this app before this pass -- see migration 0076's comment for the
// full audit. This is the first real code to read/write it.
export type SecurityPolicy = {
  id: string;
  tenantId: string | null;
  minPasswordLength: number;
  requireUppercase: boolean;
  requireLowercase: boolean;
  requireNumbers: boolean;
  requireSpecialChars: boolean;
  passwordExpiryDays: number;
  preventPasswordReuse: number;
  sessionTimeoutMinutes: number;
  maxConcurrentSessions: number;
  enforceSessionTimeout: boolean;
  maxLoginAttempts: number;
  lockoutDurationMinutes: number;
  enableTwoFactor: boolean;
  allowedIpRanges: unknown;
  blockedIpRanges: unknown;
  enforceIpRestrictions: boolean;
  enforceAuditLogging: boolean;
  logFailedLoginAttempts: boolean;
  requireLoginNotifications: boolean;
  mfaEnforcementMode: "DISABLED" | "OPTIONAL" | "REQUIRED_NEW_USERS" | "REQUIRED_ALL";
  mfaEnforcedSince: string | null;
  mfaGracePeriodDays: number;
  privilegedActionApprovalRequired: boolean;
  // Reassignment governance (distribution engine) -- a dedicated toggle/limit pair, deliberately
  // separate from privilegedActionApprovalRequired above (see migration 0082's comment for why
  // reassignment approval doesn't reuse that existing flag).
  reassignmentApprovalRequired: boolean;
  reassignmentLimitCount: number | null;
  reassignmentLimitWindowDays: number | null;
  createdAt: string;
  updatedAt: string;
};

const COLUMNS =
  'id, "tenantId", "minPasswordLength", "requireUppercase", "requireLowercase", "requireNumbers", "requireSpecialChars", ' +
  '"passwordExpiryDays", "preventPasswordReuse", "sessionTimeoutMinutes", "maxConcurrentSessions", "enforceSessionTimeout", ' +
  '"maxLoginAttempts", "lockoutDurationMinutes", "enableTwoFactor", "allowedIpRanges", "blockedIpRanges", "enforceIpRestrictions", ' +
  '"enforceAuditLogging", "logFailedLoginAttempts", "requireLoginNotifications", "mfaEnforcementMode", "mfaEnforcedSince", ' +
  '"mfaGracePeriodDays", "privilegedActionApprovalRequired", "reassignmentApprovalRequired", "reassignmentLimitCount", ' +
  '"reassignmentLimitWindowDays", "createdAt", "updatedAt"';

// Matches the table's own column DEFAULTs exactly, so a tenant with neither a tenant-specific
// nor a global policy row still gets the same effective values the schema itself always
// intended as sane defaults.
export const DEFAULT_SECURITY_POLICY: Omit<SecurityPolicy, "id" | "tenantId" | "createdAt" | "updatedAt"> = {
  minPasswordLength: 8,
  requireUppercase: true,
  requireLowercase: true,
  requireNumbers: true,
  requireSpecialChars: false,
  passwordExpiryDays: 90,
  preventPasswordReuse: 5,
  sessionTimeoutMinutes: 60,
  maxConcurrentSessions: 3,
  enforceSessionTimeout: true,
  maxLoginAttempts: 5,
  lockoutDurationMinutes: 30,
  enableTwoFactor: false,
  allowedIpRanges: null,
  blockedIpRanges: null,
  enforceIpRestrictions: false,
  enforceAuditLogging: true,
  logFailedLoginAttempts: true,
  requireLoginNotifications: false,
  mfaEnforcementMode: "OPTIONAL",
  mfaEnforcedSince: null,
  mfaGracePeriodDays: 14,
  privilegedActionApprovalRequired: false,
  reassignmentApprovalRequired: false,
  reassignmentLimitCount: null,
  reassignmentLimitWindowDays: null,
};

// Platform-admin management surface: every tenant-specific policy plus the global default row
// (tenantId is null), so an admin can see and edit both from one screen -- matching the
// existing (previously dead) admin/security page's own expectation of a flat list.
// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- genuinely reads every tenant's policy (plus
// the global default row) at once; platform-admin only, no per-tenant equivalent caller.
export async function listSecurityPolicies() {
  const qualifiedColumns = COLUMNS.split(", ").map((column) => (column.startsWith('"') ? `sp.${column}` : `sp.${column}`)).join(", ");
  const rows = await queryAsSystem<SecurityPolicy & { tenantName: string | null }>(
    `select ${qualifiedColumns}, t.name as "tenantName" from "SecurityPolicy" sp left join "Tenant" t on t.id = sp."tenantId" order by sp."tenantId" nulls first`,
    [],
  );
  if (rows.length) return rows;
  // No rows at all yet (fresh install) -- seed the global default so the admin page always
  // has at least one editable row instead of an empty screen with no way to create one.
  const now = new Date().toISOString();
  const seeded = await queryOneAsSystem<SecurityPolicy>(
    `insert into "SecurityPolicy" (id, "tenantId", "createdAt", "updatedAt") values ($1, null, $2, $2) returning ${COLUMNS}`,
    [randomUUID(), now],
  );
  return seeded ? [{ ...seeded, tenantName: null }] : [];
}

// tenantId = "global" (a real string, not the literal null) is what the pre-existing frontend
// page already sends for the default policy's row -- see savePolicy's `tenantId || "global"`.
export async function getOrCreateSecurityPolicy(tenantIdOrGlobal: string, client?: Queryable) {
  const tenantId = tenantIdOrGlobal === "global" ? null : tenantIdOrGlobal;
  const existing = await queryOne<SecurityPolicy>(
    `select ${COLUMNS} from "SecurityPolicy" where ${tenantId ? '"tenantId" = $1' : '"tenantId" is null'} limit 1`,
    tenantId ? [tenantId] : [],
    client,
  );
  if (existing) return existing;
  const now = new Date().toISOString();
  const created = await queryOne<SecurityPolicy>(
    `insert into "SecurityPolicy" (id, "tenantId", "createdAt", "updatedAt") values ($1, $2, $3, $3) returning ${COLUMNS}`,
    [randomUUID(), tenantId, now],
    client,
  );
  if (!created) throw new Error("SECURITY_POLICY_CREATE_FAILED");
  return created;
}

// Only settings something enforces can be changed here. Audit logging, failed-login logging,
// login notifications and the old enableTwoFactor flag are stored columns nothing reads (audit
// and failed-login logging are always on). The IP restriction and its allow/block lists are
// real but are saved only through saveWorkspaceNetworkPolicy, which validates them; this
// generic patch never writes them. Re-add a field only together with the code that enforces it.
// enforceAuditLogging is not editable: audit logging always runs; the column is kept.
const EDITABLE_FIELDS = [
  "minPasswordLength", "requireUppercase", "requireLowercase", "requireNumbers", "requireSpecialChars",
  "passwordExpiryDays", "preventPasswordReuse", "sessionTimeoutMinutes", "maxConcurrentSessions",
  "enforceSessionTimeout", "maxLoginAttempts", "lockoutDurationMinutes",
  "mfaEnforcementMode", "mfaGracePeriodDays",
  "privilegedActionApprovalRequired", "reassignmentApprovalRequired", "reassignmentLimitCount", "reassignmentLimitWindowDays",
] as const;

const REQUIRED_MFA_MODES = new Set(["REQUIRED_NEW_USERS", "REQUIRED_ALL"]);

// A platform admin's change (`actor`) runs in one platform transaction with its B21 audit row
// (before/after of the editable settings). Without an actor (setup scripts) it writes as before.
export async function updateSecurityPolicy(tenantIdOrGlobal: string, patch: Record<string, unknown>, actor?: { id: string }) {
  if (!actor) return applySecurityPolicyPatch(tenantIdOrGlobal, patch);
  const { withPlatformAdminTransaction, writePlatformAuditRow } = await import("@/lib/server/platform-audit");
  const tenantId = tenantIdOrGlobal === "global" ? null : tenantIdOrGlobal;
  return withPlatformAdminTransaction(actor, { tenantId }, async (tx) => {
    const before = await getOrCreateSecurityPolicy(tenantIdOrGlobal, tx);
    const updated = await applySecurityPolicyPatch(tenantIdOrGlobal, patch, tx);
    if (EDITABLE_FIELDS.some((key) => key in patch)) {
      await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: actor.id },
        action: "SECURITY_POLICY_CHANGED",
        target: { type: tenantId ? "TENANT_SECURITY_POLICY" : "GLOBAL_SECURITY_POLICY", id: updated.id, tenantId },
        before: before as unknown as Record<string, unknown>,
        after: updated as unknown as Record<string, unknown>,
        channel: "HTTP",
      });
    }
    return updated;
  });
}

async function applySecurityPolicyPatch(tenantIdOrGlobal: string, patch: Record<string, unknown>, client?: Queryable) {
  const current = await getOrCreateSecurityPolicy(tenantIdOrGlobal, client);
  const tenantId = tenantIdOrGlobal === "global" ? null : tenantIdOrGlobal;
  const columns: string[] = EDITABLE_FIELDS.filter((key) => key in patch);
  if (columns.length === 0) return current;

  const patchValues: Record<string, unknown> = { ...patch };
  // "Enforcement rollout mode" -- mfaEnforcedSince is the anchor REQUIRED_NEW_USERS compares a
  // user's own createdAt against, and the anchor the grace-period deadline is computed from for
  // REQUIRED_ALL. Auto-stamped the moment the policy transitions INTO a required mode from a
  // non-required one, not directly editable -- an admin flipping the mode is what should start
  // the clock, not a value they'd otherwise have to remember to set themselves.
  if (columns.includes("mfaEnforcementMode") && REQUIRED_MFA_MODES.has(String(patch.mfaEnforcementMode)) && !REQUIRED_MFA_MODES.has(current.mfaEnforcementMode)) {
    columns.push("mfaEnforcedSince");
    patchValues.mfaEnforcedSince = new Date().toISOString();
  }

  // No jsonb column is editable here. If one is added back, wrap it in jsonbParam:
  // node-postgres misserializes a raw array parameter.
  const values: unknown[] = columns.map((key) => patchValues[key]);
  const assignments = columns.map((key, index) => `"${key}" = $${index + 1}`);
  values.push(new Date().toISOString());
  assignments.push(`"updatedAt" = $${values.length}`);
  // B21 finding: the global row ("tenantId" is null) used to get an extra unused parameter, so
  // PostgreSQL refused every global-default change ("bind message supplies N+1 parameters").
  if (tenantId) values.push(tenantId);

  const updated = await queryOne<SecurityPolicy>(
    `update "SecurityPolicy" set ${assignments.join(", ")} where ${tenantId ? `"tenantId" = $${values.length}` : `"tenantId" is null`} returning ${COLUMNS}`,
    values,
    client,
  );
  if (!updated) throw new Error("SECURITY_POLICY_UPDATE_FAILED");
  return updated;
}

// The ordinary scoped per-request resolver: a tenant-specific policy row wins if one exists, otherwise
// fall back to the global row, otherwise the hardcoded schema-matching defaults above -- so
// callers have a real value even before an admin visits settings. Authentication checks that
// run before tenant context exists must use the separate subject-bound resolver below.
export async function getEffectiveSecurityPolicy(tenantId: string | null, client?: Queryable): Promise<typeof DEFAULT_SECURITY_POLICY> {
  const rows = await query<SecurityPolicy>(
    `select ${COLUMNS} from "SecurityPolicy" where ${tenantId ? '"tenantId" = $1 or "tenantId" is null' : '"tenantId" is null'} order by "tenantId" nulls last limit ${tenantId ? 2 : 1}`,
    tenantId ? [tenantId] : [],
    client,
  );
  const specific = tenantId ? rows.find((row) => row.tenantId === tenantId) : null;
  const fallback = rows.find((row) => row.tenantId === null);
  const resolved = specific ?? fallback;
  if (!resolved) return DEFAULT_SECURITY_POLICY;
  return resolved;
}

// A new tenant has no policy of its own. Preserve the global creation policy even under
// RLS, independent of a platform actor's home tenant. Fixed CRM-only read after authority.
export async function getSecurityPolicyForTenantProvisioning(actor: { id: string }): Promise<typeof DEFAULT_SECURITY_POLICY> {
  await requireSavedPlatformAdmin(actor);
  const row = await queryOneAsSystem<SecurityPolicy>(
    `select ${COLUMNS} from "SecurityPolicy" where "tenantId" is null limit 1`, [],
  );
  return row ?? DEFAULT_SECURITY_POLICY;
}

// B01 / PRE_AUTH: login, validated pending/reset tokens and saved sessions need policy
// before ordinary tenant context exists. Keep the general resolver above scoped. This
// CRM-internal read accepts a subject already loaded by those trusted auth flows, verifies
// its saved user/tenant pair, and selects only that tenant's policy or the global fallback.
// It does not authenticate a user, establish request context or authorize business data.
// Never expose it as an arbitrary tenant/user policy API or a communications-service grant.
export async function getEffectiveSecurityPolicyForAuthUser(user: { id: string; tenantId: string | null }, client?: Queryable): Promise<typeof DEFAULT_SECURITY_POLICY> {
  const row = await queryOneAsSystem<{ subjectId: string; policy: SecurityPolicy | null }>(
    `select u.id as "subjectId", row_to_json(p) as policy
     from "User" u
     left join lateral (
       select ${COLUMNS} from "SecurityPolicy"
       where "tenantId" = u."tenantId" or "tenantId" is null
       order by "tenantId" nulls last limit 1
     ) p on true
     where u.id = $1 and u."tenantId" is not distinct from $2::text
       and u."deletedAt" is null
     limit 1`,
    [user.id, user.tenantId],
    client,
  );
  // A stale/mismatched subject must not turn an enforced policy into permissive defaults.
  if (!row || row.subjectId !== user.id) throw new Error("AUTH_POLICY_SUBJECT_NOT_FOUND");
  return row.policy ?? DEFAULT_SECURITY_POLICY;
}
