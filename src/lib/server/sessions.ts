import { randomUUID } from "crypto";
import { query, queryOne, execute, queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { closeMcpConnectionsOfSession, closeMcpConnectionsOfUser } from "@/lib/server/mcp/close-on-sign-out";
import { endAlerts } from "@/lib/server/push/sealed";
import { DEFAULT_SECURITY_POLICY, getEffectiveSecurityPolicyForAuthUser } from "@/lib/server/security-policy";

const ABSOLUTE_SESSION_DAYS = 7;
const IMPERSONATION_SESSION_HOURS = 4;
// A "touch" (lastActiveAt bump) only writes if the recorded value is at least this stale --
// updating on literally every request would be a write on every single authenticated request.
const TOUCH_DEBOUNCE_MS = 5 * 60 * 1000;

// "Blocked sensitive actions" (gap checklist item's own named sub-item) -- previously "the
// isImpersonating JWT claim is set and read but never actually checked anywhere to block a
// sensitive action." A platform admin impersonating a tenant user is already prevented from
// reaching platform-admin-only routes (impersonateTenantUser always signs a non-admin token),
// but a tenant ADMIN's own sensitive actions -- rotating a credential, approving a payout,
// deleting personal data -- are still reachable if the impersonated user happens to hold that
// role. This is the single shared guard those specific call sites use; deliberately narrow
// (named, individually-justified actions) rather than a blanket "impersonation can never
// write anything" rule, which would make impersonation useless for the support/investigation
// work it exists for in the first place.
export function assertNotImpersonating(user: { isImpersonating?: boolean }, action: string) {
  if (user.isImpersonating) throw new Error(`IMPERSONATION_BLOCKED:${action}`);
}

export type SessionRow = {
  id: string;
  tenantId: string | null;
  userId: string;
  userAgent: string | null;
  ipAddress: string | null;
  isImpersonation: boolean;
  impersonatedBy: string | null;
  reason: string | null;
  createdAt: string;
  lastActiveAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revokedReason: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewNote: string | null;
};

const COLUMNS =
  'id, "tenantId", "userId", "userAgent", "ipAddress", "isImpersonation", "impersonatedBy", reason, "createdAt", "lastActiveAt", "expiresAt", "revokedAt", "revokedBy", "revokedReason", "reviewedAt", "reviewedBy", "reviewNote"';

// WP07 (F04): PRE_AUTH + CROSS_TENANT_ADMIN, disposition B -- this function's own two callers
// are login-flow.ts (issueSessionForUser, pre-session by definition) and admin.ts's
// impersonateTenantUser (a platform admin creating a session for a DIFFERENT tenant's user,
// while the admin's own ambient context is their own null tenantId) -- neither has real ambient
// tenant context for the tenant this session row is being created for. See
// 25_AUDIT_REMEDIATION_PLAN.md "## WP07 pre-auth/system path inventory".
export async function createUserSession(input: {
  userId: string;
  tenantId: string | null;
  userAgent?: string | null;
  ipAddress?: string | null;
  isImpersonation?: boolean;
  impersonatedBy?: string | null;
  reason?: string | null;
}, client?: Queryable) {
  const id = randomUUID();
  const now = new Date();
  const hours = input.isImpersonation ? IMPERSONATION_SESSION_HOURS : ABSOLUTE_SESSION_DAYS * 24;
  const expiresAt = new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString();

  // Resolve before inserting, so a stale/mismatched auth subject cannot leave a new session.
  const policy = input.isImpersonation ? null : await getEffectiveSecurityPolicyForAuthUser({ id: input.userId, tenantId: input.tenantId });

  await executeAsSystem(
    `insert into "UserSession" (id, "tenantId", "userId", "userAgent", "ipAddress", "isImpersonation", "impersonatedBy", reason, "createdAt", "lastActiveAt", "expiresAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10)`,
    [id, input.tenantId, input.userId, input.userAgent ?? null, input.ipAddress ?? null, !!input.isImpersonation, input.impersonatedBy ?? null, input.reason ?? null, now.toISOString(), expiresAt],
    ...(client ? [client] as const : []),
  );

  if (policy) {
    await enforceMaxConcurrentSessions(input.userId, policy.maxConcurrentSessions);
  }

  return { id, expiresAt, expiresInSeconds: Math.round((new Date(expiresAt).getTime() - now.getTime()) / 1000) };
}

// Oldest-first eviction: when a new session pushes the user over their policy's concurrent-
// session limit, the LEAST recently active sessions are revoked, not the newest (the one that
// was just created is definitionally the one the user is currently using).
// WP07 (F04): private helper, only ever called from createUserSession above -- same disposition.
async function enforceMaxConcurrentSessions(userId: string, maxConcurrentSessions: number) {
  if (!Number.isFinite(maxConcurrentSessions) || maxConcurrentSessions <= 0) return;
  const active = await queryAsSystem<{ id: string }>(
    `select id from "UserSession"
     where "userId" = $1 and "revokedAt" is null and "expiresAt" > now() and "isImpersonation" = false
     order by "lastActiveAt" desc`,
    [userId],
  );
  const toRevoke = active.slice(maxConcurrentSessions).map((row) => row.id);
  if (toRevoke.length === 0) return;
  await executeAsSystem(
    `update "UserSession" set "revokedAt" = $1, "revokedBy" = 'system', "revokedReason" = 'MAX_CONCURRENT_SESSIONS' where id = any($2::text[])`,
    [new Date().toISOString(), toRevoke],
  );
}

export type SessionValidation = { valid: true; row: SessionRow } | { valid: false; reason: "NOT_FOUND" | "REVOKED" | "EXPIRED" | "IDLE_TIMEOUT" };

// Called from getCurrentUser on every request carrying a "sid" claim -- the actual enforcement
// point for revocation and both timeout types. Idle timeout is policy-driven and only applied
// when the policy's own enforceSessionTimeout is on; absolute timeout is the row's own
// expiresAt, always enforced (it mirrors the JWT's own expiry, so this rarely fires first).
// WP07 (F04): PRE_AUTH, disposition B -- called from resolveUserFromPayload BEFORE
// enterTenantContext runs on every single authenticated request (it's part of discovering
// whether this request's session is even valid), plus once more, redundantly-but-harmlessly,
// from the notifications/SSE route after context is already set for the same session/tenant.
export async function validateSession(sessionId: string): Promise<SessionValidation> {
  const row = await queryOneAsSystem<SessionWithPolicy>(SESSION_WITH_POLICY_SQL, [[sessionId]]);
  return row ? judgeSession(row) : { valid: false, reason: "NOT_FOUND" };
}

/**
 * validateSession for many sessions in one statement (the live streams, live-stream-checks.ts). A session whose person
 * can't be found any more, for which validateSession throws, is "UNKNOWN".
 */
export async function validateSessions(sessionIds: string[]): Promise<Map<string, SessionValidation | "UNKNOWN">> {
  const results = new Map<string, SessionValidation | "UNKNOWN">(sessionIds.map((id) => [id, { valid: false, reason: "NOT_FOUND" }]));
  if (!results.size) return results;
  for (const row of await queryAsSystem<SessionWithPolicy>(SESSION_WITH_POLICY_SQL, [[...results.keys()]])) {
    try { results.set(row.id, judgeSession(row)); } catch { results.set(row.id, "UNKNOWN"); }
  }
  return results;
}

type SessionWithPolicy = SessionRow & { policySubject: string | null; enforceSessionTimeout: boolean | null; sessionTimeoutMinutes: number | null };

// The session and the idle time its workspace allows, in one statement (BE-103). The policy is chosen as in
// getEffectiveSecurityPolicyForAuthUser: the saved person must be of the session's workspace and not removed, and the
// workspace's own row wins over the one for all workspaces.
const SESSION_WITH_POLICY_SQL = `select s.${COLUMNS.split(", ").join(", s.")}, u.id as "policySubject", p."enforceSessionTimeout", p."sessionTimeoutMinutes"
  from "UserSession" s
  left join "User" u on u.id = s."userId" and u."tenantId" is not distinct from s."tenantId" and u."deletedAt" is null
  left join lateral (
    select "enforceSessionTimeout", "sessionTimeoutMinutes" from "SecurityPolicy"
    where "tenantId" = u."tenantId" or "tenantId" is null
    order by "tenantId" nulls last limit 1
  ) p on true
  where s.id = any($1::text[])`;

function judgeSession({ policySubject, enforceSessionTimeout, sessionTimeoutMinutes, ...row }: SessionWithPolicy): SessionValidation {
  if (row.revokedAt) return { valid: false, reason: "REVOKED" };
  if (new Date(row.expiresAt).getTime() <= Date.now()) return { valid: false, reason: "EXPIRED" };

  if (!row.isImpersonation) {
    // A stale/mismatched subject must not turn an enforced policy into permissive defaults.
    if (!policySubject) throw new Error("AUTH_POLICY_SUBJECT_NOT_FOUND");
    if (enforceSessionTimeout ?? DEFAULT_SECURITY_POLICY.enforceSessionTimeout) {
      const idleMs = Date.now() - new Date(row.lastActiveAt).getTime();
      if (idleMs > (sessionTimeoutMinutes ?? DEFAULT_SECURITY_POLICY.sessionTimeoutMinutes) * 60 * 1000) return { valid: false, reason: "IDLE_TIMEOUT" };
    }
  }

  return { valid: true, row };
}

// Leaving a support session (audit Jan 2027, AUTH-03): the platform admin's own session the visit was
// started from, if it can still be used. It must exist, not be revoked, expired or idle for too long
// (validateSession), belong to that admin and be a sign-in of their own, not another support session.
// Null sends the admin to the sign-in page; nothing here ever makes a session.
export async function ownSessionToReturnTo(adminUserId: string, sessionId: string | null | undefined): Promise<SessionRow | null> {
  if (!sessionId) return null;
  const validation = await validateSession(sessionId);
  if (!validation.valid) return null;
  return validation.row.userId === adminUserId && !validation.row.isImpersonation ? validation.row : null;
}

// WP07 (F04): PRE_AUTH, disposition B -- same call-timing reasoning as validateSession above
// (called from auth.ts right after it, before context is entered).
export async function touchSessionIfStale(sessionId: string, lastActiveAt: string) {
  if (Date.now() - new Date(lastActiveAt).getTime() < TOUCH_DEBOUNCE_MS) return;
  await executeAsSystem(`update "UserSession" set "lastActiveAt" = $1 where id = $2 and "revokedAt" is null`, [new Date().toISOString(), sessionId]).catch(() => undefined);
}

export async function listSessionsForUser(userId: string) {
  return query<SessionRow>(
    `select ${COLUMNS} from "UserSession"
     where "userId" = $1 and "revokedAt" is null and "expiresAt" > now()
     order by "lastActiveAt" desc`,
    [userId],
  );
}

export async function revokeSession(userId: string, sessionId: string, revokedBy: string, reason = "USER_REVOKED", client?: Queryable) {
  const updated = await queryOne<{ id: string }>(
    `update "UserSession" set "revokedAt" = $1, "revokedBy" = $2, "revokedReason" = $3
     where id = $4 and "userId" = $5 and "revokedAt" is null
     returning id`,
    [new Date().toISOString(), revokedBy, reason, sessionId, userId],
    client,
  );
  // "Sign out this device", not the person's own normal sign-out or the end of a visit by an admin. Also when the
  // session had ended already: whoever used it may have signed out normally and left an AI app connected.
  const closed = reason === "USER_REVOKED" && await closeMcpConnectionsOfSession(userId, sessionId, client);
  // Its alerts too. The normal sign-out ends them in its own route.
  if (reason === "USER_REVOKED") await endAlerts(userId, { session: sessionId }, client);
  if (!updated && !closed) throw new Error("SESSION_NOT_FOUND");
}

export async function revokeAllOtherSessions(userId: string, currentSessionId: string, revokedBy: string, client?: Queryable) {
  const result = await execute(
    `update "UserSession" set "revokedAt" = $1, "revokedBy" = $2, "revokedReason" = 'USER_REVOKED_ALL_OTHERS'
     where "userId" = $3 and id <> $4 and "revokedAt" is null`,
    [new Date().toISOString(), revokedBy, userId, currentSessionId],
    ...(client ? [client] as const : []),
  );
  await closeMcpConnectionsOfUser(userId, client);
  await endAlerts(userId, { otherThan: currentSessionId }, client);
  return { revoked: result };
}

// Admin-side visibility/control -- tenant-scoped, so a tenant admin can only see/revoke
// sessions for users in their own tenant (platform admins bypass this at the route layer,
// matching every other admin surface's convention in this app).
export async function listSessionsForUserAsAdmin(tenantId: string, userId: string) {
  return query<SessionRow>(
    `select ${COLUMNS} from "UserSession"
     where "userId" = $1 and "tenantId" = $2 and "revokedAt" is null and "expiresAt" > now()
     order by "lastActiveAt" desc`,
    [userId, tenantId],
  );
}

export async function revokeSessionAsAdmin(tenantId: string, userId: string, sessionId: string, revokedBy: string, reason = "ADMIN_REVOKED") {
  const updated = await queryOne<{ id: string }>(
    `update "UserSession" set "revokedAt" = $1, "revokedBy" = $2, "revokedReason" = $3
     where id = $4 and "userId" = $5 and "tenantId" = $6 and "revokedAt" is null
     returning id`,
    [new Date().toISOString(), revokedBy, reason, sessionId, userId, tenantId],
  );
  const closed = await closeMcpConnectionsOfSession(userId, sessionId, undefined, tenantId);
  if (updated || closed) await endAlerts(userId, { session: sessionId });
  if (!updated && !closed) throw new Error("SESSION_NOT_FOUND");
}

// Used by password-reset-via-token (password-policy.ts) -- unlike revokeAllOtherSessions,
// there's no "current session" to spare here: a reset performed via a token (out-of-band,
// possibly from a browser that never had a session at all) should invalidate every existing
// login, on the assumption the old password may have been compromised.
// WP07 (F04): PRE_AUTH, disposition B -- its one caller, resetPasswordWithToken, runs entirely
// pre-session (a token-based reset, not a logged-in user changing their own password).
export async function revokeAllSessionsForUser(userId: string, reason: string, client?: Queryable, tenantId?: string) {
  await executeAsSystem(
    `update "UserSession" set "revokedAt" = $1, "revokedBy" = $2, "revokedReason" = $3
     where "userId" = $2 and "revokedAt" is null${tenantId ? ' and "tenantId" = $4' : ""}`,
    [new Date().toISOString(), userId, reason, ...(tenantId ? [tenantId] : [])],
    ...(client ? [client] as const : []),
  );
  await closeMcpConnectionsOfUser(userId, client);
  await endAlerts(userId, { all: true }, client);
}

// Login history: every session row IS a successful-login record (createdAt = login time,
// userAgent/ipAddress = device info) -- no separate table needed. Includes revoked/expired
// sessions too, unlike listSessionsForUser above (which is "what's live right now").
export async function listLoginHistoryForUser(userId: string, limit = 20) {
  return query<SessionRow>(
    `select ${COLUMNS} from "UserSession" where "userId" = $1 order by "createdAt" desc limit $2`,
    [userId, Math.min(100, Math.max(1, limit))],
  );
}

// ---------------------------------------------------------------------------------------------
// Impersonation governance: platform-admin review workflow (gap checklist item's own named
// sub-item, "platform-admin review" -- previously "no separate platform-admin review step for
// a completed impersonation session beyond it appearing in the general audit log").
// ---------------------------------------------------------------------------------------------

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- reads impersonation sessions across every
// tenant at once (platform-admin governance view), joined against "Tenant" with no filter.
export async function listImpersonationSessions(opts: { reviewed?: boolean; limit?: number } = {}) {
  const clauses = ['"isImpersonation" = true'];
  if (opts.reviewed === true) clauses.push('"reviewedAt" is not null');
  if (opts.reviewed === false) clauses.push('"reviewedAt" is null');
  return queryAsSystem<SessionRow & { userName: string; userEmail: string; impersonatedByName: string | null; tenantName: string | null }>(
    `select s.${COLUMNS.split(", ").join(', s.')}, u.name as "userName", u.email as "userEmail", admin.name as "impersonatedByName", t.name as "tenantName"
     from "UserSession" s
     join "User" u on u.id = s."userId"
     left join "User" admin on admin.id = s."impersonatedBy"
     left join "Tenant" t on t.id = s."tenantId"
     where ${clauses.join(" and ")}
     order by s."createdAt" desc
     limit $1`,
    [Math.min(200, Math.max(1, opts.limit ?? 100))],
  );
}

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- reachable only from the platform-admin
// impersonation-session review route, acting on a session possibly belonging to any tenant.
export async function markImpersonationSessionReviewed(sessionId: string, reviewedBy: string, reviewNote: string | null) {
  // B21: the review and its platform audit row commit together; a revoked admin changes nothing.
  const { withPlatformAdminTransaction, writePlatformAuditRow } = await import("@/lib/server/platform-audit");
  await withPlatformAdminTransaction({ id: reviewedBy }, {}, async tx => {
    const reviewedAt = new Date().toISOString();
    const updated = await queryOneAsSystem<{ id: string; tenantId: string | null; userId: string }>(
      `update "UserSession" set "reviewedAt" = $1, "reviewedBy" = $2, "reviewNote" = $3
       where id = $4 and "isImpersonation" = true
       returning id, "tenantId", "userId"`,
      [reviewedAt, reviewedBy, reviewNote, sessionId],
      tx,
    );
    if (!updated) throw new Error("SESSION_NOT_FOUND");
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: reviewedBy },
      action: "IMPERSONATION_REVIEWED",
      target: { type: "USER_SESSION", id: sessionId, tenantId: updated.tenantId },
      after: { sessionId, reviewedAt, reviewNote },
      metadata: { impersonatedUserId: updated.userId },
      channel: "HTTP",
    });
  });
}

// How many actions (AuditLog rows) were actually taken during a given impersonation session --
// the review page's own way of answering "was anything actually done, and does it warrant a
// closer look" without an admin having to cross-reference the audit log by hand. Scoped by the
// session's own time window and its impersonatedBy tag (see leads-postgres.ts's createAuditLog
// change), not just "any action by this user in this time range," which could double-count
// actions the user took organically right before/after the impersonated window.
// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- its one caller is the platform-admin
// impersonation-sessions list route; the userId here can belong to any tenant and the admin's
// own ambient context (typically null tenantId) could never legitimately scope this lookup.
export async function countAuditActionsDuringSession(session: { userId: string; impersonatedBy: string | null; createdAt: string; revokedAt: string | null; expiresAt: string }) {
  const endTime = session.revokedAt ?? session.expiresAt;
  const row = await queryOneAsSystem<{ count: string }>(
    `select count(*) as count from "AuditLog"
     where "userId" = $1 and "createdAt" >= $2 and "createdAt" <= $3 and metadata->>'impersonatedBy' = $4`,
    [session.userId, session.createdAt, endTime, session.impersonatedBy],
  );
  return Number(row?.count ?? 0);
}
