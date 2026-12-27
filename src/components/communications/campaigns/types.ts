import type { CampaignEstimate } from "@/lib/communication-campaigns/estimate";

// Communications P3 WP-3O: shapes returned by /api/communications/campaigns/** (WP-3A publicCampaign,
// WP-3E calendar, WP-3F/3I runs, A/B and resends, WP-3D audience preview, WP-3G estimate) and the plain
// words for their stable codes. Browser-safe: no server or crypto imports (the server modules that define
// these values import node:crypto, so the constants the UI needs are repeated here and kept in step by
// tests/comm-campaign-ui.test.ts).

export const CAMPAIGNS_PATH = "/dashboard/communications/campaigns";

export type CampaignStatusKey =
  | "DRAFT" | "VALIDATING" | "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "SCHEDULED" | "RUNNING"
  | "COMPLETED" | "PARTIAL" | "FAILED" | "PAUSED" | "CANCELLED";

export type CampaignAudience =
  | { type: "LEAD_LIST"; leadListId: string }
  | { type: "SAVED_VIEW"; savedViewId: string; module?: "LEADS" | "OPPORTUNITIES" }
  | { type: "FILTER"; filters: FilterAstGroup[] }
  | { type: "OPPORTUNITY"; filters: FilterAstGroup[] };

export type FilterAstGroup = { logic?: "AND" | "OR"; conditions: Array<{ field: string; operator?: string; value?: unknown }> };

export type RecurrenceView = {
  freq: "DAILY" | "WEEKLY" | "MONTHLY";
  interval?: number;
  time: string;
  byWeekday?: string[];
  byMonthDay?: number;
  startDate: string;
  until?: string;
  count?: number;
};

export type AbVariantView = { key: "B" | "C" | "D" | "E"; subject: string; templateId: string | null; senderIdentityId: string | null };
export type AbTestView = { variants: AbVariantView[]; testPercent: number; metric: "CLICKS" | "OPENS" | "CONVERSIONS"; windowHours: number; winnerRule: "MANUAL" | "HIGHEST_RATE" };

export type CampaignView = {
  id: string;
  name: string;
  description: string | null;
  status: CampaignStatusKey;
  lockVersion: number;
  subject: string | null;
  body: string;
  templateId: string | null;
  senderIdentityId: string | null;
  audience: CampaignAudience | null;
  audiencePolicy: "SNAPSHOT" | "DYNAMIC";
  maxRecipients: number | null;
  budgetCredits: number | null;
  scheduledAt: string | null;
  scheduleTimezone: string | null;
  recurrence?: RecurrenceView | null;
  missedRunPolicy?: { lateSend: boolean; lateSendMaxMinutes?: number } | null;
  quietHours?: { enabled: boolean; start: string; end: string; timezone?: string } | null;
  trackingMode: "ON" | "OFF";
  utmDefaults: Record<string, string>;
  currentVersionId: string | null;
  approvedVersionId: string | null;
  approvalBasis: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  submittedBy: string | null;
  submittedAt: string | null;
  statusReason: string | null;
  nextOccurrenceAt: string | null;
  purposeKey: string | null;
  abTest: AbTestView | null;
  createdBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  rights?: { manage: boolean; approve: boolean };
};

export type CampaignVersionView = { id: string; versionNumber: number; contentHash: string; createdBy: string | null; createdAt: string | null };

export type RunView = {
  id: string;
  kind: "ONE_TIME" | "RECURRING" | "REMAINDER" | "RESEND" | string;
  parentRunId: string | null;
  status: string;
  statusReason: string | null;
  versionId: string;
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  releaseAt: string | null;
  counts: Record<string, number | undefined>;
  waitingReason: string | null;
  ab: { assigned: Record<string, number>; holdout: number; testPercent: number | null } | null;
  winner?: { variantKey?: string; method?: string; label?: string; early?: boolean } | null;
  resendBasis?: string | null;
};

export type AbVariantResult = {
  key: string;
  recipients?: number;
  messages?: number;
  delivered: number;
  uniqueOpens?: number | null;
  uniqueClicks?: number | null;
  conversions?: number | null;
  metricCount: number | null;
  rate: number | null;
  differenceFromAPoints: number | null;
  subject: string | null;
};

