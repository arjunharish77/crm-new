// Communications P2 WP-M (P2_PLAN §7.9; spec §16; D10 basic): the basic tenant email report datasets.
// Browser-safe: no server or database imports. The server half (SQL, access, freshness) is
// src/lib/server/comm-email-reports.ts; the Reports library lists these keys in
// src/app/dashboard/reports/_components/report-shared.tsx (INBUILT_REPORT_OPTIONS).
//
// Rules every dataset follows (spec §16):
// - Workspace-scoped: the workspace always comes from the session; every query filters on it and
//   runs in a tenant transaction (restricted login under ENFORCE_TENANT_RLS).
// - Empty data is "no data" (a rate with a zero denominator is null), an unsupported metric is the
//   string "N/A" (never 0). Legacy (B10) messages have no provider delivery events, so their
//   delivery, bounce and complaint rates are N/A.
// - Freshness and the metric version are returned with every result.
// - Campaign-level analytics are P3 WP-3L. The message dimensions are a keyed registry so WP-3L can add
//   campaign / run / variant dimensions (CommunicationOutbox."campaignId", "campaignRunId",
//   "campaignVariantKey") without changing the result shape.

export const EMAIL_REPORT_METRIC_VERSION = "email-basic-v1";

export const EMAIL_REPORT_KEYS = ["email_messages", "email_delivery", "email_credits", "email_suppressions"] as const;
export type EmailReportKey = (typeof EMAIL_REPORT_KEYS)[number];

/** Who may read a dataset: WORKSPACE = Tenant Admin or a user who sees all records; ADMIN = Tenant Admin only. */
export type EmailReportAccess = "WORKSPACE" | "ADMIN";

export const EMAIL_MESSAGE_DIMENSION_KEYS = ["status", "category", "sender", "domain", "day", "route", "entryPoint", "reason"] as const;
export type EmailMessageDimension = (typeof EMAIL_MESSAGE_DIMENSION_KEYS)[number];

export type EmailReportDataset = {
  key: EmailReportKey;
  label: string;
  description: string;
  access: EmailReportAccess;
  /** Dimensions accepted by ?groupBy= (empty: the dataset has a fixed shape). */
  dimensions: readonly EmailMessageDimension[];
  defaultGroupBy: EmailMessageDimension | null;
  /** How each metric is counted, shown under the report and in the export notes. */
  definitions: Readonly<Record<string, string>>;
};

export const EMAIL_REPORT_DATASETS: Readonly<Record<EmailReportKey, EmailReportDataset>> = {
  email_messages: {
    key: "email_messages",
    label: "Email messages",
    description: "Emails created in the period by status, category, sender, domain, day, route, entry point or reason. Counts add up to the total.",
    access: "WORKSPACE",
    dimensions: EMAIL_MESSAGE_DIMENSION_KEYS,
    defaultGroupBy: "status",
    definitions: {
      total: "Emails created in the period (workspace time zone). Amazon SES simulator test messages are left out.",
      queued: "Waiting to be sent or being sent now (QUEUED, SENDING).",
      accepted: "Accepted by the provider for delivery (SENT). Acceptance is not delivery.",
      unknownAcceptance: "The send may have reached the provider; waiting for provider evidence or a manual decision (UNKNOWN_ACCEPTANCE).",
      failed: "Refused permanently before acceptance (FAILED).",
      blocked: "Not sent because of a do-not-email rule, suppression or a cancelled send (SUPPRESSED, CANCELLED).",
      expired: "Not sent before its deadline (EXPIRED).",
      needsManualDecision: "Unnatify email messages whose outcome needs a manual decision (also counted in their status).",
    },
  },
  email_delivery: {
    key: "email_delivery",
    label: "Email delivery, bounces and complaints",
    description: "Delivery, hard bounce and complaint rates of the emails accepted in the period. Rates use accepted emails as the denominator.",
    access: "WORKSPACE",
    dimensions: ["day", "category", "sender", "domain", "entryPoint"],
    defaultGroupBy: "day",
    definitions: {
      accepted: "Unnatify email (Amazon SES) messages created in the period and accepted by SES (the send cohort).",
      delivered: "Accepted messages with a provider delivery event.",
      pending: "Accepted messages with no delivery, bounce, rejection or complaint yet (pending, shown apart).",
      hardBounced: "Accepted messages with a permanent bounce.",
      softBounced: "Accepted messages with only temporary or undetermined bounces.",
      complained: "Accepted messages the recipient marked as spam.",
      rejected: "Accepted by the API but not sent on by SES (reject or rendering failure).",
      deliveryRatePct: "Delivered / accepted, in percent. Empty when nothing was accepted.",
      bounceRatePct: "Hard bounced / accepted, in percent (the provider's own reputation metric is on the reputation page).",
      complaintRatePct: "Complained / accepted, in percent.",
      legacySent: "Emails sent through the workspace's own connector (legacy route) in the period.",
      legacyDeliveryRatePct: "N/A: the legacy route has no provider delivery events.",
    },
  },
  email_credits: {
    key: "email_credits",
    label: "Email credits: used and balance",
    description: "Credits reserved, used, released, granted and expired per day, with the balance available now.",
    access: "ADMIN",
    dimensions: [],
    defaultGroupBy: null,
    definitions: {
      reserved: "Credits put aside when an email was queued.",
      used: "Credits captured for emails accepted by the provider.",
      released: "Reserved credits given back (the email was not sent).",
      granted: "Prepaid or included credits added.",
      expired: "Prepaid credits that expired unused.",
      adjusted: "Manual adjustments by Unnatify (signed).",
      availableNow: "Credits that can be used right now (included, prepaid and postpaid headroom).",
    },
  },
  email_suppressions: {
    key: "email_suppressions",
    label: "Email suppressions and Do not Email",
    description: "Suppressed addresses by reason and leads marked Do not Email, with what changed in the period.",
    access: "ADMIN",
    dimensions: [],
    defaultGroupBy: null,
    definitions: {
      active: "Entries in force now.",
      addedInPeriod: "Entries added (or leads marked) in the period.",
      removedInPeriod: "Entries revoked (or leads unmarked) in the period.",
    },
  },
};

