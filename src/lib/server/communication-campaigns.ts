import { randomBytes, randomUUID } from "crypto";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import type { Queryable } from "@/lib/db/query";
import { writeAuditRow } from "@/lib/server/audit-write";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { TemplateCatalogueError, markTemplateVersionUsed } from "@/lib/server/communication-template-catalogue";
import { AudienceServiceError, freezeAudienceDefinition } from "@/lib/server/communication-audiences";
import { CommGateError, evaluateCommunicationAction, loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { featureStateFromSnapshot, isCommunicationFeatureOn, type CommunicationActor } from "@/lib/communication-gates/registry";
import {
  TERMINAL_CAMPAIGN_STATUSES,
  campaignRightsFor,
  campaignRoleRightsFor,
  decideCampaignTransition,
  isCampaignStatus,
  type CampaignAction,
  type CampaignRights,
  type CampaignStateSnapshot,
  type CampaignStatus,
  type CampaignTransitionErrorCode,
  type CampaignUserAction,
} from "@/lib/communication-campaigns/state-machine";
import { audienceRefusal, sameAudience } from "@/lib/server/campaign-audience-access";
import { campaignContentHash, campaignVersionContent, CAMPAIGN_VERSION_SCHEMA, type CampaignDraft, type CampaignVersionContent } from "@/lib/communication-campaigns/version";
import { AB_VARIANT_KEYS, abDraftErrors, newAbSeed, type AbTestDraft } from "@/lib/communication-campaigns/ab-test";
import {
  cancelSchema,
  createCampaignSchema,
  transitionSchema,
  updateCampaignSchema,
  type CampaignAbTestInput,
  type CampaignAudienceInput,
  type CreateCampaignInput,
  type UpdateCampaignInput,
} from "@/lib/communication-campaigns/schemas";
import {
  approvalSubjectFromVersion,
  canDecideApprovalRequest,
  decideApprovalRequest,
  selectApprovalPolicy,
  type ApprovalDecisionErrorCode,
  type ApprovalPolicy,
} from "@/lib/communication-approvals/policy";
import {
  approverCandidates,
  campaignIdForApprovalRequest,
  closeApprovalRequests,
  earlierApprovers,
  loadEnabledApprovalPolicies,
  loadPendingApprovalRequest,
  notifyUsers,
  openApprovalRequest,
  publicApprovalRequest,
  recordApprovalDecision,
  type ApprovalRequestRow,
} from "@/lib/server/communication-approvals";
import { createLaunchRun, onCampaignCancelled, onCampaignPaused, onCampaignResumed, runStartChecks } from "@/lib/server/communication-campaign-run-control";
import { firstOccurrenceAfter, parseSchedule, validateSchedule } from "@/lib/communication-campaigns/schedule";
import { getTenantTimeZone } from "@/lib/server/date-format";

// Communications P3 WP-3A (P3_PLAN §6.1; spec §6 /campaigns, §14): engine (COMM_V1) email campaigns.
//
// - Rights (P3-Q3): "Email campaigns: Manage" / "Email campaigns: Approve" (state-machine.ts
//   CAMPAIGN_RIGHTS), applied through the WP-A action registry (communication.campaign.manage /
//   .approve) together with the feature keys COMMUNICATIONS_EMAIL + _BULK + _CAMPAIGNS (default off) and
//   the MARKETING module. Reading a campaign needs either right.
// - ONE guarded transition function (transitionCampaign): row lock, optimistic lockVersion, the pure
//   decideCampaignTransition, one UPDATE guarded by the expected lockVersion, one audit row. The database
//   mirrors the table, the self-approval rule and the frozen content (migration 0186 guard trigger).
// - Versions: submitting freezes the material draft into an immutable "MarketingCampaignVersion" with its
//   SHA-256 content hash (an unchanged resubmission reuses the current version).
// - No approvals by default (P3-Q4): submit goes VALIDATING -> APPROVED (basis NO_POLICY) unless an
//   enabled workspace approval policy matches the frozen version (WP-3H; basis POLICY, 1-2 levels) or the
//   submitter asks for a review (requestApproval: true; basis REQUESTED, one level). Either way an
//   approval request bound to the version's content hash is opened (communication-approvals.ts) and the
//   campaign waits in PENDING_APPROVAL; the last level's approval moves it to APPROVED. Going back to
//   DRAFT (withdraw, reopen, material edit) cancels open levels and invalidates given approvals.
// - Execution (P3 WP-3F): "launch" re-checks everything a run start checks (communication-campaign-run-
//   control.ts runStartChecks) and creates one DUE run; the execution job (communication-campaign-
//   execution.ts) starts it, expands it (WP-3D) and dispatches it in chunks through the P2 WP-J send intent.
//   Pause / cancel stop pending work and release the reservations of messages no claim has taken, resume
//   re-checks and continues: the run-control hooks run inside the same guarded transition (same transaction).
//   Nothing in this file writes a send intent or an outbox row itself.
//
// Every statement runs in withTransaction with app.tenant_id = the session's workspace (restricted
// runtime pool when ENFORCE_TENANT_RLS=true) and every query also names "tenantId" = the session's
// workspace: there is no cross-workspace read or write. The workspace never comes from the body.

export type CampaignUser = {
  id: string;
  tenantId?: string | null;
  roleId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: Array<{ permissions?: unknown }> | null;
};

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------
export const CAMPAIGN_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  INVALID_INPUT: 400,
  FORBIDDEN: 403,
  MODULE_DISABLED: 403,
  CAMPAIGN_NOT_FOUND: 404,
  VERSION_NOT_FOUND: 404,
  CAMPAIGN_ENGINE_MISMATCH: 409,
  CAMPAIGN_VERSION_CONFLICT: 409,
  CAMPAIGN_LOCKED: 409,
  INVALID_TRANSITION: 409,
  SELF_APPROVAL_FORBIDDEN: 403,
  EXECUTION_NOT_AVAILABLE: 409,
  REASON_REQUIRED: 400,
  SCHEDULE_REQUIRED: 409,
  SCHEDULE_IN_PAST: 409,
  VERSION_REQUIRED: 409,
  VALIDATION_FAILED: 422,
  REFERENCE_NOT_FOUND: 400,
  // WP-3H approval requests.
  APPROVAL_NOT_FOUND: 404,
  APPROVAL_NOT_PENDING: 409,
  APPROVAL_STALE: 409,
  NOT_DESIGNATED_APPROVER: 403,
  APPROVER_ALREADY_DECIDED: 403,
  // WP-3I A/B tests and resends.
  RUN_NOT_FOUND: 404,
  AB_NOT_CONFIGURED: 409,
  AB_TEST_NOT_FINISHED: 409,
  AB_WINDOW_OPEN: 409,
  AB_WINNER_ALREADY_CHOSEN: 409,
  AB_VARIANT_UNKNOWN: 400,
  RESEND_NOT_AVAILABLE: 409,
  RESEND_TOO_EARLY: 409,
  RESEND_IN_PROGRESS: 409,
  RESEND_CAVEAT_NOT_ACKNOWLEDGED: 400,
  RUN_NOT_CANCELLABLE: 409,
} as const;
export type CampaignErrorCode = keyof typeof CAMPAIGN_ERROR_STATUS;

export const CAMPAIGN_ERROR_MESSAGES: Record<CampaignErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  INVALID_INPUT: "Some of the details aren't valid.",
  FORBIDDEN: "You don't have the email campaign right this needs.",
  MODULE_DISABLED: "Marketing isn't turned on for this workspace.",
  CAMPAIGN_NOT_FOUND: "Campaign not found.",
  VERSION_NOT_FOUND: "Campaign version not found.",
  CAMPAIGN_ENGINE_MISMATCH: "This campaign is managed on the Marketing page.",
  CAMPAIGN_VERSION_CONFLICT: "Someone else changed this campaign. Reload it and try again.",
  CAMPAIGN_LOCKED: "This campaign can't be changed in its current state.",
  INVALID_TRANSITION: "That step isn't possible from the campaign's current state.",
  SELF_APPROVAL_FORBIDDEN: "You can't approve or reject a campaign you created or submitted. Ask another approver.",
  EXECUTION_NOT_AVAILABLE: "Sending campaigns isn't available yet.",
  REASON_REQUIRED: "Give a reason.",
  SCHEDULE_REQUIRED: "Set a send time before scheduling.",
  SCHEDULE_IN_PAST: "The send time has already passed. Edit the campaign and choose a later time.",
  VERSION_REQUIRED: "Submit the campaign first.",
  VALIDATION_FAILED: "The campaign isn't ready to submit.",
  REFERENCE_NOT_FOUND: "A chosen template, sender, list or view can't be used.",
  APPROVAL_NOT_FOUND: "This campaign has no approval waiting.",
  APPROVAL_NOT_PENDING: "This approval was already decided or withdrawn.",
  APPROVAL_STALE: "The campaign changed after this approval was requested. Reload it and review the current version.",
  NOT_DESIGNATED_APPROVER: "This approval rule names other approvers.",
  APPROVER_ALREADY_DECIDED: "You approved an earlier level of this campaign. Another approver must approve this level.",
  RUN_NOT_FOUND: "That send of the campaign wasn't found.",
  AB_NOT_CONFIGURED: "This campaign has no A/B test waiting for a choice.",
  AB_TEST_NOT_FINISHED: "The test versions are still being sent. Results and the choice come after that.",
  AB_WINDOW_OPEN: "The results window you chose hasn't ended yet. You can still choose now, but the results may change.",
  AB_WINNER_ALREADY_CHOSEN: "A version was already chosen for the remaining recipients.",
  AB_VARIANT_UNKNOWN: "That version isn't part of this campaign.",
  RESEND_NOT_AVAILABLE: "A resend isn't possible for this send.",
  RESEND_TOO_EARLY: "A resend can start 24 hours after the latest send at the earliest.",
  RESEND_IN_PROGRESS: "A resend of this send is already waiting or sending.",
  RESEND_CAVEAT_NOT_ACKNOWLEDGED: "Confirm that you understand opens are unreliable: some people who read the email will get it again.",
  RUN_NOT_CANCELLABLE: "Only a resend or the A/B remainder that hasn't finished can be cancelled here. Cancel the campaign to stop everything.",
};

