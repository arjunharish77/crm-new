import { describe, expect, it } from "vitest";
import {
  approvalSubjectFromVersion,
  canDecideApprovalRequest,
  createPolicySchema,
  decideApprovalRequest,
  policyMatches,
  recheckRunApproval,
  selectApprovalPolicy,
  updatePolicySchema,
  type ApprovalDecisionContext,
  type ApprovalPolicy,
  type RunApprovalEvidence,
} from "@/lib/communication-approvals/policy";
import { campaignContentHash, campaignVersionContent } from "@/lib/communication-campaigns/version";

// Communications P3 WP-3H (P3_PLAN §6.9): pure policy evaluation, the per-level decision guard (no
// self-approval at any level, approver rules, a different person per level, bound to the version hash)
// and the run-time recheck WP-3F calls at run start.

const policy = (over: Partial<ApprovalPolicy> = {}): ApprovalPolicy => ({ id: "p1", version: 1, name: "Big sends", enabled: true, priority: 100, conditions: {}, levels: [{ approvers: { kind: "ANY_APPROVER" } }], ...over });
const subject = { category: "MARKETING", recipientCount: 5000, budgetCredits: null, recurring: false };

describe("policies: off by default, matching and selection", () => {
  it("a new policy is disabled unless enabled is given; bodies are strict; 1-2 levels only", () => {
    const parsed = createPolicySchema.parse({ name: "All campaigns", levels: [{ approvers: { kind: "ANY_APPROVER" } }] });
    expect(parsed.enabled).toBeUndefined(); // stored as false (communication-approvals.ts)
    expect(createPolicySchema.safeParse({ name: "x", levels: [] }).success).toBe(false);
    expect(createPolicySchema.safeParse({ name: "x", levels: Array(3).fill({ approvers: { kind: "ANY_APPROVER" } }) }).success).toBe(false);
    expect(createPolicySchema.safeParse({ name: "x", tenantId: "t-b", levels: [{ approvers: { kind: "ANY_APPROVER" } }] }).success).toBe(false);
    expect(createPolicySchema.safeParse({ name: "x", conditions: { platformReview: true }, levels: [{ approvers: { kind: "ANY_APPROVER" } }] }).success).toBe(false);
    expect(createPolicySchema.safeParse({ name: "x", levels: [{ approvers: { kind: "USERS", userIds: [] } }] }).success).toBe(false);
    expect(updatePolicySchema.safeParse({ enabled: true }).success).toBe(false); // expectedVersion required
  });

  it("no enabled policy means no approval (P3-Q4)", () => {
    expect(selectApprovalPolicy([], subject)).toBeNull();
    expect(selectApprovalPolicy([policy({ enabled: false })], subject)).toBeNull();
    expect(selectApprovalPolicy([policy({ archivedAt: "2026-12-01T00:00:00Z" })], subject)).toBeNull();
  });

  it("an empty condition set applies to every campaign; purposes, recipient count, budget and recurring narrow it", () => {
    expect(policyMatches(policy(), subject)).toBe(true);
    expect(policyMatches(policy({ conditions: { purposes: ["MARKETING"] } }), subject)).toBe(true);
    expect(policyMatches(policy({ conditions: { purposes: ["TRANSACTIONAL"] } }), subject)).toBe(false);
    expect(policyMatches(policy({ conditions: { minRecipients: 5000 } }), subject)).toBe(true);
    expect(policyMatches(policy({ conditions: { minRecipients: 5001 } }), subject)).toBe(false);
    // An unknown count fails closed: the policy applies.
    expect(policyMatches(policy({ conditions: { minRecipients: 10 } }), { ...subject, recipientCount: null })).toBe(true);
    expect(policyMatches(policy({ conditions: { minBudgetCredits: 100 } }), { ...subject, budgetCredits: 99 })).toBe(false);
    expect(policyMatches(policy({ conditions: { recurringOnly: true } }), subject)).toBe(false);
    expect(policyMatches(policy({ conditions: { purposes: ["MARKETING"], minRecipients: 1000 } }), subject)).toBe(true);
  });

  it("the strictest matching policy wins (more levels, then priority, then id)", () => {
    const one = policy({ id: "a", priority: 1 });
    const two = policy({ id: "b", priority: 500, levels: [{ approvers: { kind: "ANY_APPROVER" } }, { approvers: { kind: "USERS", userIds: ["u-cfo"] } }] });
    expect(selectApprovalPolicy([one, two], subject)?.id).toBe("b");
    expect(selectApprovalPolicy([policy({ id: "z", priority: 5 }), policy({ id: "y", priority: 5 })], subject)?.id).toBe("y");
    expect(selectApprovalPolicy([policy({ id: "c", priority: 9 }), policy({ id: "d", priority: 2 })], subject)?.id).toBe("d");
  });

  it("the subject comes from the frozen version: category, the larger of estimate and cap, budget, recurrence", () => {
    const content = campaignVersionContent({ category: "MARKETING", maxRecipients: 2000, budgetCredits: "300" });
    expect(approvalSubjectFromVersion(content)).toEqual({ category: "MARKETING", recipientCount: 2000, budgetCredits: 300, recurring: false });
    expect(approvalSubjectFromVersion(content, 2500).recipientCount).toBe(2500);
    expect(approvalSubjectFromVersion(campaignVersionContent({}), null).recipientCount).toBeNull();
    expect(approvalSubjectFromVersion(campaignVersionContent({ recurrence: { freq: "WEEKLY" } })).recurring).toBe(true);
  });
});

