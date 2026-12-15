import { z } from "zod";
import { campaignContentHash } from "@/lib/communication-campaigns/version";
import type { CampaignRights } from "@/lib/communication-campaigns/state-machine";

// Communications P3 WP-3H (P3_PLAN §6.9; spec §14): campaign approval policies, approval requests bound
// to a campaign version's content hash, the separation-of-duties guard and the run-time recheck, as pure
// code (no database). The server side is src/lib/server/communication-approvals.ts; the database mirrors
// the request rules in migration 0193 (communication_approval_request_guard).
//
// Owner decisions applied:
// - P3-Q3: the "Email campaigns: Approve" right; nobody approves (or rejects) their own campaign: not its
//   author, not the person who submitted it, not the author of the frozen version, not the person who
//   opened the request. With two levels, the two approvers must be different people.
// - P3-Q4: no approvals by default and no platform review. Policies exist per workspace and are OFF by
//   default (a new policy is created disabled; with no enabled policy a submit goes straight to APPROVED).

export const APPROVAL_PURPOSES = ["MARKETING", "BUSINESS_COMMUNICATION", "TRANSACTIONAL"] as const;
export type ApprovalPurpose = (typeof APPROVAL_PURPOSES)[number];
export const MAX_APPROVAL_LEVELS = 2;

const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const idList = z.array(id).min(1).max(25).transform(list => [...new Set(list)]);

/** Who may decide one level. Every rule also needs the "Email campaigns: Approve" right. */
export const approverRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ANY_APPROVER") }).strict(),
  z.object({ kind: z.literal("ROLES"), roleIds: idList }).strict(),
  z.object({ kind: z.literal("USERS"), userIds: idList }).strict(),
]);
export type ApproverRule = z.infer<typeof approverRuleSchema>;

/**
 * When a policy applies. Every condition given must hold (AND); an empty object means "every campaign".
 * - purposes: the campaign's category (spec §9 purposes);
 * - minRecipients: the campaign's recipient count (the approved cap until WP-3D supplies an estimate)
 *   is at least this. An unknown count counts as matching (fail closed);
 * - minBudgetCredits: the campaign's credit budget is at least this. No budget counts as matching;
 * - recurringOnly: only recurring campaigns.
 */
export const policyConditionsSchema = z.object({
  purposes: z.array(z.enum(APPROVAL_PURPOSES)).min(1).max(APPROVAL_PURPOSES.length).transform(list => [...new Set(list)]).optional(),
  minRecipients: z.number().int().min(1).max(10_000_000).optional(),
  minBudgetCredits: z.number().int().min(1).max(1_000_000_000_000).optional(),
  recurringOnly: z.literal(true).optional(),
}).strict();
export type PolicyConditions = z.infer<typeof policyConditionsSchema>;

export const policyLevelsSchema = z.array(z.object({ approvers: approverRuleSchema }).strict()).min(1).max(MAX_APPROVAL_LEVELS);
export type PolicyLevel = z.infer<typeof policyLevelsSchema>[number];

const name = z.string().trim().min(1).max(120);

export const createPolicySchema = z.object({
  name,
  // Off by default (P3-Q4): a policy does nothing until an admin turns it on.
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  conditions: policyConditionsSchema.optional(),
  levels: policyLevelsSchema,
}).strict();
export type CreatePolicyInput = z.infer<typeof createPolicySchema>;

export const updatePolicySchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: name.optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  conditions: policyConditionsSchema.optional(),
  levels: policyLevelsSchema.optional(),
}).strict();
export type UpdatePolicyInput = z.infer<typeof updatePolicySchema>;

export const archivePolicySchema = z.object({ expectedVersion: z.number().int().min(1) }).strict();

export type ApprovalPolicy = {
  id: string;
  version: number;
  name: string;
  enabled: boolean;
  priority: number;
  conditions: PolicyConditions;
  levels: PolicyLevel[];
  archivedAt?: string | null;
};