/** Refusals of one chosen thing, said as themselves. The email campaign screen shows the same words at the field (VALIDATION_TEXT). */
export const CAMPAIGN_REFUSAL_WORDS: Record<string, string> = {
  TEMPLATE_NOT_APPROVED: "The chosen template isn't approved yet. Get it approved, or choose another one.",
  AUDIENCE_OPPORTUNITIES_NOT_OPEN: "Your role doesn't include opportunities, so you can't send to them. Choose another audience.",
  AUDIENCE_VIEW_NOT_OPEN: "You can't open the chosen view. Choose another one.",
  AUDIENCE_LIST_NOT_OPEN: "You can't open the chosen list. Choose another one.",
};

export function campaignErrorMessage(error: CampaignServiceError): string {
  const known = [...new Set((error.details?.errors ?? []).map(code => CAMPAIGN_REFUSAL_WORDS[code]).filter(Boolean))];
  return known.length ? known.join(" ") : CAMPAIGN_ERROR_MESSAGES[error.code];
}

export class CampaignServiceError extends Error {
  readonly status: number;
  constructor(readonly code: CampaignErrorCode, readonly details?: { errors?: string[]; field?: string; fields?: string[]; earliestAt?: string }) {
    super(code);
    this.name = "CampaignServiceError";
    this.status = CAMPAIGN_ERROR_STATUS[code];
  }
}

// ---------------------------------------------------------------------------------------------
// Access: feature keys + action right + MARKETING module, on the request transaction.
// ---------------------------------------------------------------------------------------------
type Need = "manage" | "approve" | "read";

function requireTenant(user: CampaignUser): string {
  if (!user?.id || !user.tenantId) throw new CampaignServiceError("TENANT_CONTEXT_REQUIRED");
  return user.tenantId;
}

export function campaignRightsForUser(user: CampaignUser): CampaignRights {
  return campaignRightsFor(user);
}

function gateActor(user: CampaignUser): CommunicationActor {
  return { kind: "USER", isTenantAdmin: user.isTenantAdmin === true, isPartner: user.isPartner === true, rights: campaignRoleRightsFor(user) };
}

async function assertAccess(tx: Queryable, user: CampaignUser, need: Need, now = new Date()) {
  const tenantId = requireTenant(user);
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  const actor = gateActor(user);
  const manage = evaluateCommunicationAction("communication.campaign.manage", snapshot, actor, { now });
  const approve = evaluateCommunicationAction("communication.campaign.approve", snapshot, actor, { now });
  const result = need === "manage" ? manage : need === "approve" ? approve : manage.allowed ? manage : approve;
  if (!result.allowed) {
    // A permission refusal of one right while the other is held still reads as FORBIDDEN.
    throw new CommGateError(result.code);
  }
  if (!(await isModuleEnabledForTenant(tenantId, "MARKETING", tx))) throw new CampaignServiceError("MODULE_DISABLED");
}

/**
 * Whether the workspace's COMMUNICATIONS_EMAIL_CAMPAIGNS key is on (ON or an unexpired TRIAL; missing
 * row = off). The legacy /api/marketing email launch is refused once it is (one path per campaign).
 */
export async function isEmailCampaignsKeyOn(client: Queryable, tenantId: string, now = new Date()): Promise<boolean> {
  const snapshot = await loadTenantCommunicationGateSnapshot(client, tenantId);
  return isCommunicationFeatureOn(featureStateFromSnapshot(snapshot, "COMMUNICATIONS_EMAIL_CAMPAIGNS", now));
}

export async function isEmailCampaignsKeyOnForTenant(user: { id: string; tenantId: string }, now = new Date()) {
  return withTransaction({ id: user.id, tenantId: user.tenantId }, tx => isEmailCampaignsKeyOn(tx, user.tenantId, now));
}

function auditor(user: CampaignUser) {
  return { id: user.id, tenantId: user.tenantId ?? null, isPlatformAdmin: user.isPlatformAdmin === true, isImpersonating: user.isImpersonating ?? null, impersonatedBy: user.impersonatedBy ?? null };
}

function inTenant<T>(user: CampaignUser, work: (tx: TransactionClient) => Promise<T>) {
  const tenantId = requireTenant(user);
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, work);
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------
const CAMPAIGN_COLUMNS = `c.id, c."tenantId", c.name, c.description, c.engine, c.channel, c.category, c.status, c."lockVersion",
  c."audienceType", c."audienceConfig", c."audiencePolicy", c."templateId", c."senderIdentityId", c.subject, c.body,
  c.tokens, c."utmDefaults", c."quietHours", c."throttlePerMinute", c."scheduledAt", c."scheduleTimezone", c.recurrence,
  c."missedRunPolicy", c."maxRecipients", c."budgetCredits", c."trackingMode", c."currentVersionId", c."approvedVersionId",
  c."approvedBy", c."approvedAt", c."approvalBasis", c."submittedBy", c."submittedAt", c."statusReason",
  c."nextOccurrenceAt", c."launchState", c."purposeKey", c."abTest", c."createdBy", c."updatedBy", c."createdAt", c."updatedAt"`;

type CampaignRow = Record<string, any> & { id: string; tenantId: string; engine: string; status: string; lockVersion: number };

async function loadCampaign(tx: Queryable, tenantId: string, id: string, options: { lock?: boolean } = {}): Promise<CampaignRow> {
  const row = (await tx.query<CampaignRow>(
    `select ${CAMPAIGN_COLUMNS} from "MarketingCampaign" c where c."tenantId" = $1 and c.id = $2${options.lock ? " for update" : ""}`,
    [tenantId, id],
  )).rows[0];
  if (!row) throw new CampaignServiceError("CAMPAIGN_NOT_FOUND");
  if (row.engine !== "COMM_V1") throw new CampaignServiceError("CAMPAIGN_ENGINE_MISMATCH");
  return row;
}

type VersionRow = { id: string; versionNumber: number; contentHash: string; content: CampaignVersionContent; schemaVersion: number; createdBy: string; createdAt: string };