export type AbTestResultView = {
  runId: string;
  runStatus: string;
  metric: AbTestView["metric"];
  metricLabel: string;
  windowHours: number;
  window: { startsAt: string | null; endsAt: string | null; ended: boolean };
  testPercent: number;
  holdout: number;
  winnerRule: AbTestView["winnerRule"];
  ruleLabel: string | null;
  variants: AbVariantResult[];
  remainder: { runId: string; status: string; releaseAt: string | null; winner: { variantKey?: string; label?: string; early?: boolean } | null; held: number } | null;
  caveats: string[];
  countedUntil: string;
};

export type ResendPreviewView = {
  parentRunId: string;
  basis: "NOT_OPENED" | "NOT_CLICKED";
  caveat: string;
  minDelayHours: number;
  earliestAt: string;
  estimatedRecipients: number;
  budgetRemaining: number | null;
  previousResends: number;
  resendInProgress: boolean;
  problems: string[];
};

export type CalendarEntryView = {
  source: "SCHEDULED" | "RUN";
  campaignId: string;
  campaignName: string;
  occurrenceKey: string;
  occurrenceAt: string;
  scheduleTimezone: string;
  scheduleLocalDateTime: string;
  workspaceLocalDateTime: string;
  kind: "ONE_TIME" | "RECURRING";
  dstAdjustment: string;
  quietHoursReleaseAt: string | null;
  runId: string | null;
  runStatus: string | null;
  runReason: string | null;
};

export type CalendarView = { timeZone: string; from?: string; to?: string; occurrences: CalendarEntryView[]; truncated: boolean };

export type AudiencePreviewView = {
  sourceType: CampaignAudience["type"];
  module: "LEAD" | "OPPORTUNITY";
  purposeKey: string;
  totalRecords: number;
  sample: { records: number; complete: boolean; eligible: number; excluded: number; byReason: Record<string, number> };
  samples: Array<{ entityType: string; entityId: string; address: string | null; eligible: boolean; reason: string | null }>;
  fields: string[];
};

export type CampaignEstimateView = CampaignEstimate & { campaignId: string; lockVersion: number; generatedAt: string };

// ---------------------------------------------------------------------------------------------
// Constants repeated from server modules (kept in step by tests).
// ---------------------------------------------------------------------------------------------
export const AB_VARIANT_KEYS = ["A", "B", "C", "D", "E"] as const;
export const AB_TEST_PERCENT_MIN = 10;
export const AB_TEST_PERCENT_MAX = 50;
export const AB_SPLIT_ALL_PERCENT = 100;
export const AB_WINDOW_HOURS_MIN = 4;
export const AB_WINDOW_HOURS_MAX = 168;
export const LATE_SEND_MAX_MINUTES = 24 * 60;
export const MISSED_RUN_GRACE_MINUTES = 30;
export const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------
type Tone = "success" | "warning" | "danger" | "info" | "neutral" | "accent";

export const CAMPAIGN_STATUS_TEXT: Record<CampaignStatusKey, { label: string; tone: Tone }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  VALIDATING: { label: "Checking", tone: "info" },
  PENDING_APPROVAL: { label: "Waiting for approval", tone: "warning" },
  APPROVED: { label: "Approved", tone: "info" },
  REJECTED: { label: "Rejected", tone: "danger" },
  SCHEDULED: { label: "Scheduled", tone: "info" },
  RUNNING: { label: "Sending", tone: "accent" },
  COMPLETED: { label: "Completed", tone: "success" },
  PARTIAL: { label: "Partly sent", tone: "warning" },
  FAILED: { label: "Failed", tone: "danger" },
  PAUSED: { label: "Paused", tone: "warning" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
};

