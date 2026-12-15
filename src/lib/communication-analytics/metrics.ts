import { csvQuotedCell } from "@/lib/csv-safe";

// Communications P3 WP-3L (spec §16 metrics table; P3_PLAN §6.12; LEDGER P3-01 Q7, Q15): metric
// definitions, denominators, N/A rules, the versioned attribution model and the safe CSV writer. Pure.
//
// Cohorts: every count belongs to the message's SEND time (the outbox row's createdAt), so unique counts
// add up across buckets and a rate always divides events of a cohort by the same cohort.
// Denominators are separate, never a nested funnel:
//   delivery rate   = delivered / accepted               (pending shown apart)
//   bounce rate     = bounced / accepted
//   complaint rate  = complained / delivered
//   open rate       = messages opened / delivered messages whose open tracking was on    (estimate)
//   click rate      = messages clicked / delivered messages whose click tracking was on  (all clicks)
//   human click rate= messages with a click not flagged automated / the same denominator
// A rate whose denominator is zero, or whose metric the scope never measured, is null ("N/A"), never 0.
// For campaign runs, eligible (expansion), dispatched (chunks) and accepted (provider) are three more
// separate denominators (WP-3F run counts), shown side by side.

export const METRIC_VERSION = 1;
export const RAW_EVENT_RETENTION_DAYS = 90;
export const AGGREGATE_RETENTION_DAYS = 730;
/** Rollup buckets older than this are frozen: their raw events may already be gone, so they are never recomputed. */
export const ROLLUP_FROZEN_AFTER_DAYS = RAW_EVENT_RETENTION_DAYS - 5;

export const ATTRIBUTION_MODEL = {
  id: "LAST_ELIGIBLE_COMMUNICATION_CLICK",
  version: 1,
  windowDays: 7,
  minWindowDays: 1,
  maxWindowDays: 30,
  label: "Attributed, not caused",
  description:
    "Each conversion is credited to the last campaign email click by the same lead within the window before it. Opens and deliveries never count; clicks flagged as automated never count. A credited conversion is attributed, not caused: it does not show the email made it happen.",
} as const;

export const CAVEATS = {
  opens: "Opens are estimates. Privacy features (for example Apple Mail Privacy Protection) can record opens that never happened, and blocked images hide real ones.",
  clicks: "Clicks include automated clicks by mail security scanners. 'Human-like' clicks leave out clicks flagged as automated; the flag is a heuristic, not proof.",
  attribution: `${ATTRIBUTION_MODEL.label}. Last eligible click within the window before the conversion (model ${ATTRIBUTION_MODEL.id} v${ATTRIBUTION_MODEL.version}).`,
  cohort: "Counts are grouped by when each email was sent (its cohort). Later events (deliveries, clicks) are added to the email's send day.",
  financial: "Amounts are estimates from the price in force when each credit was reserved, in that price's currency.",
} as const;

export type RollupCounts = {
  messages: number; accepted: number; delivered: number; pending: number; bounced: number; complained: number; rejected: number;
  failed: number; suppressed: number; cancelled: number; expired: number; unknownAcceptance: number; queued: number;
  deliveredClickTracked: number; deliveredOpenTracked: number;
  opensTotal: number; opensUnique: number; opensAutomated: number;
  clicksTotal: number; clicksUnique: number; clicksHumanTotal: number; clicksHumanUnique: number; clicksAutomated: number;
  creditsReserved: number; creditsHeld: number; creditsCaptured: number; creditsReleased: number;
};

export const COUNT_KEYS: Array<keyof RollupCounts> = [
  "messages", "accepted", "delivered", "pending", "bounced", "complained", "rejected", "failed", "suppressed", "cancelled", "expired",
  "unknownAcceptance", "queued", "deliveredClickTracked", "deliveredOpenTracked", "opensTotal", "opensUnique", "opensAutomated",
  "clicksTotal", "clicksUnique", "clicksHumanTotal", "clicksHumanUnique", "clicksAutomated", "creditsReserved", "creditsHeld",
  "creditsCaptured", "creditsReleased",
];

export function emptyCounts(): RollupCounts {
  return Object.fromEntries(COUNT_KEYS.map((key) => [key, 0])) as RollupCounts;
}