async function loadVersion(tx: Queryable, tenantId: string, campaignId: string, versionId: string | null): Promise<VersionRow | null> {
  if (!versionId) return null;
  return (await tx.query<VersionRow>(
    `select id, "versionNumber", "contentHash", content, "schemaVersion", "createdBy", "createdAt"
     from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2 and id = $3`,
    [tenantId, campaignId, versionId],
  )).rows[0] ?? null;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function audienceOf(row: Record<string, any>): CampaignAudienceInput | null {
  const config = row.audienceConfig ?? {};
  if (row.audienceType === "LEAD_LIST" && typeof config.leadListId === "string") return { type: "LEAD_LIST", leadListId: config.leadListId };
  if (row.audienceType === "SAVED_VIEW" && typeof config.savedViewId === "string") {
    return { type: "SAVED_VIEW", savedViewId: config.savedViewId, ...(config.module === "LEADS" || config.module === "OPPORTUNITIES" ? { module: config.module } : {}) };
  }
  // WP-3D sources: the filter AST is validated strictly when the audience is frozen at submit.
  if ((row.audienceType === "FILTER" || row.audienceType === "OPPORTUNITY") && Array.isArray(config.filters)) return { type: row.audienceType, filters: config.filters };
  return null;
}

function publicCampaign(row: CampaignRow, rights?: CampaignRights) {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    engine: row.engine,
    channel: row.channel,
    category: row.category,
    status: row.status,
    lockVersion: row.lockVersion,
    subject: row.subject ?? null,
    body: row.body ?? "",
    templateId: row.templateId ?? null,
    senderIdentityId: row.senderIdentityId ?? null,
    audience: audienceOf(row),
    audiencePolicy: row.audiencePolicy ?? "SNAPSHOT",
    maxRecipients: row.maxRecipients ?? null,
    budgetCredits: row.budgetCredits === null || row.budgetCredits === undefined ? null : Number(row.budgetCredits),
    scheduledAt: iso(row.scheduledAt),
    scheduleTimezone: row.scheduleTimezone ?? null,
    // P3 WP-3O: the schedule model the composer edits (WP-3E).
    recurrence: row.recurrence ?? null,
    missedRunPolicy: row.missedRunPolicy ?? null,
    quietHours: row.quietHours ?? null,
    trackingMode: row.trackingMode ?? "ON",
    utmDefaults: row.utmDefaults ?? {},
    currentVersionId: row.currentVersionId ?? null,
    approvedVersionId: row.approvedVersionId ?? null,
    approvalBasis: row.approvalBasis ?? null,
    approvedBy: row.approvedBy ?? null,
    approvedAt: iso(row.approvedAt),
    submittedBy: row.submittedBy ?? null,
    submittedAt: iso(row.submittedAt),
    statusReason: row.statusReason ?? null,
    nextOccurrenceAt: iso(row.nextOccurrenceAt),
    purposeKey: row.purposeKey ?? null,
    abTest: publicAbTest(row.abTest),
    createdBy: row.createdBy ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    ...(rights ? { rights } : {}),
  };
}

/** The draft's A/B settings as the API shows them (the seed stays server-side). */
function publicAbTest(value: unknown): CampaignAbTestInput | null {
  if (!value || typeof value !== "object") return null;
  const { seed: _seed, ...rest } = value as AbTestDraft;
  void _seed;
  return rest as CampaignAbTestInput;
}

function draftOf(row: CampaignRow): CampaignDraft {
  return {
    channel: row.channel, category: row.category, subject: row.subject, body: row.body, templateId: row.templateId,
    senderIdentityId: row.senderIdentityId, audienceType: row.audienceType, audienceConfig: row.audienceConfig,
    audiencePolicy: row.audiencePolicy, maxRecipients: row.maxRecipients, budgetCredits: row.budgetCredits,
    scheduledAt: row.scheduledAt, scheduleTimezone: row.scheduleTimezone, recurrence: row.recurrence,
    missedRunPolicy: row.missedRunPolicy, trackingMode: row.trackingMode, utmDefaults: row.utmDefaults,
    tokens: row.tokens, quietHours: row.quietHours, throttlePerMinute: row.throttlePerMinute, purposeKey: row.purposeKey ?? null,
    abTest: (row.abTest as AbTestDraft | null) ?? null,
  };
}

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[] }> } } }, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new CampaignServiceError("INVALID_INPUT", { field: result.error.issues[0]?.path.map(String).join(".") || undefined });
  return result.data;
}

// ---------------------------------------------------------------------------------------------
// References (this workspace's own rows only) and submit validation.
// ---------------------------------------------------------------------------------------------
type ReferenceInput = { templateId?: string | null; senderIdentityId?: string | null; audience?: CampaignAudienceInput | null; abTest?: { variants?: Array<{ templateId?: string | null; senderIdentityId?: string | null }> } | null };

/**
 * What the campaign may name. `user` chooses or sends it; `madeBy`: see audienceRefusal. `kept`: what the stored
 * campaign already has, so saving it again isn't refused for it (submitting is).
 */
type ReferenceCheck = { user: CampaignUser; madeBy?: Array<string | null | undefined>; kept?: { templateIds: Set<string | null | undefined>; audience: CampaignAudienceInput | null }; anyTemplate?: boolean };

const templateIdsOf = (row: Record<string, any>) => new Set<string | null | undefined>([row.templateId, ...((row.abTest as ReferenceInput["abTest"])?.variants ?? []).map(variant => variant.templateId)]);

async function referenceErrors(tx: Queryable, tenantId: string, input: ReferenceInput, check: ReferenceCheck): Promise<string[]> {
  const errors: string[] = [];
  // WP-3I: variants B-E name templates and senders of this workspace too.
  for (const variant of input.abTest?.variants ?? []) {
    for (const error of await referenceErrors(tx, tenantId, { templateId: variant.templateId ?? null, senderIdentityId: variant.senderIdentityId ?? null }, check)) {
      if (!errors.includes(error)) errors.push(error);
    }
  }
  if (input.templateId) {
    const found = await tx.query(`select "approvalStatus" from "CommunicationTemplate" where "tenantId" = $1 and id = $2 and channel = 'EMAIL'`, [tenantId, input.templateId]);
    if (!found.rowCount) errors.push("TEMPLATE_NOT_FOUND");
    // Email campaigns always need an approved version (the picker offers no other).
    else if (found.rows[0].approvalStatus !== "APPROVED" && !check.anyTemplate && !check.kept?.templateIds.has(input.templateId)) errors.push("TEMPLATE_NOT_APPROVED");
  }
  if (input.senderIdentityId) {
    // Only Communications senders (P2 WP-G kind SHARED/PERSONAL), never a legacy provider sender.
    const found = await tx.query(`select 1 from "SenderIdentity" where "tenantId" = $1 and id = $2 and channel = 'EMAIL' and kind is not null and status = 'ACTIVE'`, [tenantId, input.senderIdentityId]);
    if (!found.rowCount) errors.push("SENDER_NOT_FOUND");
  }
  const refused = await audienceRefusal({ ...check.user, tenantId }, input.audience, check.madeBy, tx);
  if (refused && !(refused.endsWith("_NOT_OPEN") && check.kept && sameAudience(input.audience, check.kept.audience))) errors.push(refused);
  return errors;
}

/** The variant keys the P2 send intent accepts today (its campaign.variantKey pattern; A-D unless widened). */
export async function sendIntentVariantKeys(): Promise<string[]> {
  try {
    const { sendIntentRequestSchema } = await import("@/lib/server/comm-send-intent");
    const pattern = (sendIntentRequestSchema as unknown as { shape: { campaign: { unwrap: () => { shape: { variantKey: { safeParse: (v: string) => { success: boolean } } } } } } })
      .shape.campaign.unwrap().shape.variantKey;
    return AB_VARIANT_KEYS.filter(key => pattern.safeParse(key).success);
  } catch {
    return ["A", "B", "C", "D"];
  }
}

/** Pure checks a draft must pass before it is frozen (the database checks references separately). */
export function draftValidationErrors(row: Record<string, any>, now: Date, options: { intentKeys?: readonly string[]; workspaceTimeZone?: string } = {}): string[] {
  const errors: string[] = [];
  // WP-3I: an A/B test (2-5 variants, test share, predeclared metric and window, winner rule).
  errors.push(...abDraftErrors({
    base: { key: "A", subject: row.subject ?? null, templateId: row.templateId ?? null, senderIdentityId: row.senderIdentityId ?? null },
    body: String(row.body ?? ""),
    abTest: (row.abTest as AbTestDraft | null) ?? null,
    trackingMode: row.trackingMode ?? "ON",
    recurring: !!row.recurrence,
    intentKeys: options.intentKeys ?? ["A", "B", "C", "D"],
  }));
  if (!String(row.name ?? "").trim()) errors.push("NAME_REQUIRED");
  if (!String(row.subject ?? "").trim()) errors.push("SUBJECT_REQUIRED");
  if (!String(row.body ?? "").trim() && !row.templateId) errors.push("CONTENT_REQUIRED");
  if (!audienceOf(row)) errors.push("AUDIENCE_REQUIRED");
  if (row.category !== "MARKETING") errors.push("CATEGORY_NOT_ALLOWED");
  // Spec §14 / plan §6.4: a dynamic audience is held, never truncated, above its approved cap.
  if (row.audiencePolicy === "DYNAMIC" && !row.maxRecipients) errors.push("MAX_RECIPIENTS_REQUIRED_FOR_DYNAMIC");
  // P3 WP-3O: WP-3E's schedule validation (one-time or the recurring RRULE subset, zone, late send, quiet
  // hours) replaces the old RECURRENCE_NOT_AVAILABLE refusal; a one-time time in the past is still
  // SCHEDULE_IN_PAST. No schedule at all stays allowed (approve, then send now or schedule later). The
  // workspace zone only matters for a recurring rule without its own zone (the caller reads it then).
  errors.push(...validateSchedule({
    scheduledAt: row.scheduledAt ?? null, timezone: row.scheduleTimezone ?? null, recurrence: row.recurrence ?? null,
    missedRunPolicy: row.missedRunPolicy ?? null, quietHours: row.quietHours ?? null,
  }, options.workspaceTimeZone ?? "UTC", now).errors);
  return errors;
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------
export async function listCampaigns(user: CampaignUser) {
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "read");
    const rows = (await tx.query<CampaignRow>(
      `select ${CAMPAIGN_COLUMNS} from "MarketingCampaign" c
       where c."tenantId" = $1 and c.engine = 'COMM_V1'
       order by c."updatedAt" desc limit 500`,
      [user.tenantId],
    )).rows;
    return { campaigns: rows.map(row => publicCampaign(row)), rights: campaignRightsFor(user) };
  });
}