export function isEmailReportKey(value: unknown): value is EmailReportKey {
  return typeof value === "string" && (EMAIL_REPORT_KEYS as readonly string[]).includes(value);
}

export function parseEmailReportGroupBy(dataset: EmailReportDataset, value: string | null | undefined): EmailMessageDimension | null {
  if (!dataset.dimensions.length) return null;
  if (value && (dataset.dimensions as readonly string[]).includes(value)) return value as EmailMessageDimension;
  return dataset.defaultGroupBy;
}

/** The string every unsupported metric carries (spec §16: unsupported is N/A, never zero). */
export const NOT_APPLICABLE = "N/A" as const;

/** Percent with two decimals, or null ("no data") when the denominator is zero. */
export function ratePercent(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10_000) / 100;
}

/** Maximum report window, in days (inclusive). Longer ranges are clamped to the most recent days. */
export const EMAIL_REPORT_MAX_DAYS = 366;
export const EMAIL_REPORT_DEFAULT_DAYS = 30;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function validDay(value: string | null | undefined): string | null {
  if (!value || !DAY.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : value;
}
function addDays(day: string, delta: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/**
 * The report window as inclusive calendar days in the workspace time zone. `today` is the workspace's
 * current day. Defaults to the last 30 days; swaps a reversed range; clamps to 366 days, keeping `to`.
 */
export function emailReportWindow(input: { from?: string | null; to?: string | null }, today: string): { from: string; to: string; clamped: boolean } {
  let from = validDay(input.from);
  let to = validDay(input.to);
  if (!to) to = from && from > today ? from : today;
  if (!from) from = addDays(to, -(EMAIL_REPORT_DEFAULT_DAYS - 1));
  if (from > to) [from, to] = [to, from];
  const earliest = addDays(to, -(EMAIL_REPORT_MAX_DAYS - 1));
  if (from < earliest) return { from: earliest, to, clamped: true };
  return { from, to, clamped: false };
}

/** Every day of the window, oldest first (for a zero-filled day series). */
export function emailReportDays(window: { from: string; to: string }): string[] {
  const days: string[] = [];
  for (let day = window.from; day <= window.to && days.length < EMAIL_REPORT_MAX_DAYS; day = addDays(day, 1)) days.push(day);
  return days;
}

export type MessageCounts = {
  total: number; queued: number; accepted: number; unknownAcceptance: number; failed: number; blocked: number; expired: number; needsManualDecision: number;
};

/** T23 basic reconciliation: the status buckets add up to the total. */
export function messageCountsReconcile(row: MessageCounts): boolean {
  return row.queued + row.accepted + row.unknownAcceptance + row.failed + row.blocked + row.expired === row.total;
}