describe("deciding a level", () => {
  const HASH = "a".repeat(64);
  const base = (over: Partial<ApprovalDecisionContext> = {}): ApprovalDecisionContext => ({
    request: { id: "r1", status: "PENDING", versionId: "v1", contentHash: HASH, level: 1, levelCount: 2, approverRule: { kind: "ANY_APPROVER" }, requestedBy: "u-sub" },
    campaign: { createdBy: "u-author", submittedBy: "u-sub", currentVersionId: "v1" },
    version: { id: "v1", contentHash: HASH, createdBy: "u-vauthor" },
    earlierApprovers: [],
    actor: { id: "u-apr", roleId: "role-apr", rights: { manage: false, approve: true } },
    decision: "APPROVE",
    ...over,
  });

  it("a level-1 approval of a two-level policy is not final; level 2 is", () => {
    expect(decideApprovalRequest(base())).toEqual({ ok: true, final: false });
    expect(decideApprovalRequest(base({ request: { ...base().request, level: 2 } }))).toEqual({ ok: true, final: true });
    expect(decideApprovalRequest(base({ decision: "REJECT", reason: "no" }))).toEqual({ ok: true, final: true });
  });

  it("no self-approval at either level: author, submitter, version author and requester are refused (approve and reject)", () => {
    for (const level of [1, 2]) {
      for (const self of ["u-author", "u-sub", "u-vauthor"]) {
        const ctx = base({ request: { ...base().request, level }, actor: { id: self, roleId: null, rights: { manage: true, approve: true } } });
        expect(decideApprovalRequest(ctx), `${self} level ${level}`).toEqual({ ok: false, code: "SELF_APPROVAL_FORBIDDEN" });
        expect(decideApprovalRequest({ ...ctx, decision: "REJECT", reason: "x" })).toEqual({ ok: false, code: "SELF_APPROVAL_FORBIDDEN" });
      }
    }
  });

  it("the same person can't approve two levels", () => {
    const ctx = base({ request: { ...base().request, level: 2 }, earlierApprovers: ["u-apr"] });
    expect(decideApprovalRequest(ctx)).toEqual({ ok: false, code: "APPROVER_ALREADY_DECIDED" });
  });

  it("needs the Approve right, the level's approver rule, a pending request and a rejection reason", () => {
    expect(decideApprovalRequest(base({ actor: { id: "u-x", roleId: null, rights: { manage: true, approve: false } } }))).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(decideApprovalRequest(base({ request: { ...base().request, approverRule: { kind: "USERS", userIds: ["u-cfo"] } } }))).toEqual({ ok: false, code: "NOT_DESIGNATED_APPROVER" });
    expect(decideApprovalRequest(base({ request: { ...base().request, approverRule: { kind: "USERS", userIds: ["u-apr"] } } })).ok).toBe(true);
    expect(decideApprovalRequest(base({ request: { ...base().request, approverRule: { kind: "ROLES", roleIds: ["role-apr"] } } })).ok).toBe(true);
    expect(decideApprovalRequest(base({ request: { ...base().request, approverRule: { kind: "ROLES", roleIds: ["role-other"] } } }))).toEqual({ ok: false, code: "NOT_DESIGNATED_APPROVER" });
    expect(decideApprovalRequest(base({ request: { ...base().request, status: "CANCELLED" } }))).toEqual({ ok: false, code: "APPROVAL_NOT_PENDING" });
    expect(decideApprovalRequest(base({ decision: "REJECT", reason: "  " }))).toEqual({ ok: false, code: "REASON_REQUIRED" });
  });

  it("is bound to the version hash: a changed version or hash makes the request stale", () => {
    expect(decideApprovalRequest(base({ campaign: { ...base().campaign, currentVersionId: "v2" } }))).toEqual({ ok: false, code: "APPROVAL_STALE" });
    expect(decideApprovalRequest(base({ version: { id: "v1", contentHash: "b".repeat(64), createdBy: "u-vauthor" } }))).toEqual({ ok: false, code: "APPROVAL_STALE" });
    expect(decideApprovalRequest(base({ version: null }))).toEqual({ ok: false, code: "APPROVAL_STALE" });
  });

  it("canDecideApprovalRequest filters the inbox the same way", () => {
    const { decision: _d, reason: _r, ...ctx } = base();
    expect(canDecideApprovalRequest(ctx)).toBe(true);
    expect(canDecideApprovalRequest({ ...ctx, actor: { ...ctx.actor, id: "u-author" } })).toBe(false);
  });
});