export async function getCampaign(user: CampaignUser, id: string) {
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "read");
    const row = await loadCampaign(tx, user.tenantId!, id);
    const current = await loadVersion(tx, user.tenantId!, id, row.currentVersionId);
    return {
      campaign: publicCampaign(row, campaignRightsFor(user)),
      currentVersion: current ? publicVersion(current) : null,
    };
  });
}

function publicVersion(row: VersionRow, withContent = false) {
  return {
    id: row.id,
    versionNumber: row.versionNumber,
    contentHash: row.contentHash,
    schemaVersion: row.schemaVersion,
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
    ...(withContent ? { content: row.content } : {}),
  };
}

export async function listCampaignVersions(user: CampaignUser, campaignId: string) {
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "read");
    await loadCampaign(tx, user.tenantId!, campaignId);
    const rows = (await tx.query<VersionRow>(
      `select id, "versionNumber", "contentHash", content, "schemaVersion", "createdBy", "createdAt"
       from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2 order by "versionNumber" desc limit 200`,
      [user.tenantId, campaignId],
    )).rows;
    return { versions: rows.map(row => publicVersion(row)) };
  });
}

export async function getCampaignVersion(user: CampaignUser, campaignId: string, versionId: string) {
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "read");
    await loadCampaign(tx, user.tenantId!, campaignId);
    const row = await loadVersion(tx, user.tenantId!, campaignId, versionId);
    if (!row) throw new CampaignServiceError("VERSION_NOT_FOUND");
    return { version: publicVersion(row, true) };
  });
}

// ---------------------------------------------------------------------------------------------
// Create and edit (drafts)
// ---------------------------------------------------------------------------------------------
function contentColumns(input: Partial<CreateCampaignInput & UpdateCampaignInput>, existingSeed: string | null = null) {
  const set: Record<string, unknown> = {};
  if (input.description !== undefined) set.description = input.description;
  if (input.subject !== undefined) set.subject = input.subject;
  if (input.body !== undefined) set.body = input.body;
  if (input.templateId !== undefined) set.templateId = input.templateId;
  if (input.senderIdentityId !== undefined) set.senderIdentityId = input.senderIdentityId;
  if (input.audience !== undefined) {
    set.audienceType = input.audience?.type ?? "LEAD_LIST";
    const a = input.audience;
    set.audienceConfig = a?.type === "LEAD_LIST" ? { leadListId: a.leadListId }
      : a?.type === "SAVED_VIEW" ? { savedViewId: a.savedViewId, ...(a.module ? { module: a.module } : {}) }
      : a?.type === "FILTER" || a?.type === "OPPORTUNITY" ? { filters: a.filters } : {};
  }
  if (input.purposeKey !== undefined) set.purposeKey = input.purposeKey;
  if (input.audiencePolicy !== undefined) set.audiencePolicy = input.audiencePolicy;
  if (input.maxRecipients !== undefined) set.maxRecipients = input.maxRecipients;
  if (input.budgetCredits !== undefined) set.budgetCredits = input.budgetCredits;
  if (input.scheduledAt !== undefined) set.scheduledAt = input.scheduledAt;
  if (input.scheduleTimezone !== undefined) set.scheduleTimezone = input.scheduleTimezone;
  // P3 WP-3O: the WP-3E schedule model (a recurring rule replaces the one-time instant; the DB check
  // refuses both at once, so setting one clears the other here).
  if (input.recurrence !== undefined) {
    set.recurrence = input.recurrence;
    if (input.recurrence && input.scheduledAt === undefined) set.scheduledAt = null;
  }
  if (input.scheduledAt && input.recurrence === undefined) set.recurrence = null;
  if (input.missedRunPolicy !== undefined) set.missedRunPolicy = input.missedRunPolicy;
  if (input.quietHours !== undefined) set.quietHours = input.quietHours;
  if (input.trackingMode !== undefined) set.trackingMode = input.trackingMode;
  if (input.utmDefaults !== undefined) set.utmDefaults = input.utmDefaults;
  // WP-3I: the A/B settings keep the seed the server created when A/B was first configured (never from the body).
  if (input.abTest !== undefined) {
    set.abTest = input.abTest === null ? null : { ...input.abTest, seed: existingSeed ?? newAbSeed(randomBytes) };
  }
  return set;
}

/** `anyTemplate`: an AI app may prepare a draft with a template that still waits for approval; it can't be submitted before that. */
export async function createCampaign(user: CampaignUser, body: unknown, options: { anyTemplate?: boolean } = {}) {
  const input = parse(createCampaignSchema, body);
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "manage");
    const tenantId = user.tenantId!;
    const missing = await referenceErrors(tx, tenantId, input, { user, anyTemplate: options.anyTemplate });
    if (missing.length) throw new CampaignServiceError("REFERENCE_NOT_FOUND", { errors: missing });
    const id = randomUUID();
    const set = {
      audienceType: "LEAD_LIST", audienceConfig: {}, audiencePolicy: "SNAPSHOT", trackingMode: "ON", utmDefaults: {}, body: "",
      ...contentColumns(input),
    };
    const columns = Object.keys(set);
    const values = Object.values(set);
    const row = (await tx.query<CampaignRow>(
      `insert into "MarketingCampaign" as c (id, "tenantId", name, engine, channel, "campaignType", category, status, "createdBy", "updatedBy", "createdAt", "updatedAt", ${columns.map(c => `"${c}"`).join(", ")})
       values ($1, $2, $3, 'COMM_V1', 'EMAIL', 'BROADCAST', 'MARKETING', 'DRAFT', $4, $4, now(), now(), ${columns.map((_, i) => `$${i + 5}`).join(", ")})
       returning ${CAMPAIGN_COLUMNS}`,
      [id, tenantId, input.name, user.id, ...values],
    )).rows[0];
    await writeAuditRow(auditor(user), { action: "COMM_CAMPAIGN_CREATED", entityType: "MARKETING_CAMPAIGN", entityId: id, after: publicCampaign(row) }, tx);
    return { campaign: publicCampaign(row, campaignRightsFor(user)) };
  });
}

const EDIT_BACK_TO_DRAFT: CampaignStatus[] = ["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "REJECTED"];

export async function updateCampaign(user: CampaignUser, id: string, body: unknown, options: { anyTemplate?: boolean } = {}) {
  const input = parse(updateCampaignSchema, body);
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "manage");
    const tenantId = user.tenantId!;
    let row = await loadCampaign(tx, tenantId, id, { lock: true });
    if (row.lockVersion !== input.expectedLockVersion) throw new CampaignServiceError("CAMPAIGN_VERSION_CONFLICT");
    const before = publicCampaign(row);
    const existing = (row.abTest as AbTestDraft | null)?.seed;
    const set = contentColumns(input, typeof existing === "string" && /^[0-9a-f]{64}$/.test(existing) ? existing : null);
    if (input.name !== undefined) set.name = input.name;
    const missing = await referenceErrors(tx, tenantId, input, { user, anyTemplate: options.anyTemplate, kept: { templateIds: templateIdsOf(row), audience: audienceOf(row) } });
    if (missing.length) throw new CampaignServiceError("REFERENCE_NOT_FOUND", { errors: missing });

    // Material = changes the frozen content hash. Name and description never are.
    const materialChange = campaignContentHash(campaignVersionContent(draftOf({ ...row, ...set } as CampaignRow))) !== campaignContentHash(campaignVersionContent(draftOf(row)));
    if (materialChange && row.status !== "DRAFT") {
      if (!EDIT_BACK_TO_DRAFT.includes(row.status as CampaignStatus)) throw new CampaignServiceError("CAMPAIGN_LOCKED");
      // The same guarded function: approval (if any) is dropped and the campaign must be submitted again.
      row = await applyTransition(tx, user, row, { action: "edit", actor: userActor(user), expectedLockVersion: row.lockVersion, now: new Date() });
    }
    if ((TERMINAL_CAMPAIGN_STATUSES as readonly string[]).includes(row.status) && Object.keys(set).length) throw new CampaignServiceError("CAMPAIGN_LOCKED");
    if (!Object.keys(set).length) return { campaign: publicCampaign(row, campaignRightsFor(user)), approvalReset: false };
    const columns = Object.keys(set);
    const updated = (await tx.query<CampaignRow>(
      `update "MarketingCampaign" as c set ${columns.map((c, i) => `"${c}" = $${i + 4}`).join(", ")}, "updatedBy" = $3, "updatedAt" = now()
       where c."tenantId" = $1 and c.id = $2 and c."lockVersion" = $${columns.length + 4}
       returning ${CAMPAIGN_COLUMNS}`,
      [tenantId, id, user.id, ...Object.values(set), row.lockVersion],
    )).rows[0];
    if (!updated) throw new CampaignServiceError("CAMPAIGN_VERSION_CONFLICT");
    await writeAuditRow(auditor(user), { action: "COMM_CAMPAIGN_UPDATED", entityType: "MARKETING_CAMPAIGN", entityId: id, before, after: publicCampaign(updated), diff: { material: materialChange } }, tx);
    return { campaign: publicCampaign(updated, campaignRightsFor(user)), approvalReset: materialChange && before.status !== "DRAFT" };
  });
}