/** What a policy is matched against: taken from the frozen campaign version at submit. */
export type ApprovalSubject = {
  category: string;
  recipientCount: number | null;
  budgetCredits: number | null;
  recurring: boolean;
};

export function policyMatches(policy: Pick<ApprovalPolicy, "conditions">, subject: ApprovalSubject): boolean {
  const c = policy.conditions ?? {};
  if (c.purposes && !c.purposes.includes(subject.category as ApprovalPurpose)) return false;
  if (c.minRecipients !== undefined && subject.recipientCount !== null && subject.recipientCount < c.minRecipients) return false;
  if (c.minBudgetCredits !== undefined && subject.budgetCredits !== null && subject.budgetCredits < c.minBudgetCredits) return false;
  if (c.recurringOnly && !subject.recurring) return false;
  return true;
}

/**
 * The policy that applies, or null (= no approval, P3-Q4). Only enabled, unarchived policies count. When
 * several match, the strictest wins: more levels first, then the lower priority number, then the id (so
 * the choice is deterministic).
 */
export function selectApprovalPolicy(policies: readonly ApprovalPolicy[], subject: ApprovalSubject): ApprovalPolicy | null {
  const matching = policies.filter(p => p.enabled && !p.archivedAt && Array.isArray(p.levels) && p.levels.length > 0 && policyMatches(p, subject));
  matching.sort((a, b) => b.levels.length - a.levels.length || a.priority - b.priority || a.id.localeCompare(b.id));
  return matching[0] ?? null;
}

/** Subject of a frozen campaign version (version.ts content). */
export function approvalSubjectFromVersion(content: { category?: unknown; caps?: { maxRecipients?: unknown; budgetCredits?: unknown } | null; schedule?: { recurrence?: unknown } | null }, estimatedRecipients: number | null = null): ApprovalSubject {
  const num = (value: unknown) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value)));
  const cap = num(content.caps?.maxRecipients);
  // The larger of the estimate and the cap: approval is about the most that may be sent.
  const recipientCount = estimatedRecipients !== null && cap !== null ? Math.max(estimatedRecipients, cap) : (estimatedRecipients ?? cap);
  return {
    category: typeof content.category === "string" ? content.category : "MARKETING",
    recipientCount,
    budgetCredits: num(content.caps?.budgetCredits),
    recurring: !!content.schedule?.recurrence,
  };
}

// ---------------------------------------------------------------------------------------------
// Deciding one request level.
// ---------------------------------------------------------------------------------------------
export type ApprovalRequestStatus = "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";

export type ApprovalRequestState = {
  id: string;
  status: ApprovalRequestStatus;
  versionId: string;
  contentHash: string;
  level: number;
  levelCount: number;
  approverRule: ApproverRule;
  requestedBy: string;
};

export type ApprovalActor = { id: string; roleId: string | null; rights: CampaignRights };

export type ApprovalDecisionErrorCode =
  | "FORBIDDEN"
  | "APPROVAL_NOT_PENDING"
  | "APPROVAL_STALE"
  | "SELF_APPROVAL_FORBIDDEN"
  | "NOT_DESIGNATED_APPROVER"
  | "APPROVER_ALREADY_DECIDED"
  | "REASON_REQUIRED";

export type ApprovalDecisionContext = {
  request: ApprovalRequestState;
  campaign: { createdBy: string | null; submittedBy: string | null; currentVersionId: string | null };
  /** The campaign's current frozen version (id, hash, author). */
  version: { id: string; contentHash: string; createdBy: string | null } | null;
  /** Who approved earlier levels of this request chain (same version, not invalidated). */
  earlierApprovers: readonly string[];
  actor: ApprovalActor;
  decision: "APPROVE" | "REJECT";
  reason?: string | null;
};

export type ApprovalDecision = { ok: true; final: boolean } | { ok: false; code: ApprovalDecisionErrorCode };