describe("run-time recheck (WP-3F calls this at run start)", () => {
  const content = campaignVersionContent({ subject: "Hi", body: "Hello", audienceType: "LEAD_LIST", audienceConfig: { leadListId: "l1" }, maxRecipients: 1000 });
  const hash = campaignContentHash(content);
  const evidence = (over: Partial<RunApprovalEvidence> = {}): RunApprovalEvidence => ({
    campaign: { status: "SCHEDULED", approvedVersionId: "v1", approvalBasis: "NO_POLICY", approvedBy: null },
    approvedVersion: { id: "v1", contentHash: hash },
    runVersion: { id: "v1", contentHash: hash, content: content as unknown as Record<string, unknown> },
    requests: [],
    ...over,
  });
  const approvedLevel = (level: number, levelCount: number, decidedBy: string, over: Record<string, unknown> = {}) => ({ versionId: "v1", contentHash: hash, level, levelCount, status: "APPROVED" as const, decidedBy, invalidatedAt: null, ...over });

  it("ok when the approved hash equals the run version's hash and matches its content", () => {
    expect(recheckRunApproval(evidence())).toEqual({ ok: true, basis: "NO_POLICY", contentHash: hash });
  });

  it("holds the run when the campaign isn't approved, the run's version isn't the approved one, or the hashes differ", () => {
    expect(recheckRunApproval(evidence({ campaign: { status: "DRAFT", approvedVersionId: null, approvalBasis: null, approvedBy: null } }))).toEqual({ ok: false, reason: "CAMPAIGN_NOT_APPROVED" });
    expect(recheckRunApproval(evidence({ campaign: { status: "PAUSED", approvedVersionId: "v1", approvalBasis: "NO_POLICY", approvedBy: null } }))).toEqual({ ok: false, reason: "CAMPAIGN_NOT_APPROVED" });
    expect(recheckRunApproval(evidence({ approvedVersion: null }))).toEqual({ ok: false, reason: "APPROVED_VERSION_MISSING" });
    expect(recheckRunApproval(evidence({ runVersion: { id: "v2", contentHash: hash, content: content as unknown as Record<string, unknown> } }))).toEqual({ ok: false, reason: "RUN_VERSION_NOT_APPROVED" });
    expect(recheckRunApproval(evidence({ approvedVersion: { id: "v1", contentHash: "c".repeat(64) } }))).toEqual({ ok: false, reason: "APPROVAL_HASH_MISMATCH" });
  });

  it("holds the run when the stored content no longer hashes to the stored hash", () => {
    const tampered = { ...(content as unknown as Record<string, unknown>), body: "Changed" };
    expect(recheckRunApproval(evidence({ runVersion: { id: "v1", contentHash: hash, content: tampered } }))).toEqual({ ok: false, reason: "VERSION_CONTENT_HASH_INVALID" });
  });

  it("a policy approval needs every level approved for that hash, by different people, the last by the campaign's approver", () => {
    const campaign = { status: "APPROVED", approvedVersionId: "v1", approvalBasis: "POLICY", approvedBy: "u-2" };
    expect(recheckRunApproval(evidence({ campaign, requests: [approvedLevel(1, 2, "u-1"), approvedLevel(2, 2, "u-2")] })).ok).toBe(true);
    expect(recheckRunApproval(evidence({ campaign, requests: [approvedLevel(1, 2, "u-1")] }))).toEqual({ ok: false, reason: "APPROVAL_INCOMPLETE" });
    expect(recheckRunApproval(evidence({ campaign, requests: [approvedLevel(1, 2, "u-2"), approvedLevel(2, 2, "u-2")] }))).toEqual({ ok: false, reason: "APPROVAL_INCOMPLETE" });
    expect(recheckRunApproval(evidence({ campaign, requests: [approvedLevel(1, 2, "u-1"), approvedLevel(2, 2, "u-2", { invalidatedAt: "2026-12-14T00:00:00Z" })] }))).toEqual({ ok: false, reason: "APPROVAL_INCOMPLETE" });
    // Approvals of another hash (an earlier version) never count.
    expect(recheckRunApproval(evidence({ campaign, requests: [approvedLevel(1, 2, "u-1", { contentHash: "d".repeat(64) }), approvedLevel(2, 2, "u-2", { contentHash: "d".repeat(64) })] }))).toEqual({ ok: false, reason: "APPROVAL_INCOMPLETE" });
    expect(recheckRunApproval(evidence({ campaign: { ...campaign, approvedBy: "u-9" }, requests: [approvedLevel(1, 2, "u-1"), approvedLevel(2, 2, "u-2")] }))).toEqual({ ok: false, reason: "APPROVAL_INCOMPLETE" });
  });

  it("a requested review needs its one level; a pre-WP-3H review with a recorded approver still counts", () => {
    const campaign = { status: "APPROVED", approvedVersionId: "v1", approvalBasis: "REQUESTED", approvedBy: "u-1" };
    expect(recheckRunApproval(evidence({ campaign, requests: [approvedLevel(1, 1, "u-1")] })).ok).toBe(true);
    expect(recheckRunApproval(evidence({ campaign, requests: [] })).ok).toBe(true);
    expect(recheckRunApproval(evidence({ campaign: { ...campaign, approvedBy: null }, requests: [] }))).toEqual({ ok: false, reason: "APPROVAL_INCOMPLETE" });
  });

  it("a known audience above the approved cap is held, never truncated", () => {
    expect(recheckRunApproval(evidence({ audienceCount: 1000 })).ok).toBe(true);
    expect(recheckRunApproval(evidence({ audienceCount: 1001 }))).toEqual({ ok: false, reason: "AUDIENCE_CAP_EXCEEDED" });
  });
});
