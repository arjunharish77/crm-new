// Communications P3 WP-3A (P3_PLAN §6.1; spec §14): the campaign state machine for engine (COMM_V1)
// campaigns, as pure code. Browser-safe: no server or database imports.
//
// The ONE guarded transition function on the server (src/lib/server/communication-campaigns.ts
// transitionCampaign) calls decideCampaignTransition under the campaign's row lock. The database mirrors
// CAMPAIGN_TRANSITIONS in the guard trigger of migration 0186 (between the BEGIN/END CAMPAIGN_TRANSITIONS
// markers); tests/comm-campaign-state.test.ts checks that both lists are equal.
//
// Owner decisions applied:
// - P3-Q3: rights "Email campaigns: Manage" and "Email campaigns: Approve"; no self-approval (the
//   campaign's author, the person who submitted it and the author of the frozen version may not approve
//   or reject it). Workspace admins hold both rights but are not exempt from the self-approval rule.
// - P3-Q4: no approvals by default. A submitted campaign goes VALIDATING -> APPROVED with basis NO_POLICY
//   unless the submitter asks for a review (basis REQUESTED). Approval policies are WP-3H.
// - Execution (RUNNING) is P3 WP-3F (communication-campaign-execution.ts): a person launches ("send now",
//   which creates a run) or resumes; the scheduler's due run starts it through the system action
//   occurrence_started. Every message still goes through the P2 WP-J send intent (entry point CAMPAIGN).
//   EXECUTION_NOT_AVAILABLE stays as a code for callers that refuse execution (none in the pure guard).