export const RUN_STATUS_TEXT: Record<string, { label: string; tone: Tone }> = {
  DUE: { label: "Due", tone: "info" },
  PENDING: { label: "Starting", tone: "info" },
  EXPANDING: { label: "Building the audience", tone: "info" },
  DISPATCHING: { label: "Sending", tone: "accent" },
  PAUSED: { label: "Paused", tone: "warning" },
  HELD: { label: "Held", tone: "warning" },
  COMPLETED: { label: "Completed", tone: "success" },
  PARTIAL: { label: "Partly sent", tone: "warning" },
  FAILED: { label: "Failed", tone: "danger" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
  SKIPPED: { label: "Skipped", tone: "neutral" },
};

export const RUN_KIND_TEXT: Record<string, string> = {
  ONE_TIME: "Send",
  RECURRING: "Recurring send",
  REMAINDER: "A/B remainder (winner)",
  RESEND: "Resend",
};

/** Held, skipped and waiting reasons on runs (WP-3D, 3E, 3F, 3H, 3K), in plain words. */
export const RUN_REASON_TEXT: Record<string, string> = {
  AUDIENCE_CAP_EXCEEDED: "More eligible recipients than the approved cap. Edit the cap and submit again.",
  FIELD_NOT_PERMITTED: "The person who owns the send can no longer see a field the audience uses.",
  OWNER_INACTIVE: "The person who owns the send is no longer active.",
  OWNER_FORBIDDEN: "The person who owns the send no longer has \"Email campaigns: Manage\".",
  PURPOSE_UNAVAILABLE: "The campaign's message purpose isn't available.",
  AUDIENCE_DEFINITION_MISSING: "The approved version has no audience.",
  AUDIENCE_SOURCE_UNAVAILABLE: "The list or view is gone, or its filters can't be applied.",
  SNAPSHOT_FAILED: "The audience snapshot couldn't be built.",
  CAMPAIGN_NOT_APPROVED: "The campaign isn't approved any more.",
  APPROVED_VERSION_MISSING: "The approved version is missing.",
  RUN_VERSION_NOT_APPROVED: "This send's version isn't the approved one.",
  APPROVAL_HASH_MISMATCH: "The content changed after approval.",
  VERSION_CONTENT_HASH_INVALID: "The approved content doesn't match its fingerprint.",
  APPROVAL_INCOMPLETE: "Not every approval level is complete.",
  MODULE_DISABLED: "Marketing is turned off for this workspace.",
  FEATURE_DISABLED: "Email campaigns are turned off for this workspace.",
  TRIAL_EXPIRED: "The email trial has ended.",
  COMMUNICATIONS_PAUSED: "Unnatify has paused all workspace email for now. Sending continues when the pause ends.",
  TENANT_INACTIVE: "This workspace isn't active.",
  REPUTATION_PAUSED: "Email is paused for this workspace because of bounces or complaints. Unnatify support restores it.",
  REPUTATION_RESTRICTED: "Marketing email is restricted for this workspace because of bounces or complaints.",
  DOMAIN_REPUTATION_PAUSED: "Email from this sending domain is paused because of bounces or complaints.",
  DOMAIN_REPUTATION_RESTRICTED: "Marketing email from this sending domain is restricted because of bounces or complaints.",
  DAILY_CAP_EXCEEDED: "Today's sending limit is reached; sending continues when there's room.",
  DOMAIN_DAILY_CAP_EXCEEDED: "Today's limit for this sending domain is reached; sending continues when there's room.",
  WARMUP_CAP: "The warm-up limit for today is reached; sending continues tomorrow.",
  CREDIT_ACCOUNT_MISSING: "This workspace has no email credit account yet. Ask Unnatify support.",
  PRICE_NOT_CONFIGURED: "No email price is set yet. Ask Unnatify support.",
  INSUFFICIENT_CREDITS: "Not enough email credits.",
  QUIET_HOURS: "Waiting for quiet hours to end.",
  MISSED_AFTER_GRACE: "Skipped: it was more than 30 minutes late and late sending is off.",
  MISSED_AFTER_LATE_SEND_WINDOW: "Skipped: it was later than the late-sending window.",
  OCCURRENCE_MISSED: "The only scheduled send was missed.",
  SCHEDULE_INVALID: "The approved schedule couldn't be read.",
  CAMPAIGN_REOPENED: "Cancelled because the campaign went back to draft.",
  CAMPAIGN_CANCELLED: "Cancelled with the campaign.",
  CAMPAIGN_PAUSED: "Paused with the campaign.",
  FAILING_STREAK: "Stopped after repeated errors.",
  AB_REMAINDER_SKIPPED: "No version was sent to the held recipients.",
  WINNER_SELECTED: "A version was chosen for the held recipients.",
  AWAITING_WINNER: "Waiting for a version to be chosen.",
  STALLED: "No progress for a while; Unnatify has been alerted.",
};

/** Run count keys shown in the monitor, in order. Eligible, dispatched and accepted are separate counts, not a funnel. */
export const RUN_COUNT_LABELS: Array<{ key: string; label: string }> = [
  { key: "records", label: "Records in the audience" },
  { key: "eligible", label: "Eligible" },
  { key: "dispatched", label: "Dispatched" },
  { key: "accepted", label: "Accepted by the provider" },
  { key: "unknownAcceptance", label: "Acceptance not confirmed yet" },
  { key: "failed", label: "Failed" },
  { key: "skippedDoNotEmail", label: "Skipped: Do not Email" },
  { key: "suppressedAtSend", label: "Suppressed at send" },
  { key: "refusedAtIntent", label: "Refused when queued" },
  { key: "cancelledAtSend", label: "Cancelled before sending" },
  { key: "notDispatched", label: "Not dispatched" },
  { key: "abHoldout", label: "Held for the A/B winner" },
  { key: "creditsCaptured", label: "Credits used" },
  { key: "creditsReleased", label: "Credits released" },
  { key: "creditsHeld", label: "Credits held (acceptance unknown)" },
];

/** WP-3D exclusion reasons (definition.ts EXCLUSION_REASONS). Do not Email is counted under OPTED_OUT. */
export const EXCLUSION_REASON_TEXT: Record<string, string> = {
  NO_EMAIL: "No email address",
  INVALID_ADDRESS: "Address not valid",
  SUPPRESSED: "Suppressed (bounce, complaint or unsubscribe)",
  OPTED_OUT: "Do not Email or opted out",
  CONSENT_REQUIRED: "No recorded consent",
  PURPOSE_UNAVAILABLE: "Message purpose unavailable",
  DUPLICATE_ADDRESS: "Same address as another record",
  FIELD_NOT_PERMITTED: "Hidden field for this record type",
  NOT_VISIBLE: "Outside your record access",
};

export const ESTIMATE_PROBLEM_TEXT: Record<string, string> = {
  NO_ELIGIBLE_RECIPIENTS: "Nobody in this audience can be emailed right now.",
  AUDIENCE_CAP_EXCEEDED: "More eligible recipients than the recipient cap: the send would be held for a new approval.",
  BUDGET_BELOW_AUDIENCE: "The budget doesn't cover everyone: sending would stop at the budget and end as partly sent.",
  CREDIT_ACCOUNT_MISSING: "This workspace has no email credit account yet. Ask Unnatify support.",
  PRICE_NOT_CONFIGURED: "No email price is set yet, so nothing can be sent. Ask Unnatify support.",
  INSUFFICIENT_CREDITS: "Not enough email credits for this send right now.",
};

export const RESEND_PROBLEM_TEXT: Record<string, string> = {
  RESEND_OF_RESEND_NOT_ALLOWED: "Resend the original send instead of a resend.",
  RESEND_PARENT_NOT_FINISHED: "The send hasn't finished yet.",
  RESEND_CAMPAIGN_STATE: "The campaign's state doesn't allow a resend.",
  RESEND_VERSION_NOT_APPROVED: "This send's version isn't the approved one any more.",
  RESEND_MARKETING_ONLY: "Only marketing email can be resent.",
  RESEND_REQUIRES_TRACKING: "Resends need open and click tracking, which was off for this send.",
  RESEND_BUDGET_EXHAUSTED: "This send's budget is used up.",
  REPUTATION_PAUSED: RUN_REASON_TEXT.REPUTATION_PAUSED,
  REPUTATION_RESTRICTED: RUN_REASON_TEXT.REPUTATION_RESTRICTED,
  DOMAIN_REPUTATION_PAUSED: RUN_REASON_TEXT.DOMAIN_REPUTATION_PAUSED,
  DOMAIN_REPUTATION_RESTRICTED: RUN_REASON_TEXT.DOMAIN_REPUTATION_RESTRICTED,
};

/**
 * Submit / save validation codes (WP-3A draftValidationErrors and referenceErrors, WP-3E validateSchedule,
 * WP-3I abDraftErrors, WP-3D freeze, WP-3F launch checks) → the composer field that fixes it and the words.
 */
export const VALIDATION_TEXT: Record<string, { field: ComposerFieldId; message: string }> = {
  NAME_REQUIRED: { field: "campaign-name", message: "Give the campaign a name." },
  SUBJECT_REQUIRED: { field: "campaign-subject", message: "Add a subject line." },
  CONTENT_REQUIRED: { field: "campaign-template", message: "Pick a template or write the email body." },
  AUDIENCE_REQUIRED: { field: "campaign-audience", message: "Choose who receives the campaign." },
  CATEGORY_NOT_ALLOWED: { field: "campaign-name", message: "Only marketing campaigns are available." },
  MAX_RECIPIENTS_REQUIRED_FOR_DYNAMIC: { field: "campaign-max-recipients", message: "A live (dynamic) audience needs a recipient cap." },
  SCHEDULE_IN_PAST: { field: "campaign-schedule", message: "The send time has already passed. Choose a later time." },
  SCHEDULE_REQUIRED: { field: "campaign-schedule", message: "Set a send time." },
  SCHEDULE_TIMEZONE_INVALID: { field: "campaign-timezone", message: "Choose a valid time zone." },
  SCHEDULE_AMBIGUOUS: { field: "campaign-schedule", message: "Choose either one send time or a repeating schedule, not both." },
  SCHEDULE_INVALID: { field: "campaign-schedule", message: "The send time isn't valid." },
  RECURRENCE_INVALID: { field: "campaign-schedule", message: "The repeating schedule isn't valid." },
  RECURRENCE_NO_FUTURE_OCCURRENCE: { field: "campaign-schedule", message: "The repeating schedule has no future send. Change the start or end." },
  RECURRENCE_NOT_AVAILABLE: { field: "campaign-schedule", message: "Repeating schedules aren't available yet." },
  MISSED_RUN_POLICY_INVALID: { field: "campaign-late-send", message: "The late-sending window must be between 1 minute and 24 hours." },
  QUIET_HOURS_INVALID: { field: "campaign-quiet-hours", message: "Quiet hours need a start and an end that differ." },
  TEMPLATE_NOT_FOUND: { field: "campaign-template", message: "The chosen template isn't in this workspace." },
  TEMPLATE_NOT_APPROVED: { field: "campaign-template", message: "The chosen template isn't approved yet. Get it approved, or choose another one." },
  SENDER_NOT_FOUND: { field: "campaign-sender", message: "The chosen sender isn't active in this workspace." },
  AUDIENCE_LIST_NOT_FOUND: { field: "campaign-audience", message: "The chosen list isn't in this workspace." },
  AUDIENCE_VIEW_NOT_FOUND: { field: "campaign-audience", message: "The chosen view isn't in this workspace." },
  AUDIENCE_OPPORTUNITIES_NOT_OPEN: { field: "campaign-audience", message: "Your role doesn't include opportunities, so you can't send to them. Choose another audience." },
  AUDIENCE_VIEW_NOT_OPEN: { field: "campaign-audience", message: "You can't open the chosen view. Choose another one." },
  AUDIENCE_LIST_NOT_OPEN: { field: "campaign-audience", message: "You can't open the chosen list. Choose another one." },
  AUDIENCE_SOURCE_NOT_FOUND: { field: "campaign-audience", message: "The chosen list or view wasn't found." },
  AUDIENCE_SOURCE_UNSUPPORTED: { field: "campaign-audience", message: "That audience can't be used for email campaigns." },
  FIELD_NOT_PERMITTED: { field: "campaign-audience", message: "The audience or personalisation uses a field you can't see." },
  PURPOSE_UNAVAILABLE: { field: "campaign-audience", message: "No marketing message purpose is available in this workspace." },
  TEMPLATE_HTML_NOT_READY: { field: "campaign-template", message: "The template has no rendered email yet. Open it in the builder and save it." },
  AB_VARIANT_COUNT: { field: "campaign-ab", message: "An A/B test needs 2 to 5 versions." },
  AB_VARIANT_KEYS_NOT_SEQUENTIAL: { field: "campaign-ab", message: "Versions must be B, C, D and E in order." },
  AB_VARIANTS_IDENTICAL: { field: "campaign-ab", message: "Each version must differ from the others in subject, template or sender." },
  AB_TEST_PERCENT_INVALID: { field: "campaign-ab", message: `The test share must be ${AB_TEST_PERCENT_MIN}–${AB_TEST_PERCENT_MAX} %, or 100 % to split everyone.` },
  AB_METRIC_INVALID: { field: "campaign-ab", message: "Choose how the versions are compared." },
  AB_METRIC_NEEDS_TRACKING: { field: "campaign-tracking", message: "Comparing opens or clicks needs tracking on." },
  AB_WINDOW_INVALID: { field: "campaign-ab", message: `The results window must be ${AB_WINDOW_HOURS_MIN} hours to 7 days.` },
  AB_RULE_METRIC_UNAVAILABLE: { field: "campaign-ab", message: "Automatic choice isn't available for that comparison." },
  AB_REMAINDER_NOT_RECURRING: { field: "campaign-ab", message: "A recurring campaign can only split everyone (100 %): there's no later send for a winner." },
  AB_SEED_MISSING: { field: "campaign-ab", message: "Save the A/B settings again." },
  AB_VARIANT_NOT_SUPPORTED: { field: "campaign-ab", message: "That many versions isn't supported yet." },
};

export type ComposerFieldId =
  | "campaign-name" | "campaign-subject" | "campaign-template" | "campaign-sender" | "campaign-audience"
  | "campaign-max-recipients" | "campaign-budget" | "campaign-schedule" | "campaign-timezone" | "campaign-late-send"
  | "campaign-quiet-hours" | "campaign-tracking" | "campaign-utm" | "campaign-ab";

export type ApiProblem = {
  code: string | null;
  message: string;
  /** Each code with its field and words (unknown codes keep the code, so nothing is hidden). */
  errors: Array<{ code: string; field: ComposerFieldId | null; message: string }>;
  fields: string[];
  earliestAt: string | null;
};

/** Reads an apiFetch error (error.body carries errorCode, errors, field, fields, earliestAt). */
export function apiProblem(error: unknown, fallback = "Something went wrong. Try again."): ApiProblem {
  const caught = error as { message?: string; body?: Record<string, unknown> } | null;
  const body = (caught?.body ?? {}) as { errorCode?: unknown; errors?: unknown; field?: unknown; fields?: unknown; earliestAt?: unknown };
  const codes = Array.isArray(body.errors) ? body.errors.filter((code): code is string => typeof code === "string") : [];
  const code = typeof body.errorCode === "string" ? body.errorCode : null;
  const list = codes.length ? codes : code && VALIDATION_TEXT[code] ? [code] : [];
  return {
    code,
    message: (typeof caught?.message === "string" && caught.message) || fallback,
    errors: list.map((item) => ({ code: item, field: VALIDATION_TEXT[item]?.field ?? null, message: VALIDATION_TEXT[item]?.message ?? RUN_REASON_TEXT[item] ?? `Not ready: ${item}` })),
    fields: Array.isArray(body.fields) ? body.fields.filter((field): field is string => typeof field === "string") : [],
    earliestAt: typeof body.earliestAt === "string" ? body.earliestAt : null,
  };
}

export function formatPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "N/A";
  return `${(rate * 100).toFixed(1)} %`;
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "N/A";
  return value.toLocaleString("en-IN");
}