// ---------------------------------------------------------------------------------------------
// THE guarded transition function.
// ---------------------------------------------------------------------------------------------
function userActor(user: CampaignUser) {
  return { kind: "USER" as const, id: user.id, rights: campaignRightsFor(user) };
}

async function stateOf(tx: Queryable, row: CampaignRow): Promise<CampaignStateSnapshot> {
  const current = await loadVersion(tx, row.tenantId, row.id, row.currentVersionId);
  const approved = row.approvedVersionId ? (row.approvedVersionId === current?.id ? current : await loadVersion(tx, row.tenantId, row.id, row.approvedVersionId)) : null;
  const pausedFrom = row.launchState?.pausedFrom;
  return {
    status: isCampaignStatus(row.status) ? row.status : "CANCELLED",
    lockVersion: row.lockVersion,
    createdBy: row.createdBy ?? null,
    submittedBy: row.submittedBy ?? null,
    currentVersionAuthor: current?.createdBy ?? null,
    currentVersionId: row.currentVersionId ?? null,
    // Scheduling uses what was approved, never the editable draft.
    scheduledAt: await scheduledInstantOf(tx, row.tenantId, (approved ?? current)?.content ?? null),
    pausedFrom: isCampaignStatus(pausedFrom) ? pausedFrom : null,
  };
}

/**
 * P3 WP-3O (WP-3E proposal §4.4): the instant the schedule transition stores as nextOccurrenceAt. A one-time
 * schedule is its own instant; a recurring one is its first occurrence after now, in the frozen zone (else
 * the workspace zone), so a recurring campaign with a future occurrence can be scheduled and resumed.
 */
async function scheduledInstantOf(tx: Queryable, tenantId: string, content: CampaignVersionContent | null): Promise<string | null> {
  const schedule = content?.schedule;
  if (!schedule) return null;
  if (schedule.scheduledAt || !schedule.recurrence) return schedule.scheduledAt ?? null;
  const parsed = parseSchedule({ recurrence: schedule.recurrence, timezone: schedule.timezone ?? null, missedRunPolicy: schedule.missedRunPolicy ?? null, quietHours: content?.quietHours ?? null }, await getTenantTimeZone(tenantId, tx));
  return parsed.ok ? firstOccurrenceAfter(parsed.schedule, new Date())?.toISOString() ?? null : null;
}

type TransitionRequest = Parameters<typeof decideCampaignTransition>[1];

/** Column changes that come with entering each status (on top of status itself). */
function setsFor(target: CampaignStatus, row: CampaignRow, request: TransitionRequest, state: CampaignStateSnapshot, extra: Record<string, unknown>): Record<string, unknown> {
  const actorId = request.actor.kind === "USER" ? request.actor.id : null;
  const reason = request.reason?.trim() || null;
  switch (target) {
    case "DRAFT":
      return { approvedVersionId: null, approvedBy: null, approvedAt: null, approvalBasis: null, nextOccurrenceAt: null, statusReason: reason, ...extra };
    case "VALIDATING":
      return { statusReason: null, ...extra };
    case "PENDING_APPROVAL":
      return { approvalBasis: "REQUESTED", statusReason: reason, ...extra };
    case "APPROVED":
      return request.action === "approve"
        ? { approvedVersionId: row.currentVersionId, approvedBy: actorId, approvedAt: request.now.toISOString(), statusReason: reason, ...extra }
        : { approvedVersionId: row.currentVersionId, approvedBy: null, approvedAt: request.now.toISOString(), approvalBasis: "NO_POLICY", ...extra };
    case "REJECTED":
      return { statusReason: reason, ...extra };
    case "SCHEDULED":
      // WP-3F: a recurring campaign whose run ended keeps the next occurrence the scheduler already set.
      if (request.action === "occurrences_remain") return { statusReason: null, ...extra };
      return { nextOccurrenceAt: state.scheduledAt, statusReason: null, launchState: launchStateWithout(row, "pausedFrom"), ...extra };
    case "PAUSED":
      return { nextOccurrenceAt: null, statusReason: reason, launchState: { ...(row.launchState ?? {}), pausedFrom: row.status }, ...extra };
    case "CANCELLED":
      return { nextOccurrenceAt: null, statusReason: reason, ...extra };
    case "RUNNING":
      // "Send now" replaces a one-time schedule (the scheduler must not start a second run of it).
      return request.action === "launch" && !row.recurrence ? { nextOccurrenceAt: null, statusReason: null, ...extra } : { statusReason: reason, ...extra };
    default:
      return { statusReason: reason, ...extra };
  }
}

function launchStateWithout(row: CampaignRow, key: string) {
  if (!row.launchState) return null;
  const next = { ...row.launchState };
  delete next[key];
  return Object.keys(next).length ? next : null;
}

async function applyTransition(tx: Queryable, user: CampaignUser, row: CampaignRow, request: TransitionRequest, extra: Record<string, unknown> = {}, auditExtra: Record<string, unknown> = {}): Promise<CampaignRow> {
  const state = await stateOf(tx, row);
  const decision = decideCampaignTransition(state, request);
  if (!decision.ok) throw new CampaignServiceError(decision.code satisfies CampaignTransitionErrorCode);
  // WP-3F: "send now" re-checks everything a run start checks before anything changes.
  if (request.action === "launch") {
    if (!row.approvedVersionId) throw new CampaignServiceError("VERSION_REQUIRED");
    const check = await runStartChecks(tx, { tenantId: row.tenantId, campaignId: row.id, versionId: row.approvedVersionId, now: request.now });
    if (!check.ok) throw new CampaignServiceError("VALIDATION_FAILED", { errors: [check.reason] });
  }
  const set = setsFor(decision.to, row, request, state, extra);
  const columns = Object.keys(set);
  const updated = (await tx.query<CampaignRow>(
    `update "MarketingCampaign" as c set status = $4, ${columns.map((c, i) => `"${c}" = $${i + 6}`).join(", ")}, "updatedBy" = $3, "updatedAt" = now()
     where c."tenantId" = $1 and c.id = $2 and c."lockVersion" = $5 and c.status = $${columns.length + 6}
     returning ${CAMPAIGN_COLUMNS}`,
    [row.tenantId, row.id, user.id, decision.to, request.expectedLockVersion, ...Object.values(set), decision.from],
  )).rows[0];
  if (!updated) throw new CampaignServiceError("CAMPAIGN_VERSION_CONFLICT");
  await writeAuditRow(auditor(user), {
    action: "COMM_CAMPAIGN_TRANSITION", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
    before: { status: decision.from, lockVersion: row.lockVersion },
    after: { status: decision.to, lockVersion: updated.lockVersion },
    diff: {
      action: request.action, actor: request.actor.kind, reason: request.reason?.trim() || null,
      versionId: updated.currentVersionId ?? null, approvedVersionId: updated.approvedVersionId ?? null,
      ...auditExtra,
    },
  }, tx);
  // WP-3H: back to DRAFT drops every approval of the campaign (spec §14: a material change invalidates it).
  if (decision.to === "DRAFT" && decision.from !== "VALIDATING") await closeApprovals(tx, user, updated, request.action);
  // WP-3F run control, same transaction: pause / cancel stop pending work (never accepted or claimed
  // messages), resume re-checks and continues, launch creates the run the execution job starts.
  const actorId = request.actor.kind === "USER" ? request.actor.id : null;
  const runControl = { actorId, reason: request.reason?.trim() || null, now: request.now };
  if (decision.to === "PAUSED") await onCampaignPaused(tx, updated, runControl);
  else if (decision.to === "CANCELLED") await onCampaignCancelled(tx, updated, runControl);
  else if (decision.to === "RUNNING" && request.action === "resume") await onCampaignResumed(tx, updated, runControl);
  else if (request.action === "launch") {
    const launched = await createLaunchRun(tx, { tenantId: updated.tenantId, campaignId: updated.id, versionId: updated.approvedVersionId, launchedBy: user.id, now: request.now });
    if (!launched) throw new CampaignServiceError("INVALID_TRANSITION");
  }
  return updated;
}