export const CAMPAIGN_STATUSES = [
  "DRAFT", "VALIDATING", "PENDING_APPROVAL", "APPROVED", "REJECTED", "SCHEDULED", "RUNNING",
  "COMPLETED", "PARTIAL", "FAILED", "PAUSED", "CANCELLED",
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const TERMINAL_CAMPAIGN_STATUSES: readonly CampaignStatus[] = ["COMPLETED", "PARTIAL", "FAILED", "CANCELLED"];

/** spec §14 / P3_PLAN §6.1 table. Mirrored by migration 0186 (marketing_campaign_guard). */
export const CAMPAIGN_TRANSITIONS: Readonly<Record<CampaignStatus, readonly CampaignStatus[]>> = {
  DRAFT: ["VALIDATING", "CANCELLED"],
  VALIDATING: ["DRAFT", "PENDING_APPROVAL", "APPROVED"],
  PENDING_APPROVAL: ["APPROVED", "REJECTED", "DRAFT"],
  REJECTED: ["DRAFT"],
  APPROVED: ["SCHEDULED", "RUNNING", "DRAFT", "CANCELLED"],
  // FAILED: system only (occurrence_missed): a one-time campaign whose only occurrence was skipped
  // (coordinator ruling, 14 Dec 2026; WP-3E materializer). No person can ask for it.
  SCHEDULED: ["RUNNING", "PAUSED", "CANCELLED", "DRAFT", "FAILED"],
  RUNNING: ["SCHEDULED", "COMPLETED", "PARTIAL", "FAILED", "PAUSED", "CANCELLED"],
  PAUSED: ["RUNNING", "SCHEDULED", "CANCELLED"],
  COMPLETED: [],
  PARTIAL: [],
  FAILED: [],
  CANCELLED: [],
};

export function isCampaignStatus(value: unknown): value is CampaignStatus {
  return typeof value === "string" && (CAMPAIGN_STATUSES as readonly string[]).includes(value);
}

export function campaignTransitionAllowed(from: CampaignStatus, to: CampaignStatus): boolean {
  return CAMPAIGN_TRANSITIONS[from]?.includes(to) ?? false;
}

// ---------------------------------------------------------------------------------------------
// Rights (P3-Q3), stored as role switches like the existing "voiceBotBulkCalls" right:
// Role.permissions.emailCampaignsManage / .emailCampaignsApprove (true = granted), and the same keys on
// the role's or user's permission templates. Missing = not granted (fail closed). Workspace admins
// hold both. Partners and platform-admin flags never grant them.
// ---------------------------------------------------------------------------------------------
export const CAMPAIGN_RIGHTS = {
  manage: { key: "emailCampaignsManage", label: "Email campaigns: Manage", description: "Create, edit, submit, schedule, pause and cancel email campaigns." },
  approve: { key: "emailCampaignsApprove", label: "Email campaigns: Approve", description: "Approve or reject email campaigns others submitted for review. Nobody can approve their own." },
} as const;
export type CampaignRight = keyof typeof CAMPAIGN_RIGHTS;
export type CampaignRightKey = (typeof CAMPAIGN_RIGHTS)[CampaignRight]["key"];

type PermissionCarrier = { permissions?: unknown } | null | undefined;
export type CampaignRightsUser = {
  isTenantAdmin?: boolean | null;
  isPartner?: boolean | null;
  role?: PermissionCarrier | string | null;
  permissionTemplates?: PermissionCarrier[] | null;
};
export type CampaignRights = { manage: boolean; approve: boolean };

function granted(carrier: PermissionCarrier | string | null | undefined, key: CampaignRightKey) {
  if (!carrier || typeof carrier !== "object") return false;
  const permissions = (carrier as { permissions?: unknown }).permissions;
  return !!permissions && typeof permissions === "object" && (permissions as Record<string, unknown>)[key] === true;
}

export function campaignRightsFor(user: CampaignRightsUser | null | undefined): CampaignRights {
  if (!user || user.isPartner) return { manage: false, approve: false };
  if (user.isTenantAdmin) return { manage: true, approve: true };
  const carriers = [user.role, ...(Array.isArray(user.permissionTemplates) ? user.permissionTemplates : [])];
  return {
    manage: carriers.some(carrier => granted(carrier, CAMPAIGN_RIGHTS.manage.key)),
    approve: carriers.some(carrier => granted(carrier, CAMPAIGN_RIGHTS.approve.key)),
  };
}

/** The same rights keyed by role switch, for the WP-A registry's ROLE_RIGHT rules (CommunicationActor.rights). */
export function campaignRoleRightsFor(user: CampaignRightsUser | null | undefined): Record<CampaignRightKey, boolean> {
  const rights = campaignRightsFor(user);
  return { [CAMPAIGN_RIGHTS.manage.key]: rights.manage, [CAMPAIGN_RIGHTS.approve.key]: rights.approve } as Record<CampaignRightKey, boolean>;
}

// ---------------------------------------------------------------------------------------------
// Actions a person can ask for, and the system outcomes (never exposed on a route).
// ---------------------------------------------------------------------------------------------
export const CAMPAIGN_USER_ACTIONS = ["submit", "approve", "reject", "withdraw", "reopen", "schedule", "launch", "pause", "resume", "cancel"] as const;
export type CampaignUserAction = (typeof CAMPAIGN_USER_ACTIONS)[number];
export type CampaignSystemAction = "validation_failed" | "validation_passed" | "edit" | "run_completed" | "run_partial" | "run_failed" | "occurrences_remain" | "occurrence_missed" | "occurrence_started";
export type CampaignAction = CampaignUserAction | CampaignSystemAction;

export const CAMPAIGN_ACTION_RIGHT: Record<CampaignUserAction, CampaignRight> = {
  submit: "manage", withdraw: "manage", reopen: "manage", schedule: "manage", launch: "manage",
  pause: "manage", resume: "manage", cancel: "manage", approve: "approve", reject: "approve",
};

// A material edit (PATCH) of a submitted campaign sends it back to DRAFT through the same function.
const ACTION_RIGHT: Partial<Record<CampaignAction, CampaignRight>> = { ...CAMPAIGN_ACTION_RIGHT, edit: "manage" };

export type CampaignTransitionErrorCode =
  | "FORBIDDEN"
  | "CAMPAIGN_VERSION_CONFLICT"
  | "INVALID_TRANSITION"
  | "SELF_APPROVAL_FORBIDDEN"
  | "EXECUTION_NOT_AVAILABLE"
  | "REASON_REQUIRED"
  | "SCHEDULE_REQUIRED"
  | "SCHEDULE_IN_PAST"
  | "VERSION_REQUIRED";

export type CampaignStateSnapshot = {
  status: CampaignStatus;
  lockVersion: number;
  createdBy: string | null;
  submittedBy: string | null;
  /** The author of the current frozen version (MarketingCampaignVersion.createdBy), if any. */
  currentVersionAuthor: string | null;
  currentVersionId: string | null;
  /** The approved version's schedule (version content), for schedule/resume. */
  scheduledAt: string | null;
  /** The status the campaign had before it was paused (SCHEDULED or RUNNING); null if unknown. */
  pausedFrom: CampaignStatus | null;
};

export type CampaignTransitionRequest = {
  action: CampaignAction;
  /** SYSTEM = a run outcome or the submit path's own validation step (no rights checked). */
  actor: { kind: "USER"; id: string; rights: CampaignRights } | { kind: "SYSTEM" };
  expectedLockVersion: number;
  reason?: string | null;
  /** submit only: the submitter asks for a review (P3-Q4: none by default). */
  requestApproval?: boolean;
  now: Date;
};

export type CampaignTransitionDecision =
  | { ok: true; from: CampaignStatus; to: CampaignStatus }
  | { ok: false; code: CampaignTransitionErrorCode };

/** The target status of an action from the current status, or null when the action doesn't apply. */
export function targetStatusFor(action: CampaignAction, state: Pick<CampaignStateSnapshot, "status" | "pausedFrom">, options: { requestApproval?: boolean } = {}): CampaignStatus | null {
  const { status } = state;
  switch (action) {
    case "submit": return status === "DRAFT" ? "VALIDATING" : null;
    case "validation_failed": return status === "VALIDATING" ? "DRAFT" : null;
    case "validation_passed": return status === "VALIDATING" ? (options.requestApproval ? "PENDING_APPROVAL" : "APPROVED") : null;
    case "approve": return status === "PENDING_APPROVAL" ? "APPROVED" : null;
    case "reject": return status === "PENDING_APPROVAL" ? "REJECTED" : null;
    case "withdraw": return status === "PENDING_APPROVAL" ? "DRAFT" : null;
    // Back to an editable draft: a rejected campaign, or an approved/scheduled one before any run.
    case "reopen":
    case "edit": return status === "REJECTED" || status === "APPROVED" || status === "SCHEDULED" || (action === "edit" && status === "PENDING_APPROVAL") ? "DRAFT" : null;
    case "schedule": return status === "APPROVED" ? "SCHEDULED" : null;
    case "launch": return status === "APPROVED" || status === "SCHEDULED" ? "RUNNING" : null;
    case "pause": return status === "SCHEDULED" || status === "RUNNING" ? "PAUSED" : null;
    case "resume": return status === "PAUSED" ? (state.pausedFrom === "SCHEDULED" ? "SCHEDULED" : "RUNNING") : null;
    case "cancel": return status === "DRAFT" || status === "APPROVED" || status === "SCHEDULED" || status === "RUNNING" || status === "PAUSED" ? "CANCELLED" : null;
    case "run_completed": return status === "RUNNING" ? "COMPLETED" : null;
    case "run_partial": return status === "RUNNING" ? "PARTIAL" : null;
    case "run_failed": return status === "RUNNING" ? "FAILED" : null;
    case "occurrences_remain": return status === "RUNNING" ? "SCHEDULED" : null;
    case "occurrence_missed": return status === "SCHEDULED" ? "FAILED" : null;
    // WP-3F: a due run starts (the scheduler's occurrence, or a launch's run) and the campaign runs.
    case "occurrence_started": return status === "SCHEDULED" || status === "APPROVED" ? "RUNNING" : null;
    default: return null;
  }
}

/**
 * Pure guard, applied under the row lock. Order: rights (403) -> optimistic version (409) -> the
 * transition table (409) -> separation of duties (403) -> per-action requirements -> execution (409).
 */
export function decideCampaignTransition(state: CampaignStateSnapshot, request: CampaignTransitionRequest): CampaignTransitionDecision {
  const { action, actor } = request;
  if (actor.kind === "USER") {
    const right = ACTION_RIGHT[action];
    if (!right) return { ok: false, code: "FORBIDDEN" }; // system outcomes are never a person's action
    if (!actor.rights[right]) return { ok: false, code: "FORBIDDEN" };
  }
  if (!Number.isInteger(request.expectedLockVersion) || request.expectedLockVersion !== state.lockVersion) {
    return { ok: false, code: "CAMPAIGN_VERSION_CONFLICT" };
  }
  const to = targetStatusFor(action, state, { requestApproval: request.requestApproval });
  if (!to || !campaignTransitionAllowed(state.status, to)) return { ok: false, code: "INVALID_TRANSITION" };

  if ((action === "approve" || action === "reject") && actor.kind === "USER") {
    const own = [state.createdBy, state.submittedBy, state.currentVersionAuthor].filter((id): id is string => !!id);
    if (own.includes(actor.id)) return { ok: false, code: "SELF_APPROVAL_FORBIDDEN" };
  }
  if (action === "reject" && !request.reason?.trim()) return { ok: false, code: "REASON_REQUIRED" };
  if (["VALIDATING", "PENDING_APPROVAL", "APPROVED"].includes(to) && !state.currentVersionId && action !== "submit") {
    return { ok: false, code: "VERSION_REQUIRED" };
  }
  if (to === "SCHEDULED" && action !== "occurrences_remain") {
    if (!state.scheduledAt) return { ok: false, code: "SCHEDULE_REQUIRED" };
    if (new Date(state.scheduledAt).getTime() <= request.now.getTime()) return { ok: false, code: "SCHEDULE_IN_PAST" };
  }
  return { ok: true, from: state.status, to };
}