export function addCounts(into: RollupCounts, row: Partial<Record<keyof RollupCounts, unknown>>): RollupCounts {
  for (const key of COUNT_KEYS) into[key] += Number(row[key] ?? 0) || 0;
  return into;
}

/** A ratio rounded to 4 decimals, or null (N/A) when the denominator is zero. */
export function rate(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

export type DerivedRates = {
  deliveryRate: number | null; bounceRate: number | null; complaintRate: number | null;
  openRateEstimate: number | null; clickRate: number | null; humanClickRate: number | null; clickToOpenRate: number | null;
};

export function derivedRates(c: RollupCounts): DerivedRates {
  return {
    deliveryRate: rate(c.delivered, c.accepted),
    bounceRate: rate(c.bounced, c.accepted),
    complaintRate: rate(c.complained, c.delivered),
    openRateEstimate: rate(c.opensUnique, c.deliveredOpenTracked),
    clickRate: rate(c.clicksUnique, c.deliveredClickTracked),
    humanClickRate: rate(c.clicksHumanUnique, c.deliveredClickTracked),
    clickToOpenRate: c.deliveredOpenTracked > 0 ? rate(c.clicksUnique, c.opensUnique) : null,
  };
}

/** Open/click counts are N/A (not zero) when nothing in the scope was tracked. */
export function engagementOrNa(c: RollupCounts) {
  const clicks = c.deliveredClickTracked > 0 || c.clicksTotal > 0;
  const opens = c.deliveredOpenTracked > 0 || c.opensTotal > 0;
  return {
    opensTotal: opens ? c.opensTotal : null,
    opensUnique: opens ? c.opensUnique : null,
    clicksTotal: clicks ? c.clicksTotal : null,
    clicksUnique: clicks ? c.clicksUnique : null,
    clicksHumanUnique: clicks ? c.clicksHumanUnique : null,
    clicksAutomated: clicks ? c.clicksAutomated : null,
  };
}

export function attributionWindowDays(value: unknown): number {
  if (value === undefined || value === null || value === "") return ATTRIBUTION_MODEL.windowDays;
  const n = Number(value);
  if (!Number.isInteger(n) || n < ATTRIBUTION_MODEL.minWindowDays || n > ATTRIBUTION_MODEL.maxWindowDays) throw new RangeError("ATTRIBUTION_WINDOW_INVALID");
  return n;
}

export type ClickTouch = { id: string; occurredAt: Date; campaignId: string | null; runId: string | null; variantKey: string | null; linkKey: string | null; suspectedAutomated?: boolean };

/**
 * LAST_ELIGIBLE_COMMUNICATION_CLICK v1: the latest click that is (a) at or before the conversion, (b) no
 * more than windowDays before it, (c) from a campaign email, (d) not flagged automated. Ties: the larger id.
 */
export function lastEligibleClick(conversionAt: Date, clicks: ClickTouch[], windowDays: number = ATTRIBUTION_MODEL.windowDays): ClickTouch | null {
  const end = conversionAt.getTime();
  const start = end - windowDays * 86_400_000;
  let best: ClickTouch | null = null;
  for (const click of clicks) {
    const at = click.occurredAt.getTime();
    if (!click.campaignId || click.suspectedAutomated || at > end || at < start) continue;
    if (!best || at > best.occurredAt.getTime() || (at === best.occurredAt.getTime() && click.id > best.id)) best = click;
  }
  return best;
}

export type DatasetColumn = { key: string; label: string; kind: "text" | "count" | "rate" | "credits" | "money" | "datetime" };

/** CSV with every cell (headers too) through csv-safe's formula neutraliser. N/A cells are written as "N/A". */
export function datasetCsv(columns: DatasetColumn[], rows: Array<Record<string, unknown>>, notes: string[] = []): string {
  const lines = [columns.map((column) => csvQuotedCell(column.label)).join(",")];
  for (const row of rows) {
    lines.push(columns.map((column) => {
      const value = row[column.key];
      if (value === null || value === undefined) return csvQuotedCell(column.kind === "text" || column.kind === "datetime" ? "" : "N/A");
      if (value instanceof Date) return csvQuotedCell(value.toISOString());
      return csvQuotedCell(value);
    }).join(","));
  }
  for (const note of notes) lines.push(csvQuotedCell(`Note: ${note}`));
  return `${lines.join("\r\n")}\r\n`;
}
