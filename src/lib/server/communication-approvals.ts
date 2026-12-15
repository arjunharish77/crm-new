import { randomUUID } from "crypto";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import type { Queryable } from "@/lib/db/query";
import { writeAuditRow } from "@/lib/server/audit-write";
import { createUserNotification } from "@/lib/server/notifications";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { campaignRightsFor } from "@/lib/communication-campaigns/state-machine";
import {
  approverRuleAllows,
  archivePolicySchema,
  createPolicySchema,
  recheckRunApproval,
  updatePolicySchema,
  type ApprovalPolicy,
  type ApprovalRequestStatus,
  type ApproverRule,
  type PolicyLevel,
  type RunApprovalRecheck,
} from "@/lib/communication-approvals/policy";

// Communications P3 WP-3H (P3_PLAN §6.9): the database side of campaign approvals.
//
// - Policies ("CommunicationApprovalPolicy", migration 0193): per workspace, OFF by default (P3-Q4). Only a
//   workspace admin lists, creates, changes or archives them; every change writes an "AuditLog" row with
//   before/after. Approver references (roles, users) must belong to the workspace.
// - Requests ("CommunicationApprovalRequest"): one row per level, bound to the campaign version and its
//   content hash. The campaign service (communication-campaigns.ts) opens them at submit, decides them
//   through its one guarded transition function, and closes them when the campaign goes back to DRAFT.
//   The database refuses self-decisions, a level out of order, a hash that isn't the version's, and the
//   same person approving two levels (0193 guard trigger).
// - Notifications go through the existing notification system (createUserNotification) on the request
//   transaction: approvers when a level opens, the author and submitter when it is decided or when an
//   approval is invalidated.
// - recheckRunApprovalForRun: the run-time recheck WP-3F calls at run start (pure part in
//   src/lib/communication-approvals/policy.ts, recheckRunApproval).
//
// Every statement names "tenantId" = the session's workspace and runs in withTransaction with
// app.tenant_id set (restricted runtime pool when ENFORCE_TENANT_RLS=true). Nothing here sends.

export type ApprovalUser = {
  id: string;
  tenantId?: string | null;
  roleId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
};

// ---------------------------------------------------------------------------------------------
// Errors (policy routes)
// ---------------------------------------------------------------------------------------------
export const APPROVAL_POLICY_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  INVALID_INPUT: 400,
  FORBIDDEN: 403,
  POLICY_NOT_FOUND: 404,
  POLICY_VERSION_CONFLICT: 409,
  POLICY_ARCHIVED: 409,
  APPROVER_NOT_FOUND: 400,
} as const;
export type ApprovalPolicyErrorCode = keyof typeof APPROVAL_POLICY_ERROR_STATUS;

export const APPROVAL_POLICY_ERROR_MESSAGES: Record<ApprovalPolicyErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  INVALID_INPUT: "Some of the details aren't valid.",
  FORBIDDEN: "Only a workspace admin can change approval rules.",
  POLICY_NOT_FOUND: "Approval rule not found.",
  POLICY_VERSION_CONFLICT: "Someone else changed this approval rule. Reload it and try again.",
  POLICY_ARCHIVED: "This approval rule was removed and can't be changed.",
  APPROVER_NOT_FOUND: "A chosen role or person isn't in this workspace.",
};

export class ApprovalPolicyError extends Error {
  readonly status: number;
  constructor(readonly code: ApprovalPolicyErrorCode, readonly details?: { field?: string; errors?: string[] }) {
    super(code);
    this.name = "ApprovalPolicyError";
    this.status = APPROVAL_POLICY_ERROR_STATUS[code];
  }
}

function requireAdmin(user: ApprovalUser): string {
  if (!user?.id || !user.tenantId) throw new ApprovalPolicyError("TENANT_CONTEXT_REQUIRED");
  if (user.isTenantAdmin !== true || user.isPartner === true) throw new ApprovalPolicyError("FORBIDDEN");
  return user.tenantId;
}

function auditor(user: ApprovalUser) {
  return { id: user.id, tenantId: user.tenantId ?? null, isPlatformAdmin: user.isPlatformAdmin === true, isImpersonating: user.isImpersonating ?? null, impersonatedBy: user.impersonatedBy ?? null };
}