export type CampaignSystemRunAction = "occurrence_started" | "run_completed" | "run_partial" | "run_failed" | "occurrences_remain";

/**
 * WP-3F system transitions driven by runs (a due run starts; the last active run ends), through the one
 * guarded transition function in the caller's transaction. Audited with actor SYSTEM (the audit row's user
 * is the campaign's author: AuditLog needs a real user). Returns null when the action doesn't apply to the
 * campaign's current state (for example it was paused or cancelled meanwhile): nothing changes then.
 */
export async function applySystemCampaignTransition(tx: Queryable, tenantId: string, campaignId: string, action: CampaignSystemRunAction, details: { runId?: string | null; reason?: string | null; now?: Date } = {}): Promise<{ status: string; lockVersion: number } | null> {
  const row = await loadCampaign(tx, tenantId, campaignId, { lock: true });
  if (!row.createdBy) return null;
  const state = await stateOf(tx, row);
  const decision = decideCampaignTransition(state, { action, actor: { kind: "SYSTEM" }, expectedLockVersion: row.lockVersion, reason: details.reason ?? null, now: details.now ?? new Date() });
  if (!decision.ok) return null;
  const updated = await applyTransition(tx, { id: row.createdBy, tenantId }, row, {
    action, actor: { kind: "SYSTEM" }, expectedLockVersion: row.lockVersion, reason: details.reason ?? null, now: details.now ?? new Date(),
  }, {}, { runId: details.runId ?? null, runReason: details.reason ?? null });
  return { status: updated.status, lockVersion: updated.lockVersion };
}

/** Cancels open levels, invalidates given approvals, audits and tells the people affected. */
async function closeApprovals(tx: Queryable, user: CampaignUser, row: CampaignRow, action: CampaignAction) {
  const reason = action === "withdraw" ? "WITHDRAWN" : action === "reopen" ? "REOPENED" : action === "edit" ? "MATERIAL_CHANGE" : String(action).toUpperCase();
  const { cancelled, invalidated } = await closeApprovalRequests(tx, row.tenantId, row.id, reason);
  if (!cancelled.length && !invalidated.length) return;
  await writeAuditRow(auditor(user), {
    action: "COMM_CAMPAIGN_APPROVAL_INVALIDATED", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
    diff: { reason, cancelledRequestIds: cancelled.map(r => r.id), invalidatedRequestIds: invalidated.map(r => r.id) },
  }, tx);
  const people = [...invalidated.map(r => r.decidedBy), row.createdBy, row.submittedBy].filter((id): id is string => !!id && id !== user.id);
  await notifyUsers(tx, row.tenantId, people, {
    title: "Campaign approval withdrawn",
    message: `"${row.name}" changed or went back to draft, so its approval no longer applies. It needs to be submitted${invalidated.length || cancelled.some(r => r.basis === "POLICY") ? " and approved" : ""} again.`,
    data: { kind: "COMM_CAMPAIGN_APPROVAL_INVALIDATED", campaignId: row.id, reason },
  });
}

function policyFromRequest(request: ApprovalRequestRow): ApprovalPolicy | null {
  const snapshot = request.policySnapshot;
  if (request.basis !== "POLICY" || !snapshot) return null;
  return { id: snapshot.id, version: snapshot.version, name: snapshot.name, enabled: true, priority: 0, conditions: snapshot.conditions ?? {}, levels: snapshot.levels ?? [] };
}

/** Opens one level, audits it and notifies the people who may decide it. */
async function openLevel(tx: Queryable, user: CampaignUser, row: CampaignRow, input: { version: { id: string; contentHash: string; createdBy: string | null }; policy: ApprovalPolicy | null; level: number; requestedBy: string; exclude: readonly string[] }) {
  const request = await openApprovalRequest(tx, { tenantId: row.tenantId, campaignId: row.id, versionId: input.version.id, contentHash: input.version.contentHash, policy: input.policy, level: input.level, requestedBy: input.requestedBy });
  await writeAuditRow(auditor(user), {
    action: "COMM_CAMPAIGN_APPROVAL_REQUESTED", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
    after: publicApprovalRequest(request),
  }, tx);
  const owners = [row.createdBy, row.submittedBy, input.version.createdBy, input.requestedBy, ...input.exclude].filter((id): id is string => !!id);
  const approvers = await approverCandidates(tx, row.tenantId, request.approverRule, owners);
  await notifyUsers(tx, row.tenantId, approvers, {
    title: "Campaign waiting for your approval",
    message: `"${row.name}" needs approval${request.levelCount > 1 ? ` (level ${request.level} of ${request.levelCount})` : ""}.`,
    data: { kind: "COMM_CAMPAIGN_APPROVAL_REQUESTED", campaignId: row.id, approvalRequestId: request.id, href: "/dashboard/approvals" },
  });
  return request;
}

type ApprovalInput = { decision: "APPROVE" | "REJECT"; expectedLockVersion: number; reason: string | null; requestId?: string | null; now: Date };

/**
 * Approve or reject the campaign's open level (the row is locked by the caller). The campaign-level guard
 * runs first (right, lockVersion, state, no self-approval, reason); then the level's own guard (still
 * pending, bound to the current version and hash, approver rule, a different approver per level). A
 * non-final approval opens the next level and leaves the campaign PENDING_APPROVAL; the final approval or
 * any rejection moves the campaign through the one guarded transition function.
 */
async function decideCampaignApproval(tx: Queryable, user: CampaignUser, row: CampaignRow, input: ApprovalInput) {
  const action: CampaignAction = input.decision === "APPROVE" ? "approve" : "reject";
  const base: TransitionRequest = { action, actor: userActor(user), expectedLockVersion: input.expectedLockVersion, reason: input.reason, now: input.now };
  const state = await stateOf(tx, row);
  const precheck = decideCampaignTransition(state, base);
  if (!precheck.ok) throw new CampaignServiceError(precheck.code);
  const pending = await loadPendingApprovalRequest(tx, row.tenantId, row.id);
  if (!pending) {
    // A review requested before WP-3H wrote request rows (WP-3A): decided on the campaign alone.
    if (row.approvalBasis === "REQUESTED" && !input.requestId) return { campaign: await applyTransition(tx, user, row, base), approval: null };
    throw new CampaignServiceError("APPROVAL_NOT_FOUND");
  }
  if (input.requestId && input.requestId !== pending.id) throw new CampaignServiceError("APPROVAL_STALE");
  const version = await loadVersion(tx, row.tenantId, row.id, row.currentVersionId);
  const earlier = await earlierApprovers(tx, row.tenantId, pending.versionId, pending.level);
  const verdict = decideApprovalRequest({
    request: pending,
    campaign: { createdBy: row.createdBy ?? null, submittedBy: row.submittedBy ?? null, currentVersionId: row.currentVersionId ?? null },
    version: version ? { id: version.id, contentHash: version.contentHash, createdBy: version.createdBy } : null,
    earlierApprovers: earlier,
    actor: { id: user.id, roleId: user.roleId ?? null, rights: campaignRightsFor(user) },
    decision: input.decision,
    reason: input.reason,
  });
  if (!verdict.ok) throw new CampaignServiceError(verdict.code satisfies ApprovalDecisionErrorCode);
  const decided = await recordApprovalDecision(tx, { tenantId: row.tenantId, requestId: pending.id, decision: input.decision, actorId: user.id, reason: input.reason?.trim() || null });
  if (!decided) throw new CampaignServiceError("APPROVAL_NOT_PENDING");
  await writeAuditRow(auditor(user), {
    action: "COMM_CAMPAIGN_APPROVAL_DECIDED", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
    before: { status: "PENDING", requestId: pending.id }, after: publicApprovalRequest(decided),
    diff: { decision: input.decision, level: decided.level, levelCount: decided.levelCount, final: verdict.final, contentHash: decided.contentHash },
  }, tx);
  if (!verdict.final) {
    const next = await openLevel(tx, user, row, { version: version!, policy: policyFromRequest(pending), level: pending.level + 1, requestedBy: pending.requestedBy, exclude: [...earlier, user.id] });
    return { campaign: row, approval: next };
  }
  const updated = await applyTransition(tx, user, row, base, {}, { approvalRequestId: decided.id, contentHash: decided.contentHash });
  await notifyUsers(tx, row.tenantId, [row.createdBy, row.submittedBy].filter((id): id is string => !!id && id !== user.id), {
    title: input.decision === "APPROVE" ? "Campaign approved" : "Campaign rejected",
    message: input.decision === "APPROVE" ? `"${row.name}" was approved.` : `"${row.name}" was rejected: ${decided.reason ?? ""}`.trim(),
    data: { kind: input.decision === "APPROVE" ? "COMM_CAMPAIGN_APPROVED" : "COMM_CAMPAIGN_REJECTED", campaignId: row.id, approvalRequestId: decided.id },
  });
  return { campaign: updated, approval: decided };
}