/** Whether the rule names this person (the Approve right is checked separately). */
export function approverRuleAllows(rule: ApproverRule, actor: Pick<ApprovalActor, "id" | "roleId">): boolean {
  if (rule.kind === "ANY_APPROVER") return true;
  if (rule.kind === "ROLES") return !!actor.roleId && rule.roleIds.includes(actor.roleId);
  return rule.userIds.includes(actor.id);
}

/** The people who may never decide this request (P3-Q3). */
export function ownersOf(context: Pick<ApprovalDecisionContext, "campaign" | "version" | "request">): string[] {
  return [context.campaign.createdBy, context.campaign.submittedBy, context.version?.createdBy ?? null, context.request.requestedBy]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

/**
 * Pure guard for one level, applied under the campaign row lock. Order: right (403) -> request still
 * pending (409) -> bound to the campaign's current version and hash (409) -> no self-decision (403) ->
 * approver rule (403) -> a different person per level (403) -> rejection reason (400).
 */
export function decideApprovalRequest(context: ApprovalDecisionContext): ApprovalDecision {
  const { request, actor } = context;
  if (!actor.rights.approve) return { ok: false, code: "FORBIDDEN" };
  if (request.status !== "PENDING") return { ok: false, code: "APPROVAL_NOT_PENDING" };
  if (!context.version || context.campaign.currentVersionId !== request.versionId || context.version.id !== request.versionId || context.version.contentHash !== request.contentHash) {
    return { ok: false, code: "APPROVAL_STALE" };
  }
  if (ownersOf(context).includes(actor.id)) return { ok: false, code: "SELF_APPROVAL_FORBIDDEN" };
  if (!approverRuleAllows(request.approverRule, actor)) return { ok: false, code: "NOT_DESIGNATED_APPROVER" };
  if (context.decision === "APPROVE" && context.earlierApprovers.includes(actor.id)) return { ok: false, code: "APPROVER_ALREADY_DECIDED" };
  if (context.decision === "REJECT" && !context.reason?.trim()) return { ok: false, code: "REASON_REQUIRED" };
  return { ok: true, final: context.decision === "REJECT" || request.level >= request.levelCount };
}

/** Whether this person could decide the request (used to fill the approval inbox and notifications). */
export function canDecideApprovalRequest(context: Omit<ApprovalDecisionContext, "decision" | "reason">): boolean {
  const result = decideApprovalRequest({ ...context, decision: "REJECT", reason: "inbox check" });
  return result.ok;
}

// ---------------------------------------------------------------------------------------------
// Run-time recheck (for WP-3F, at run start; plan §6.9, exit evidence item 6).
// ---------------------------------------------------------------------------------------------
export const RUN_STARTABLE_CAMPAIGN_STATUSES = ["APPROVED", "SCHEDULED", "RUNNING"] as const;

export type RunApprovalHoldReason =
  | "CAMPAIGN_NOT_APPROVED"
  | "APPROVED_VERSION_MISSING"
  | "RUN_VERSION_NOT_APPROVED"
  | "APPROVAL_HASH_MISMATCH"
  | "VERSION_CONTENT_HASH_INVALID"
  | "APPROVAL_INCOMPLETE"
  | "AUDIENCE_CAP_EXCEEDED";

export type RunApprovalRequestEvidence = {
  versionId: string;
  contentHash: string;
  level: number;
  levelCount: number;
  status: ApprovalRequestStatus;
  decidedBy: string | null;
  invalidatedAt: string | null;
};

export type RunApprovalEvidence = {
  campaign: { status: string; approvedVersionId: string | null; approvalBasis: string | null; approvedBy: string | null };
  /** The version the campaign's approval points at. */
  approvedVersion: { id: string; contentHash: string } | null;
  /** The version the run will send (MarketingCampaignRun.versionId), with its stored content. */
  runVersion: { id: string; contentHash: string; content: Record<string, unknown> };
  /** Every approval request row of the campaign (any version). */
  requests: readonly RunApprovalRequestEvidence[];
  /** The run's audience size once known (dynamic audiences); compared with the approved cap. */
  audienceCount?: number | null;
};

export type RunApprovalRecheck = { ok: true; basis: string; contentHash: string } | { ok: false; reason: RunApprovalHoldReason };

/**
 * The run may start only if this returns ok. Otherwise WP-3F holds the run (HELD, reason as given) and
 * starts nothing. Checks, in order:
 * 1. the campaign is in a startable state with an approval basis;
 * 2. the approval points at an existing version, and it is the run's version;
 * 3. the approved hash equals the run version's hash, and that hash is the SHA-256 of the stored content
 *    (a changed or tampered version is never sent);
 * 4. for a reviewed approval (POLICY or REQUESTED), every level from 1 to levelCount is APPROVED for that
 *    version and hash, not invalidated, each by a different person, the last one by campaign.approvedBy;
 * 5. a known audience count is within the approved version's maxRecipients (never silently truncated).
 */
export function recheckRunApproval(evidence: RunApprovalEvidence): RunApprovalRecheck {
  const { campaign, approvedVersion, runVersion } = evidence;
  if (!(RUN_STARTABLE_CAMPAIGN_STATUSES as readonly string[]).includes(campaign.status) || !campaign.approvalBasis || !campaign.approvedVersionId) {
    return { ok: false, reason: "CAMPAIGN_NOT_APPROVED" };
  }
  if (!approvedVersion || approvedVersion.id !== campaign.approvedVersionId) return { ok: false, reason: "APPROVED_VERSION_MISSING" };
  if (runVersion.id !== approvedVersion.id) return { ok: false, reason: "RUN_VERSION_NOT_APPROVED" };
  if (approvedVersion.contentHash !== runVersion.contentHash) return { ok: false, reason: "APPROVAL_HASH_MISMATCH" };
  if (campaignContentHash(runVersion.content) !== runVersion.contentHash) return { ok: false, reason: "VERSION_CONTENT_HASH_INVALID" };

  if (campaign.approvalBasis === "POLICY" || campaign.approvalBasis === "REQUESTED") {
    const approved = evidence.requests.filter(r => r.versionId === runVersion.id && r.contentHash === runVersion.contentHash && r.status === "APPROVED" && !r.invalidatedAt && r.decidedBy);
    const levelCount = approved[0]?.levelCount ?? 0;
    const byLevel = new Map(approved.map(r => [r.level, r]));
    const complete = levelCount >= 1
      && approved.every(r => r.levelCount === levelCount)
      && Array.from({ length: levelCount }, (_, i) => byLevel.get(i + 1)).every(Boolean)
      && new Set(approved.map(r => r.decidedBy)).size === approved.length
      && byLevel.get(levelCount)?.decidedBy === campaign.approvedBy;
    // A legacy WP-3A requested review (approved before WP-3H wrote request rows) is complete when its
    // approver is recorded; the DB guard already refused self-approval on that row.
    const preRequestReview = campaign.approvalBasis === "REQUESTED" && evidence.requests.length === 0 && !!campaign.approvedBy;
    if (!complete && !preRequestReview) return { ok: false, reason: "APPROVAL_INCOMPLETE" };
  }

  const caps = (runVersion.content as { caps?: { maxRecipients?: unknown } }).caps;
  const cap = caps?.maxRecipients === null || caps?.maxRecipients === undefined ? null : Number(caps.maxRecipients);
  if (evidence.audienceCount !== null && evidence.audienceCount !== undefined && cap !== null && Number.isFinite(cap) && evidence.audienceCount > cap) {
    return { ok: false, reason: "AUDIENCE_CAP_EXCEEDED" };
  }
  return { ok: true, basis: campaign.approvalBasis, contentHash: runVersion.contentHash };
}
