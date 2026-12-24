// Communications P2 WP-M (P2_PLAN §7.9; spec §16; D10 basic): the basic tenant email report datasets.
// Browser-safe: no server or database imports. The server half (SQL, access, freshness) is
// src/lib/server/comm-email-reports.ts; the Reports library lists these keys in
// src/lib/report-catalog.ts (INBUILT_REPORT_OPTIONS).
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
    description: "How many emails were created, sent, failed or held back.",
    access: "WORKSPACE",
    dimensions: EMAIL_MESSAGE_DIMENSION_KEYS,
    defaultGroupBy: "status",
    definitions: {
      total: "Emails created in the period (workspace time zone). Test messages are left out.",
      queued: "Waiting to be sent, or being sent now.",
      accepted: "Handed over for delivery. That does not mean it arrived.",
      unknownAcceptance: "It may have been sent. We are waiting for proof, or for someone to decide.",
      failed: "Refused for good before it was sent.",
      blocked: "Not sent because the address is blocked, the lead is marked Do not Email, or the send was cancelled.",
      expired: "Not sent before its deadline.",
      needsManualDecision: "Emails whose result someone has to decide. They are also counted in their status.",
    },
  },
  email_delivery: {
    key: "email_delivery",
    label: "Email delivery",
    description: "How many sent emails were delivered, bounced or marked as spam.",
    access: "WORKSPACE",
    dimensions: ["day", "category", "sender", "domain", "entryPoint"],
    defaultGroupBy: "day",
    definitions: {
      accepted: "Emails created in the period through Unnatify email and handed over for delivery.",
      delivered: "Sent emails confirmed as delivered.",
      pending: "Sent emails with no result yet.",
      hardBounced: "Sent emails that came back for good, such as a wrong address.",
      softBounced: "Sent emails that came back for now, such as a full mailbox.",
      complained: "Sent emails the person marked as spam.",
      rejected: "Handed over but not sent on, for example because the content could not be used.",
      deliveryRatePct: "Delivered out of sent.",
      bounceRatePct: "Bounced for good out of sent. The email provider's own figure is on the reputation page.",
      complaintRatePct: "Marked as spam out of sent.",
      legacySent: "Emails sent in the period through the workspace's own email connector.",
      legacyDeliveryRatePct: "Not measured: the workspace's own connector does not report delivery.",
    },
  },
  email_credits: {
    key: "email_credits",
    label: "Email credits",
    description: "Credits used and added each day, and what is left now.",
    access: "ADMIN",
    dimensions: [],
    defaultGroupBy: null,
    definitions: {
      reserved: "Credits put aside when an email was queued.",
      used: "Credits spent on sent emails.",
      released: "Set-aside credits given back because the email was not sent.",
      granted: "Prepaid or included credits added.",
      expired: "Prepaid credits that expired unused.",
      adjusted: "Corrections made by Unnatify.",
      availableNow: "Credits you can use now.",
    },
  },
  email_suppressions: {
    key: "email_suppressions",
    label: "Blocked email addresses",
    description: "Addresses we no longer email and why, including leads marked Do not Email.",
    access: "ADMIN",
    dimensions: [],
    defaultGroupBy: null,
    definitions: {
      active: "Blocked now.",
      addedInPeriod: "Blocked or marked in the period.",
      removedInPeriod: "Unblocked or unmarked in the period.",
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