/**
 * System transition for WP-3E's materializer (coordinator ruling, 14 Dec 2026): a ONE-TIME campaign whose
 * only occurrence was skipped (missed beyond the grace/late window, or switched off at the occurrence)
 * would otherwise stay SCHEDULED forever. It moves SCHEDULED -> FAILED with statusReason
 * OCCURRENCE_MISSED through the one guarded transition function, in the caller's transaction (which
 * already holds the campaign row). Audited with actor SYSTEM; the audit row's user is the campaign's author
 * (AuditLog needs a real user). Returns null when the campaign isn't SCHEDULED (nothing to do).
 */
export async function failMissedOneTimeCampaign(tx: Queryable, tenantId: string, campaignId: string, details: { runId?: string | null; runReason?: string | null; now?: Date } = {}): Promise<{ status: "FAILED"; lockVersion: number } | null> {
  const row = await loadCampaign(tx, tenantId, campaignId, { lock: true });
  if (row.status !== "SCHEDULED" || !row.createdBy) return null;
  const actor: CampaignUser = { id: row.createdBy, tenantId };
  const updated = await applyTransition(tx, actor, row, {
    action: "occurrence_missed", actor: { kind: "SYSTEM" }, expectedLockVersion: row.lockVersion, reason: "OCCURRENCE_MISSED", now: details.now ?? new Date(),
  }, { nextOccurrenceAt: null }, { runId: details.runId ?? null, runReason: details.runReason ?? null });
  return { status: "FAILED", lockVersion: updated.lockVersion };
}

/** Locks the row and applies one guarded transition (the only way an engine campaign's status changes). */
export async function transitionCampaign(tx: Queryable, user: CampaignUser, campaignId: string, request: TransitionRequest): Promise<CampaignRow> {
  const row = await loadCampaign(tx, requireTenant(user), campaignId, { lock: true });
  return applyTransition(tx, user, row, request);
}