function inTenant<T>(user: ApprovalUser, tenantId: string, work: (tx: TransactionClient) => Promise<T>) {
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, work);
}

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[] }> } } }, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new ApprovalPolicyError("INVALID_INPUT", { field: result.error.issues[0]?.path.map(String).join(".") || undefined });
  return result.data;
}

const iso = (value: unknown) => (!value ? null : value instanceof Date ? value.toISOString() : String(value));

// ---------------------------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------------------------
const POLICY_COLUMNS = `id, "tenantId", name, enabled, priority, version, conditions, levels, "archivedAt", "createdBy", "updatedBy", "createdAt", "updatedAt"`;
type PolicyRow = Record<string, any> & { id: string; version: number; enabled: boolean; priority: number; name: string; conditions: Record<string, unknown>; levels: PolicyLevel[]; archivedAt: string | null };

export function publicPolicy(row: PolicyRow) {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === true,
    priority: Number(row.priority),
    version: Number(row.version),
    conditions: row.conditions ?? {},
    levels: row.levels ?? [],
    archivedAt: iso(row.archivedAt),
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function toPolicy(row: PolicyRow): ApprovalPolicy {
  return { id: row.id, version: Number(row.version), name: row.name, enabled: row.enabled === true, priority: Number(row.priority), conditions: row.conditions ?? {}, levels: row.levels ?? [], archivedAt: iso(row.archivedAt) };
}

/** Approver roles and users must be this workspace's own (active users only). */
async function approverErrors(tx: Queryable, tenantId: string, levels: readonly PolicyLevel[]): Promise<string[]> {
  const roleIds = [...new Set(levels.flatMap(l => (l.approvers.kind === "ROLES" ? l.approvers.roleIds : [])))];
  const userIds = [...new Set(levels.flatMap(l => (l.approvers.kind === "USERS" ? l.approvers.userIds : [])))];
  const errors: string[] = [];
  if (roleIds.length) {
    const found = (await tx.query<{ id: string }>(`select id from "Role" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, roleIds])).rows.map(r => r.id);
    if (found.length !== roleIds.length) errors.push("ROLE_NOT_FOUND");
  }
  if (userIds.length) {
    const found = (await tx.query<{ id: string }>(`select id from "User" where "tenantId" = $1 and id = any($2::text[]) and "deletedAt" is null and status = 'ACTIVE'`, [tenantId, userIds])).rows.map(r => r.id);
    if (found.length !== userIds.length) errors.push("USER_NOT_FOUND");
  }
  return errors;
}

export async function listApprovalPolicies(user: ApprovalUser) {
  const tenantId = requireAdmin(user);
  return inTenant(user, tenantId, async tx => {
    const rows = (await tx.query<PolicyRow>(
      `select ${POLICY_COLUMNS} from "CommunicationApprovalPolicy" where "tenantId" = $1 order by "archivedAt" nulls first, priority asc, "createdAt" asc limit 200`,
      [tenantId],
    )).rows;
    return { policies: rows.map(publicPolicy) };
  });
}

export async function createApprovalPolicy(user: ApprovalUser, body: unknown) {
  const tenantId = requireAdmin(user);
  const input = parse(createPolicySchema, body);
  return inTenant(user, tenantId, async tx => {
    const missing = await approverErrors(tx, tenantId, input.levels);
    if (missing.length) throw new ApprovalPolicyError("APPROVER_NOT_FOUND", { errors: missing });
    const id = randomUUID();
    const row = (await tx.query<PolicyRow>(
      `insert into "CommunicationApprovalPolicy" (id, "tenantId", name, enabled, priority, conditions, levels, "createdBy", "updatedBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $8, now(), now())
       returning ${POLICY_COLUMNS}`,
      [id, tenantId, input.name, input.enabled === true, input.priority ?? 100, JSON.stringify(input.conditions ?? {}), JSON.stringify(input.levels), user.id],
    )).rows[0];
    await writeAuditRow(auditor(user), { action: "COMM_APPROVAL_POLICY_CREATED", entityType: "COMMUNICATION_APPROVAL_POLICY", entityId: id, after: publicPolicy(row) }, tx);
    return { policy: publicPolicy(row) };
  });
}

async function lockPolicy(tx: Queryable, tenantId: string, id: string, expectedVersion: number): Promise<PolicyRow> {
  const row = (await tx.query<PolicyRow>(`select ${POLICY_COLUMNS} from "CommunicationApprovalPolicy" where "tenantId" = $1 and id = $2 for update`, [tenantId, id])).rows[0];
  if (!row) throw new ApprovalPolicyError("POLICY_NOT_FOUND");
  if (row.archivedAt) throw new ApprovalPolicyError("POLICY_ARCHIVED");
  if (Number(row.version) !== expectedVersion) throw new ApprovalPolicyError("POLICY_VERSION_CONFLICT");
  return row;
}

export async function updateApprovalPolicy(user: ApprovalUser, id: string, body: unknown) {
  const tenantId = requireAdmin(user);
  const input = parse(updatePolicySchema, body);
  return inTenant(user, tenantId, async tx => {
    const before = await lockPolicy(tx, tenantId, id, input.expectedVersion);
    if (input.levels) {
      const missing = await approverErrors(tx, tenantId, input.levels);
      if (missing.length) throw new ApprovalPolicyError("APPROVER_NOT_FOUND", { errors: missing });
    }
    const set: Record<string, unknown> = {};
    if (input.name !== undefined) set.name = input.name;
    if (input.enabled !== undefined) set.enabled = input.enabled;
    if (input.priority !== undefined) set.priority = input.priority;
    if (input.conditions !== undefined) set.conditions = JSON.stringify(input.conditions);
    if (input.levels !== undefined) set.levels = JSON.stringify(input.levels);
    if (!Object.keys(set).length) return { policy: publicPolicy(before) };
    const columns = Object.keys(set);
    const row = (await tx.query<PolicyRow>(
      `update "CommunicationApprovalPolicy" set ${columns.map((c, i) => `"${c}" = $${i + 5}`).join(", ")}, "updatedBy" = $3, "updatedAt" = now()
       where "tenantId" = $1 and id = $2 and version = $4 and "archivedAt" is null
       returning ${POLICY_COLUMNS}`,
      [tenantId, id, user.id, input.expectedVersion, ...Object.values(set)],
    )).rows[0];
    if (!row) throw new ApprovalPolicyError("POLICY_VERSION_CONFLICT");
    await writeAuditRow(auditor(user), { action: "COMM_APPROVAL_POLICY_UPDATED", entityType: "COMMUNICATION_APPROVAL_POLICY", entityId: id, before: publicPolicy(before), after: publicPolicy(row) }, tx);
    return { policy: publicPolicy(row) };
  });
}

/** Policies are archived (disabled for good), never deleted: requests keep a snapshot of the rule. */
export async function archiveApprovalPolicy(user: ApprovalUser, id: string, body: unknown) {
  const tenantId = requireAdmin(user);
  const input = parse(archivePolicySchema, body);
  return inTenant(user, tenantId, async tx => {
    const before = await lockPolicy(tx, tenantId, id, input.expectedVersion);
    const row = (await tx.query<PolicyRow>(
      `update "CommunicationApprovalPolicy" set enabled = false, "archivedAt" = now(), "updatedBy" = $3, "updatedAt" = now()
       where "tenantId" = $1 and id = $2 and version = $4 and "archivedAt" is null
       returning ${POLICY_COLUMNS}`,
      [tenantId, id, user.id, input.expectedVersion],
    )).rows[0];
    if (!row) throw new ApprovalPolicyError("POLICY_VERSION_CONFLICT");
    await writeAuditRow(auditor(user), { action: "COMM_APPROVAL_POLICY_ARCHIVED", entityType: "COMMUNICATION_APPROVAL_POLICY", entityId: id, before: publicPolicy(before), after: publicPolicy(row) }, tx);
    return { policy: publicPolicy(row) };
  });
}

/** Enabled, unarchived policies of the workspace (evaluated at submit). */
export async function loadEnabledApprovalPolicies(tx: Queryable, tenantId: string): Promise<ApprovalPolicy[]> {
  const rows = (await tx.query<PolicyRow>(
    `select ${POLICY_COLUMNS} from "CommunicationApprovalPolicy" where "tenantId" = $1 and enabled = true and "archivedAt" is null order by priority asc, id asc`,
    [tenantId],
  )).rows;
  return rows.map(toPolicy);
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------
const REQUEST_COLUMNS = `id, "tenantId", "campaignId", "versionId", "contentHash", basis, "policyId", "policyVersion", "policySnapshot", level, "levelCount",
  "approverRule", status, "requestedBy", "decidedBy", "decidedAt", reason, "invalidatedAt", "invalidationReason", "createdAt", "updatedAt"`;

export type ApprovalRequestRow = {
  id: string;
  tenantId: string;
  campaignId: string;
  versionId: string;
  contentHash: string;
  basis: "POLICY" | "REQUESTED";
  policyId: string | null;
  policyVersion: number | null;
  policySnapshot: (Pick<ApprovalPolicy, "id" | "version" | "name" | "conditions" | "levels">) | null;
  level: number;
  levelCount: number;
  approverRule: ApproverRule;
  status: ApprovalRequestStatus;
  requestedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  invalidatedAt: string | null;
  invalidationReason: string | null;
  createdAt: string;
};

export function publicApprovalRequest(row: ApprovalRequestRow) {
  return {
    id: row.id,
    versionId: row.versionId,
    contentHash: row.contentHash,
    basis: row.basis,
    policyId: row.policyId,
    policyVersion: row.policyVersion,
    policyName: row.policySnapshot?.name ?? null,
    level: row.level,
    levelCount: row.levelCount,
    approverRule: row.approverRule,
    status: row.status,
    requestedBy: row.requestedBy,
    decidedBy: row.decidedBy,
    decidedAt: iso(row.decidedAt),
    reason: row.reason,
    invalidatedAt: iso(row.invalidatedAt),
    invalidationReason: row.invalidationReason,
    createdAt: iso(row.createdAt),
  };
}

const ANY_APPROVER: ApproverRule = { kind: "ANY_APPROVER" };

/** Opens one level. POLICY requests carry the policy id, version and a snapshot of its rule. */
export async function openApprovalRequest(tx: Queryable, input: {
  tenantId: string;
  campaignId: string;
  versionId: string;
  contentHash: string;
  policy: ApprovalPolicy | null;
  level: number;
  requestedBy: string;
}): Promise<ApprovalRequestRow> {
  const { policy } = input;
  const levelCount = policy ? policy.levels.length : 1;
  const rule = policy ? policy.levels[input.level - 1]?.approvers : ANY_APPROVER;
  if (!rule || input.level < 1 || input.level > levelCount) throw new Error("APPROVAL_LEVEL_INVALID");
  const snapshot = policy ? { id: policy.id, version: policy.version, name: policy.name, conditions: policy.conditions, levels: policy.levels } : null;
  return (await tx.query<ApprovalRequestRow>(
    `insert into "CommunicationApprovalRequest" (id, "tenantId", "campaignId", "versionId", "contentHash", basis, "policyId", "policyVersion", "policySnapshot", level, "levelCount", "approverRule", status, "requestedBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PENDING', $13, now(), now())
     returning ${REQUEST_COLUMNS}`,
    [randomUUID(), input.tenantId, input.campaignId, input.versionId, input.contentHash, policy ? "POLICY" : "REQUESTED", policy?.id ?? null, policy?.version ?? null,
      snapshot ? JSON.stringify(snapshot) : null, input.level, levelCount, JSON.stringify(rule), input.requestedBy],
  )).rows[0];
}

export async function loadPendingApprovalRequest(tx: Queryable, tenantId: string, campaignId: string): Promise<ApprovalRequestRow | null> {
  return (await tx.query<ApprovalRequestRow>(
    `select ${REQUEST_COLUMNS} from "CommunicationApprovalRequest" where "tenantId" = $1 and "campaignId" = $2 and status = 'PENDING' for update`,
    [tenantId, campaignId],
  )).rows[0] ?? null;
}

export async function listCampaignApprovalRequests(tx: Queryable, tenantId: string, campaignId: string): Promise<ApprovalRequestRow[]> {
  return (await tx.query<ApprovalRequestRow>(
    `select ${REQUEST_COLUMNS} from "CommunicationApprovalRequest" where "tenantId" = $1 and "campaignId" = $2 order by "createdAt" asc, level asc limit 500`,
    [tenantId, campaignId],
  )).rows;
}

/** The campaign an approval request belongs to (this workspace only), or null. */
export async function campaignIdForApprovalRequest(tx: Queryable, tenantId: string, requestId: string): Promise<string | null> {
  return (await tx.query<{ campaignId: string }>(
    `select "campaignId" from "CommunicationApprovalRequest" where "tenantId" = $1 and id = $2`,
    [tenantId, requestId],
  )).rows[0]?.campaignId ?? null;
}

/** People who approved earlier levels of this version (still valid). */
export async function earlierApprovers(tx: Queryable, tenantId: string, versionId: string, level: number): Promise<string[]> {
  if (level <= 1) return [];
  return (await tx.query<{ decidedBy: string }>(
    `select "decidedBy" from "CommunicationApprovalRequest" where "tenantId" = $1 and "versionId" = $2 and level < $3 and status = 'APPROVED' and "invalidatedAt" is null`,
    [tenantId, versionId, level],
  )).rows.map(r => r.decidedBy);
}

/** Records one decision; the status guard means two reviewers acting at once can't both win. */
export async function recordApprovalDecision(tx: Queryable, input: { tenantId: string; requestId: string; decision: "APPROVE" | "REJECT"; actorId: string; reason: string | null }): Promise<ApprovalRequestRow | null> {
  return (await tx.query<ApprovalRequestRow>(
    `update "CommunicationApprovalRequest" set status = $3, "decidedBy" = $4, "decidedAt" = now(), reason = $5, "updatedAt" = now()
     where "tenantId" = $1 and id = $2 and status = 'PENDING'
     returning ${REQUEST_COLUMNS}`,
    [input.tenantId, input.requestId, input.decision === "APPROVE" ? "APPROVED" : "REJECTED", input.actorId, input.reason],
  )).rows[0] ?? null;
}

/**
 * The campaign went back to DRAFT (withdrawn, reopened, or a material content/audience/schedule edit):
 * open levels are cancelled and valid approvals are marked invalidated. A resubmission is evaluated
 * again from scratch (spec §14: a material change invalidates approval).
 */
export async function closeApprovalRequests(tx: Queryable, tenantId: string, campaignId: string, reason: string): Promise<{ cancelled: ApprovalRequestRow[]; invalidated: ApprovalRequestRow[] }> {
  const why = reason.slice(0, 200);
  const cancelled = (await tx.query<ApprovalRequestRow>(
    `update "CommunicationApprovalRequest" set status = 'CANCELLED', reason = $3, "updatedAt" = now()
     where "tenantId" = $1 and "campaignId" = $2 and status = 'PENDING'
     returning ${REQUEST_COLUMNS}`,
    [tenantId, campaignId, why],
  )).rows;
  const invalidated = (await tx.query<ApprovalRequestRow>(
    `update "CommunicationApprovalRequest" set "invalidatedAt" = now(), "invalidationReason" = $3, "updatedAt" = now()
     where "tenantId" = $1 and "campaignId" = $2 and status = 'APPROVED' and "invalidatedAt" is null
     returning ${REQUEST_COLUMNS}`,
    [tenantId, campaignId, why],
  )).rows;
  return { cancelled, invalidated };
}

// ---------------------------------------------------------------------------------------------
// Notifications (existing notification system, on the request transaction)
// ---------------------------------------------------------------------------------------------
type CandidateRow = { id: string; roleId: string | null; rolePermissions: unknown; templates: unknown };

/**
 * Active workspace users who hold "Email campaigns: Approve" (admins included) and match the rule,
 * minus the excluded people (author, submitter, version author, earlier approvers). Role and the
 * user's/role's permission templates are read here; sales-group templates are not, so a right granted
 * only through a sales group gets no notification (the decision itself uses the full session rights).
 */
export async function approverCandidates(tx: Queryable, tenantId: string, rule: ApproverRule, exclude: readonly string[]): Promise<string[]> {
  const rows = (await tx.query<CandidateRow>(
    `select u.id, u."roleId", r.permissions as "rolePermissions",
            coalesce((select jsonb_agg(pt.permissions) from "PermissionTemplate" pt
                       where pt."tenantId" = $1 and pt."isActive" = true and pt.id in (u."permissionTemplateId", r."permissionTemplateId")), '[]'::jsonb) as templates
       from "User" u
       left join "Role" r on r.id = u."roleId" and r."tenantId" = $1
      where u."tenantId" = $1 and u."deletedAt" is null and u.status = 'ACTIVE'
      order by u.id limit 500`,
    [tenantId],
  )).rows;
  return rows.filter(row => {
    if (exclude.includes(row.id)) return false;
    const permissions = row.rolePermissions && typeof row.rolePermissions === "object" ? row.rolePermissions as Record<string, unknown> : null;
    const rights = campaignRightsFor({
      isTenantAdmin: isTenantAdminPermissions(permissions),
      isPartner: !!permissions?.isPartnerRole,
      role: { permissions },
      permissionTemplates: Array.isArray(row.templates) ? row.templates.map(p => ({ permissions: p })) : [],
    });
    return rights.approve && approverRuleAllows(rule, { id: row.id, roleId: row.roleId });
  }).map(row => row.id);
}

export async function notifyUsers(tx: Queryable, tenantId: string, userIds: readonly string[], message: { title: string; message: string; data: Record<string, unknown> }) {
  for (const userId of new Set(userIds)) {
    await createUserNotification({ tenantId, userId, title: message.title, message: message.message, data: message.data, category: "MARKETING" }, tx);
  }
}

// ---------------------------------------------------------------------------------------------
// Run-time recheck for WP-3F
// ---------------------------------------------------------------------------------------------
/**
 * Loads the approval evidence for one run (this workspace only) and applies the pure recheck. WP-3F calls
 * this at run start, in the transaction that would move the run out of PENDING, and HOLDS the run with the
 * returned reason when it isn't ok. `audienceCount` is the dynamic audience size, when known.
 */
export async function recheckRunApprovalForRun(tx: Queryable, input: { tenantId: string; campaignId: string; runVersionId: string; audienceCount?: number | null }): Promise<RunApprovalRecheck> {
  const campaign = (await tx.query<{ status: string; approvedVersionId: string | null; approvalBasis: string | null; approvedBy: string | null; engine: string }>(
    `select status, "approvedVersionId", "approvalBasis", "approvedBy", engine from "MarketingCampaign" where "tenantId" = $1 and id = $2`,
    [input.tenantId, input.campaignId],
  )).rows[0];
  if (!campaign || campaign.engine !== "COMM_V1") return { ok: false, reason: "CAMPAIGN_NOT_APPROVED" };
  const versions = (await tx.query<{ id: string; contentHash: string; content: Record<string, unknown> }>(
    `select id, "contentHash", content from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2 and id = any($3::text[])`,
    [input.tenantId, input.campaignId, [input.runVersionId, campaign.approvedVersionId].filter(Boolean)],
  )).rows;
  const runVersion = versions.find(v => v.id === input.runVersionId);
  if (!runVersion) return { ok: false, reason: "RUN_VERSION_NOT_APPROVED" };
  const approvedVersion = versions.find(v => v.id === campaign.approvedVersionId) ?? null;
  const requests = await listCampaignApprovalRequests(tx, input.tenantId, input.campaignId);
  return recheckRunApproval({
    campaign,
    approvedVersion,
    runVersion,
    requests: requests.map(r => ({ versionId: r.versionId, contentHash: r.contentHash, level: r.level, levelCount: r.levelCount, status: r.status, decidedBy: r.decidedBy, invalidatedAt: iso(r.invalidatedAt) })),
    audienceCount: input.audienceCount ?? null,
  });
}