async function freezeVersion(tx: Queryable, user: CampaignUser, row: CampaignRow): Promise<VersionRow> {
  const content = campaignVersionContent(draftOf(row));
  const contentHash = campaignContentHash(content);
  const current = await loadVersion(tx, row.tenantId, row.id, row.currentVersionId);
  // An unchanged resubmission keeps its version (same hash, same approval evidence).
  if (current && current.contentHash === contentHash) return current;
  const next = (await tx.query<{ n: number }>(
    `select coalesce(max("versionNumber"), 0)::int + 1 as n from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2`,
    [row.tenantId, row.id],
  )).rows[0].n;
  const id = randomUUID();
  const inserted = (await tx.query<VersionRow>(
    `insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "schemaVersion", "contentHash", content, "createdBy")
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     returning id, "versionNumber", "contentHash", content, "schemaVersion", "createdBy", "createdAt"`,
    [id, row.tenantId, row.id, next, CAMPAIGN_VERSION_SCHEMA, contentHash, content, user.id],
  )).rows[0];
  for (const variant of content.variants) {
    await tx.query(
      `insert into "MarketingCampaignVariant" (id, "tenantId", "campaignId", "versionId", "variantKey", weight, subject, "templateId", "senderIdentityId")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [randomUUID(), row.tenantId, row.id, id, variant.key, variant.weight, variant.subject, variant.templateId, variant.senderIdentityId],
    );
  }
  // A frozen campaign version binds its template versions: WP-3B freezes them from now on (same transaction).
  for (const templateId of new Set(content.variants.map(variant => variant.templateId).filter((value): value is string => !!value))) {
    try {
      await markTemplateVersionUsed(tx, row.tenantId, templateId);
    } catch (error) {
      if (error instanceof TemplateCatalogueError && error.code === "TEMPLATE_NOT_FOUND") throw new CampaignServiceError("REFERENCE_NOT_FOUND", { errors: ["TEMPLATE_NOT_FOUND"] });
      throw error;
    }
  }
  await writeAuditRow(auditor(user), {
    action: "COMM_CAMPAIGN_VERSION_FROZEN", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
    after: { versionId: id, versionNumber: next, contentHash },
  }, tx);
  return inserted;
}

const ACTION_NEEDS: Record<CampaignUserAction, Need> = {
  submit: "manage", withdraw: "manage", reopen: "manage", schedule: "manage", launch: "manage",
  pause: "manage", resume: "manage", cancel: "manage", approve: "approve", reject: "approve",
};

/** POST /api/communications/campaigns/:id/transitions. */
export async function requestCampaignTransition(user: CampaignUser, campaignId: string, body: unknown, now = new Date()) {
  const input = parse(transitionSchema, body);
  return inTenant(user, async tx => {
    await assertAccess(tx, user, ACTION_NEEDS[input.action], now);
    const tenantId = user.tenantId!;
    const row = await loadCampaign(tx, tenantId, campaignId, { lock: true });
    const base: TransitionRequest = { action: input.action as CampaignAction, actor: userActor(user), expectedLockVersion: input.expectedLockVersion, reason: input.reason ?? null, requestApproval: input.requestApproval === true, now };
    if (input.action === "approve" || input.action === "reject") {
      // WP-3H: through the campaign's open approval level (bound to the version hash).
      const result = await decideCampaignApproval(tx, user, row, { decision: input.action === "approve" ? "APPROVE" : "REJECT", expectedLockVersion: input.expectedLockVersion, reason: input.reason ?? null, now });
      return { campaign: publicCampaign(result.campaign, campaignRightsFor(user)), ...(result.approval ? { approval: publicApprovalRequest(result.approval) } : {}) };
    }
    const chosen = { templateId: row.templateId, senderIdentityId: row.senderIdentityId, audience: audienceOf(row), abTest: row.abTest ?? null };
    const madeBy = [row.createdBy, row.updatedBy, row.submittedBy];
    if (input.action !== "submit") {
      // Started from approved: an older campaign, or a view that was made private since. One that is already
      // scheduled or running carries on.
      if ((input.action === "launch" || input.action === "schedule") && row.status === "APPROVED" && decideCampaignTransition(await stateOf(tx, row), base).ok) {
        const refused = (await referenceErrors(tx, tenantId, chosen, { user, madeBy })).filter(code => code in CAMPAIGN_REFUSAL_WORDS);
        if (refused.length) throw new CampaignServiceError("VALIDATION_FAILED", { errors: refused });
      }
      const updated = await applyTransition(tx, user, row, base);
      return { campaign: publicCampaign(updated, campaignRightsFor(user)) };
    }
    // Submit: guard first (nothing is frozen if the step isn't allowed), then validate, freeze, and let
    // the validation step move the campaign on: APPROVED (no approval by default, P3-Q4) or
    // PENDING_APPROVAL when an enabled policy matches the frozen version (WP-3H) or a review was requested.
    const precheck = decideCampaignTransition(await stateOf(tx, row), base);
    if (!precheck.ok) throw new CampaignServiceError(precheck.code);
    const errors = [...draftValidationErrors(row, now, { intentKeys: await sendIntentVariantKeys(), workspaceTimeZone: row.recurrence && !row.scheduleTimezone ? await getTenantTimeZone(tenantId, tx) : (row.scheduleTimezone ?? "UTC") }), ...(await referenceErrors(tx, tenantId, chosen, { user, madeBy }))];
    if (errors.length) throw new CampaignServiceError("VALIDATION_FAILED", { errors });
    const version = await freezeVersion(tx, user, row);
    // WP-3D, same transaction: freeze the audience definition (field permissions of the submitter, strict
    // filter validation, exact record count, consent purpose, snapshot queued). Idempotent per version; an
    // unchanged resubmission reuses it (and re-checks this submitter's field access).
    const audience = await freezeAudience(tx, user, row, version.id);
    const policies = await loadEnabledApprovalPolicies(tx, tenantId);
    const policy = selectApprovalPolicy(policies, approvalSubjectFromVersion(version.content, audience.recordCount));
    const review = !!policy || input.requestApproval === true;
    const validating = await applyTransition(tx, user, row, base, { currentVersionId: version.id, submittedBy: user.id, submittedAt: now.toISOString() });
    const done = await applyTransition(tx, user, validating, {
      action: "validation_passed", actor: { kind: "SYSTEM" }, expectedLockVersion: validating.lockVersion, requestApproval: review, now,
    }, policy ? { approvalBasis: "POLICY" } : {}, {
      // The evaluation is recorded either way ("no policy applied" included), with the rule that applied.
      approvalPolicy: policy ? { id: policy.id, version: policy.version, name: policy.name, levels: policy.levels.length } : null,
      enabledPolicies: policies.length,
      reviewRequested: input.requestApproval === true,
    });
    const approval = review ? await openLevel(tx, user, done, { version, policy, level: 1, requestedBy: user.id, exclude: [] }) : null;
    return {
      campaign: publicCampaign(done, campaignRightsFor(user)), version: publicVersion(version),
      audience: { definitionHash: audience.definitionHash, recordCount: audience.recordCount },
      ...(approval ? { approval: publicApprovalRequest(approval) } : {}),
    };
  });
}

async function freezeAudience(tx: Queryable, user: CampaignUser, row: CampaignRow, versionId: string) {
  try {
    const frozen = await freezeAudienceDefinition(tx, user, { campaignId: row.id, versionId, purposeKey: row.purposeKey ?? null });
    const atFreeze = (frozen.definition.permissionCheck as { recordCountAtFreeze?: unknown } | null)?.recordCountAtFreeze;
    return { definitionHash: frozen.definition.definitionHash, recordCount: frozen.recordCount ?? (typeof atFreeze === "number" && Number.isFinite(atFreeze) ? atFreeze : null) };
  } catch (error) {
    if (error instanceof AudienceServiceError) {
      throw new CampaignServiceError("VALIDATION_FAILED", { errors: [error.code], ...(error.details.field ? { field: error.details.field } : {}), ...(error.details.fields ? { fields: error.details.fields } : {}) });
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// The approval inbox (src/lib/server/approval-inbox.ts) for engine campaigns.
// ---------------------------------------------------------------------------------------------
export type CampaignApprovalInboxItem = {
  entityType: "CAMPAIGN";
  entityId: string;
  title: string;
  summary: string;
  requestedByName: string | null;
  requestedAt: string;
  canReject: boolean;
  /** P3 WP-3O: rejecting an engine campaign needs a reason (the decision answers REASON_REQUIRED without one). */
  reasonRequired: true;
  /** P3 WP-3O: where the approver reviews it (Communications › Email campaigns). */
  reviewHref: string;
};

/**
 * Open approval levels this person may decide (Approve right, the level's approver rule, not their own
 * campaign). The item id is the approval REQUEST id, so a decision from the inbox is bound to the version
 * the approver saw: if the campaign changed meanwhile, the decision is refused as APPROVAL_STALE.
 * Without the campaigns feature or the right, the list is empty (never an error in the shared inbox).
 */
export async function listCampaignApprovalInbox(user: CampaignUser): Promise<CampaignApprovalInboxItem[]> {
  if (!user?.id || !user.tenantId) return [];
  return inTenant(user, async tx => {
    try {
      await assertAccess(tx, user, "approve");
    } catch (error) {
      if (error instanceof CommGateError || error instanceof CampaignServiceError) return [];
      throw error;
    }
    const rows = (await tx.query<Record<string, any>>(
      `select r.id, r."campaignId", r."versionId", r."contentHash", r.status, r.level, r."levelCount", r."approverRule", r."requestedBy", r.basis,
              r."policySnapshot"->>'name' as "policyName", r."createdAt",
              c.name as "campaignName", c."createdBy", c."submittedBy", c."currentVersionId",
              v."contentHash" as "versionHash", v."createdBy" as "versionAuthor", v."versionNumber",
              u.name as "requestedByName", u.email as "requestedByEmail"
         from "CommunicationApprovalRequest" r
         join "MarketingCampaign" c on c."tenantId" = r."tenantId" and c.id = r."campaignId"
         join "MarketingCampaignVersion" v on v."tenantId" = r."tenantId" and v.id = r."versionId"
         left join "User" u on u.id = r."requestedBy"
        where r."tenantId" = $1 and r.status = 'PENDING' and c.status = 'PENDING_APPROVAL' and c.engine = 'COMM_V1'
        order by r."createdAt" asc limit 200`,
      [user.tenantId],
    )).rows;
    const actor = { id: user.id, roleId: user.roleId ?? null, rights: campaignRightsFor(user) };
    const items: CampaignApprovalInboxItem[] = [];
    for (const row of rows) {
      const earlier = await earlierApprovers(tx, user.tenantId!, row.versionId, row.level);
      const decidable = canDecideApprovalRequest({
        request: { id: row.id, status: row.status, versionId: row.versionId, contentHash: row.contentHash, level: row.level, levelCount: row.levelCount, approverRule: row.approverRule, requestedBy: row.requestedBy },
        campaign: { createdBy: row.createdBy ?? null, submittedBy: row.submittedBy ?? null, currentVersionId: row.currentVersionId ?? null },
        version: { id: row.versionId, contentHash: row.versionHash, createdBy: row.versionAuthor ?? null },
        earlierApprovers: earlier,
        actor,
      }) && !earlier.includes(user.id);
      if (!decidable) continue;
      const level = row.levelCount > 1 ? `, level ${row.level} of ${row.levelCount}` : "";
      const rule = row.basis === "POLICY" ? `approval rule "${row.policyName}"` : "review requested";
      items.push({
        entityType: "CAMPAIGN",
        entityId: row.id,
        title: `Email campaign "${row.campaignName}"`,
        summary: `Version ${row.versionNumber} (${String(row.contentHash).slice(0, 12)}): ${rule}${level}`,
        requestedByName: row.requestedByName || row.requestedByEmail || null,
        requestedAt: iso(row.createdAt) ?? new Date(0).toISOString(),
        canReject: true,
        reasonRequired: true,
        reviewHref: `/dashboard/communications/campaigns/${encodeURIComponent(String(row.campaignId))}`,
      });
    }
    return items;
  });
}

/** Whether an approval-inbox CAMPAIGN id names an engine approval request or an engine campaign. */
export async function isEngineCampaignApprovalTarget(user: CampaignUser, entityId: string): Promise<boolean> {
  if (!user?.id || !user.tenantId) return false;
  return inTenant(user, async tx => {
    if (await campaignIdForApprovalRequest(tx, user.tenantId!, entityId)) return true;
    const found = await tx.query(`select 1 from "MarketingCampaign" where "tenantId" = $1 and id = $2 and engine = 'COMM_V1'`, [user.tenantId, entityId]);
    return !!found.rowCount;
  });
}

/**
 * /api/approvals/decide for an engine campaign. `entityId` is an approval request id (from the inbox:
 * the decision must concern that exact level) or a campaign id (its current open level). A rejection
 * needs a reason. Same rights, guards, audit and notifications as the transitions route.
 */
export async function decideCampaignApprovalItem(user: CampaignUser, entityId: string, decision: "APPROVE" | "REJECT", comment?: string | null) {
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "approve");
    const tenantId = user.tenantId!;
    const requestCampaign = await campaignIdForApprovalRequest(tx, tenantId, entityId);
    const row = await loadCampaign(tx, tenantId, requestCampaign ?? entityId, { lock: true });
    const result = await decideCampaignApproval(tx, user, row, { decision, expectedLockVersion: row.lockVersion, reason: comment?.trim() || null, requestId: requestCampaign ? entityId : null, now: new Date() });
    return { campaign: publicCampaign(result.campaign, campaignRightsFor(user)), ...(result.approval ? { approval: publicApprovalRequest(result.approval) } : {}) };
  });
}

/** DELETE /api/communications/campaigns/:id: cancel (campaigns are never deleted). */
export async function cancelCampaign(user: CampaignUser, campaignId: string, body: unknown) {
  const input = parse(cancelSchema, body);
  return requestCampaignTransition(user, campaignId, { action: "cancel", expectedLockVersion: input.expectedLockVersion, ...(input.reason ? { reason: input.reason } : {}) });
}

// ---------------------------------------------------------------------------------------------
// WP-3I: access for the A/B and resend service (communication-campaign-ab.ts), same checks as every route.
// ---------------------------------------------------------------------------------------------
export type CampaignAccessNeed = Need;

/**
 * Runs `work` in the person's workspace transaction after the same access check every campaign route makes
 * (feature keys, the right, MARKETING), with the engine campaign row (locked when asked).
 */
export function withCampaignAccess<T>(user: CampaignUser, need: Need, campaignId: string, options: { lock?: boolean }, work: (tx: TransactionClient, row: CampaignRow, tenantId: string) => Promise<T>): Promise<T> {
  return inTenant(user, async tx => {
    await assertAccess(tx, user, need);
    const tenantId = user.tenantId!;
    const row = await loadCampaign(tx, tenantId, campaignId, { lock: options.lock === true });
    return work(tx, row, tenantId);
  });
}

export function campaignAuditor(user: CampaignUser) {
  return auditor(user);
}

/** Parses a request body with one of the campaign schemas (INVALID_INPUT with the first bad field). */
export function parseCampaignInput<T>(schema: Parameters<typeof parse<T>>[0], body: unknown): T {
  return parse(schema, body);
}
