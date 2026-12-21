import type { Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { CommGateError, evaluateCommunicationAction, loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { campaignRoleRightsFor } from "@/lib/communication-campaigns/state-machine";
import { analyticsFreshness } from "@/lib/server/comm-analytics-rollups";
import { attributedConversions, type AttributionRange, type AttributionRow } from "@/lib/server/comm-analytics-attribution";
import {
  ATTRIBUTION_MODEL, CAVEATS, COUNT_KEYS, METRIC_VERSION, addCounts, attributionWindowDays, derivedRates, emptyCounts, engagementOrNa,
  type DatasetColumn, type RollupCounts,
} from "@/lib/communication-analytics/metrics";

// Communications P3 WP-3L (P3_PLAN §6.12 surfaces; spec §16): the campaign analytics datasets, registered
// in one catalogue (key, label, columns, who may read, how it is computed). Read by
// GET /api/communications/analytics/[dataset] (JSON or CSV) and by the existing report export path
// (exports.ts inbuiltReportRows, keys starting "comm_campaign_").
//
// Who may read: a person in the workspace holding an email campaign right (Manage or Approve), with the
// workspace's email campaign feature key on and the MARKETING module enabled (the same rule as reading a
// campaign). The financial dataset additionally needs a Tenant Admin. Every query is tenant-scoped twice:
// the transaction carries the workspace (row security under ENFORCE_TENANT_RLS=true) and every statement
// has an explicit tenant predicate. Datasets are aggregates only: no recipient address, no raw event, no
// token value, no personalised URL ever leaves the server (link URLs are the catalogue's sanitized form).
//
// Scope split with P2 WP-M: workspace-level email reports (all mail, senders, domains) are WP-M's;
// these datasets are campaign analytics only (rows with a campaign).

export type AnalyticsUser = {
  id: string;
  tenantId?: string | null;
  roleId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: Array<{ permissions?: unknown }> | null;
};

export type AnalyticsErrorCode = "TENANT_CONTEXT_REQUIRED" | "INVALID_INPUT" | "FORBIDDEN" | "NOT_FOUND" | "MODULE_DISABLED";
const STATUS: Record<AnalyticsErrorCode, number> = { TENANT_CONTEXT_REQUIRED: 400, INVALID_INPUT: 400, FORBIDDEN: 403, NOT_FOUND: 404, MODULE_DISABLED: 403 };
export const ANALYTICS_ERROR_MESSAGES: Record<AnalyticsErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  INVALID_INPUT: "Check the report filters and try again.",
  FORBIDDEN: "You don't have access to this report.",
  NOT_FOUND: "That report doesn't exist.",
  MODULE_DISABLED: "Marketing isn't turned on for this workspace.",
};
export class AnalyticsError extends Error {
  readonly status: number;
  constructor(readonly code: AnalyticsErrorCode, readonly field?: string) {
    super(code);
    this.name = "AnalyticsError";
    this.status = STATUS[code];
  }
}

export type DatasetFilters = { from: string; to: string; campaignId: string | null; runId: string | null; windowDays: number };
export type DatasetResult = {
  key: DatasetKey;
  label: string;
  columns: DatasetColumn[];
  rows: Array<Record<string, unknown>>;
  meta: {
    timeZone: string;
    from: string;
    to: string;
    cohort: string;
    metricVersion: number;
    freshness: Awaited<ReturnType<typeof analyticsFreshness>> & { otherTimeZoneRows: boolean };
    caveats: string[];
    notApplicable: string;
    attribution?: { model: string; version: number; windowDays: number; label: string; description: string };
    denominators: Record<string, string>;
  };
};

const C = (key: string, label: string, kind: DatasetColumn["kind"]): DatasetColumn => ({ key, label, kind });
const DELIVERY_COLUMNS: DatasetColumn[] = [
  C("messages", "Emails written (dispatched)", "count"), C("accepted", "Accepted by the provider", "count"), C("delivered", "Delivered", "count"),
  C("pending", "Accepted, delivery pending", "count"), C("deliveryRate", "Delivery rate (delivered / accepted)", "rate"),
  C("bounced", "Bounced", "count"), C("bounceRate", "Bounce rate (bounced / accepted)", "rate"),
  C("complained", "Spam complaints", "count"), C("complaintRate", "Complaint rate (complaints / delivered)", "rate"),
  C("notSent", "Not sent (failed, suppressed, cancelled, expired)", "count"),
];
const ENGAGEMENT_COLUMNS: DatasetColumn[] = [
  C("opensUnique", "Opened (estimate)", "count"), C("openRateEstimate", "Open rate, estimate (opened / delivered with open tracking)", "rate"),
  C("clicksUnique", "Clicked", "count"), C("clickRate", "Click rate (clicked / delivered with click tracking)", "rate"),
  C("clicksHumanUnique", "Clicked, human-like", "count"), C("humanClickRate", "Human-like click rate", "rate"),
  C("clicksTotal", "Clicks, total", "count"), C("clicksAutomated", "Clicks flagged automated", "count"),
];
const ATTRIBUTION_LABEL = `(${ATTRIBUTION_MODEL.label.toLowerCase()})`;

export const DATASETS = {
  comm_campaign_summary: {
    label: "Email campaigns: summary",
    financial: false,
    columns: [C("campaignName", "Campaign", "text"), C("campaignId", "Campaign ID", "text"), ...DELIVERY_COLUMNS, ...ENGAGEMENT_COLUMNS,
      C("creditsCaptured", "Credits used", "credits"), C("attributedConversions", `Attributed conversions ${ATTRIBUTION_LABEL}`, "count")],
  },
  comm_campaign_runs: {
    label: "Email campaigns: runs",
    financial: false,
    columns: [C("campaignName", "Campaign", "text"), C("runId", "Run ID", "text"), C("runKind", "Run type", "text"), C("parentRunId", "Parent run (remainder / resend)", "text"),
      C("runStatus", "Run status", "text"), C("abStage", "A/B stage", "text"), C("winnerVariant", "Winner (remainder)", "text"), C("winnerMethod", "Winner chosen by", "text"),
      C("scheduledFor", "Scheduled for", "datetime"), C("startedAt", "Started", "datetime"), C("finishedAt", "Finished", "datetime"),
      C("eligible", "Eligible recipients", "count"), C("held", "Held back (A/B holdout)", "count"), C("dispatched", "Dispatched", "count"), ...DELIVERY_COLUMNS.filter((c) => c.key !== "messages"),
      ...ENGAGEMENT_COLUMNS, C("attributedConversions", `Attributed conversions ${ATTRIBUTION_LABEL}`, "count")],
  },
  comm_campaign_variants: {
    label: "Email campaigns: variants",
    financial: false,
    columns: [C("campaignName", "Campaign", "text"), C("runId", "Run ID", "text"), C("runKind", "Run type", "text"), C("comparison", "Comparison", "text"),
      C("variantKey", "Variant", "text"), C("assigned", "Assigned to the variant", "count"), ...DELIVERY_COLUMNS, ...ENGAGEMENT_COLUMNS,
      C("attributedConversions", `Attributed conversions ${ATTRIBUTION_LABEL}`, "count")],
  },
  comm_campaign_links: {
    label: "Email campaigns: links",
    financial: false,
    columns: [C("campaignName", "Campaign", "text"), C("versionNumber", "Version", "count"), C("variantKey", "Variant", "text"), C("linkKey", "Link", "text"),
      C("label", "Link text", "text"), C("url", "Address (query values removed)", "text"), C("clicksTotal", "Clicks, total", "count"),
      C("clicksUnique", "Emails with a click", "count"), C("clicksHumanUnique", "Emails with a human-like click", "count"), C("clicksAutomated", "Clicks flagged automated", "count"),
      C("attributedConversions", `Attributed conversions ${ATTRIBUTION_LABEL}`, "count")],
  },
  // CA-19 / RE-04 (21 Dec 2026): the KPI tiles (one row of totals; rates from the summed counts, never
  // averaged) and the trend chart (one row per send day).
  comm_campaign_overview: {
    label: "Email campaigns: overview",
    financial: false,
    columns: [...DELIVERY_COLUMNS, ...ENGAGEMENT_COLUMNS, C("creditsCaptured", "Credits used", "credits"), C("attributedConversions", `Attributed conversions ${ATTRIBUTION_LABEL}`, "count")],
  },
  comm_campaign_daily: {
    label: "Email campaigns: by day",
    financial: false,
    columns: [C("day", "Day sent", "text"), C("messages", "Emails written (dispatched)", "count"), C("delivered", "Delivered", "count"),
      C("opensUnique", "Opened (estimate)", "count"), C("openRateEstimate", "Open rate, estimate", "rate"), C("clicksUnique", "Clicked", "count"), C("clickRate", "Click rate", "rate"),
      C("bounced", "Bounced", "count")],
  },
  comm_campaign_financial: {
    label: "Email campaigns: credits and cost",
    financial: true,
    columns: [C("campaignName", "Campaign", "text"), C("runId", "Run ID", "text"), C("currency", "Currency", "text"),
      C("creditsReserved", "Credits reserved (open)", "credits"), C("creditsHeld", "Credits held (acceptance unknown)", "credits"),
      C("creditsCaptured", "Credits used", "credits"), C("creditsReleased", "Credits released", "credits"),
      C("amountCapturedMinor", "Cost of credits used, estimate (minor units)", "money")],
  },
  comm_campaign_attribution: {
    label: `Email campaigns: attributed conversions ${ATTRIBUTION_LABEL}`,
    financial: false,
    columns: [C("campaignName", "Campaign", "text"), C("runId", "Run ID", "text"), C("variantKey", "Variant", "text"), C("linkKey", "Link", "text"),
      C("conversions", `Attributed conversions ${ATTRIBUTION_LABEL}`, "count"), C("leadsConverted", "Leads converted", "count"),
      C("opportunitiesCreated", "Opportunities created", "count"), C("opportunitiesWon", "Opportunities won", "count"),
      C("attributedValue", `Won opportunity value ${ATTRIBUTION_LABEL}, workspace currency`, "money"), C("model", "Attribution model", "text")],
  },
} as const satisfies Record<string, { label: string; financial: boolean; columns: DatasetColumn[] }>;

export type DatasetKey = keyof typeof DATASETS;
export function isDatasetKey(value: unknown): value is DatasetKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DATASETS, value);
}

export function datasetCatalogue(user: AnalyticsUser) {
  return Object.entries(DATASETS)
    .filter(([, d]) => !d.financial || user.isTenantAdmin === true)
    .map(([key, d]) => ({ key, label: d.label, columns: d.columns }));
}

// ---------------------------------------------------------------------------------------------
// Filters and access
// ---------------------------------------------------------------------------------------------
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DAYS = 400;

function localToday(timeZone: string, now: Date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
function shiftDate(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function parseDatasetFilters(params: URLSearchParams | Record<string, unknown>, timeZone: string, now = new Date()): DatasetFilters {
  const get = (name: string) => {
    const value = params instanceof URLSearchParams ? params.get(name) : params[name];
    return value === undefined || value === null || value === "" ? null : String(value);
  };
  const to = get("to") ?? localToday(timeZone, now);
  const from = get("from") ?? shiftDate(to, -29);
  if (!DATE.test(from) || Number.isNaN(Date.parse(`${from}T00:00:00Z`))) throw new AnalyticsError("INVALID_INPUT", "from");
  if (!DATE.test(to) || Number.isNaN(Date.parse(`${to}T00:00:00Z`))) throw new AnalyticsError("INVALID_INPUT", "to");
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (span < 0) throw new AnalyticsError("INVALID_INPUT", "to");
  if (span > MAX_DAYS) throw new AnalyticsError("INVALID_INPUT", "from");
  const campaignId = get("campaignId");
  const runId = get("runId");
  if (campaignId !== null && !ID.test(campaignId)) throw new AnalyticsError("INVALID_INPUT", "campaignId");
  if (runId !== null && !ID.test(runId)) throw new AnalyticsError("INVALID_INPUT", "runId");
  let windowDays: number;
  try {
    windowDays = attributionWindowDays(get("windowDays"));
  } catch {
    throw new AnalyticsError("INVALID_INPUT", "windowDays");
  }
  return { from, to, campaignId, runId, windowDays };
}

async function assertAnalyticsAccess(tx: Queryable, user: AnalyticsUser, tenantId: string, financial: boolean, now: Date) {
  if (user.isPartner) throw new AnalyticsError("FORBIDDEN");
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  const actor = { kind: "USER" as const, isTenantAdmin: user.isTenantAdmin === true, isPartner: false, rights: campaignRoleRightsFor(user) };
  const manage = evaluateCommunicationAction("communication.campaign.manage", snapshot, actor, { now });
  const result = manage.allowed ? manage : evaluateCommunicationAction("communication.campaign.approve", snapshot, actor, { now });
  if (!result.allowed) throw new CommGateError(result.code);
  if (!(await isModuleEnabledForTenant(tenantId, "MARKETING", tx))) throw new AnalyticsError("MODULE_DISABLED");
  if (financial && user.isTenantAdmin !== true) throw new AnalyticsError("FORBIDDEN");
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------
type Range = AttributionRange & { timeZone: string; filters: DatasetFilters };

const SUM_COLUMNS = COUNT_KEYS.map((k) => `coalesce(sum(r."${k}"), 0)::float8 as "${k}"`).join(", ");

async function rollupGroups(tx: Queryable, range: Range, rowKind: "MESSAGE" | "LINK", groupBy: string[]): Promise<Array<Record<string, any>>> {
  const values: unknown[] = [range.tenantId, range.timeZone, METRIC_VERSION, rowKind, range.filters.from, range.filters.to];
  const clauses = [`r."tenantId" = $1`, `r."timeZone" = $2`, `r."metricVersion" = $3`, `r."rowKind" = $4`, `r."bucketDate" >= $5::date`, `r."bucketDate" <= $6::date`, `r."campaignId" is not null`];
  if (range.filters.campaignId) { values.push(range.filters.campaignId); clauses.push(`r."campaignId" = $${values.length}`); }
  if (range.filters.runId) { values.push(range.filters.runId); clauses.push(`r."runId" = $${values.length}`); }
  const groups = groupBy.map((g) => `r."${g}"`).join(", ");
  // No grouping: one row of totals (CA-19 overview).
  if (!groupBy.length) return (await tx.query(`select ${SUM_COLUMNS} from "CommunicationRollupDaily" r where ${clauses.join(" and ")}`, values)).rows;
  return (await tx.query(`select ${groups}, ${SUM_COLUMNS} from "CommunicationRollupDaily" r where ${clauses.join(" and ")} group by ${groups}`, values)).rows;
}

function countsOf(row: Record<string, unknown>): RollupCounts {
  return addCounts(emptyCounts(), row as Partial<Record<keyof RollupCounts, unknown>>);
}

function metricColumns(c: RollupCounts) {
  const rates = derivedRates(c);
  return {
    messages: c.messages, accepted: c.accepted, delivered: c.delivered, pending: c.pending, bounced: c.bounced, complained: c.complained,
    notSent: c.failed + c.suppressed + c.cancelled + c.expired,
    deliveryRate: rates.deliveryRate, bounceRate: rates.bounceRate, complaintRate: rates.complaintRate,
    ...engagementOrNa(c),
    openRateEstimate: rates.openRateEstimate, clickRate: rates.clickRate, humanClickRate: rates.humanClickRate,
    creditsCaptured: c.creditsCaptured,
  };
}

async function campaignNames(tx: Queryable, tenantId: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = (await tx.query<{ id: string; name: string }>(`select id, name from "MarketingCampaign" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, ids])).rows;
  return new Map(rows.map((row) => [row.id, row.name]));
}

type RunFacts = {
  id: string; kind: string; status: string; parentRunId: string | null; scheduledFor: Date | null; startedAt: Date | null; finishedAt: Date | null;
  counts: Record<string, unknown>; reasons: Record<string, unknown>; held: number; assigned: Record<string, number>; abStage: string | null;
};

/** Run facts for the run datasets: kind and parent (WP-3I), held A/B rows, recipients per variant, the latest A/B run-history stage. */
async function runFacts(tx: Queryable, tenantId: string, runIds: string[]): Promise<Map<string, RunFacts>> {
  if (!runIds.length) return new Map();
  const rows = (await tx.query<RunFacts>(
    `select r.id, r.kind, r.status, r."parentRunId", r."scheduledFor", r."startedAt", r."finishedAt", r.counts, r.reasons,
            (select count(*)::int from "MarketingCampaignRecipient" mr where mr."tenantId" = r."tenantId" and mr."runId" = r.id and mr.status = 'HELD') as held,
            coalesce((select jsonb_object_agg(x."variantKey", x.n) from (
               select mr."variantKey", count(*)::int as n from "MarketingCampaignRecipient" mr
                where mr."tenantId" = r."tenantId" and mr."runId" = r.id and mr."variantKey" is not null group by 1) x), '{}'::jsonb) as assigned,
            (select e.kind from "MarketingCampaignRunEvent" e where e."tenantId" = r."tenantId" and e."runId" = r.id
                and e.kind in ('VARIANTS_ASSIGNED', 'AWAITING_WINNER', 'WINNER_SELECTED', 'MATERIALIZED') order by e."createdAt" desc, e.id desc limit 1) as "abStage"
       from "MarketingCampaignRun" r where r."tenantId" = $1 and r.id = any($2::text[])`, [tenantId, runIds])).rows;
  return new Map(rows.map((row) => [row.id, row]));
}

function sumAttribution(rows: AttributionRow[], key: (row: AttributionRow) => string) {
  const out = new Map<string, number>();
  for (const row of rows) out.set(key(row), (out.get(key(row)) ?? 0) + row.conversions);
  return out;
}

async function buildRows(tx: Queryable, key: DatasetKey, range: Range): Promise<Array<Record<string, unknown>>> {
  const { tenantId } = range;
  if (key === "comm_campaign_summary") {
    const groups = await rollupGroups(tx, range, "MESSAGE", ["campaignId"]);
    const attribution = sumAttribution(await attributedConversions(tx, range), (row) => row.campaignId);
    const names = await campaignNames(tx, tenantId, groups.map((g) => g.campaignId));
    return groups.map((g) => ({ campaignName: names.get(g.campaignId) ?? null, campaignId: g.campaignId, ...metricColumns(countsOf(g)), attributedConversions: attribution.get(g.campaignId) ?? 0 }))
      .sort((a, b) => String(a.campaignName).localeCompare(String(b.campaignName)));
  }
  if (key === "comm_campaign_overview") {
    const [totals] = await rollupGroups(tx, range, "MESSAGE", []);
    const conversions = (await attributedConversions(tx, range)).reduce((sum, row) => sum + row.conversions, 0);
    return [{ ...metricColumns(countsOf(totals ?? {})), attributedConversions: conversions }];
  }
  if (key === "comm_campaign_daily") {
    const groups = await rollupGroups(tx, range, "MESSAGE", ["bucketDate"]);
    // node-postgres turns a `date` into a Date at LOCAL midnight; read the local parts (toISOString would shift it a day in IST).
    const dayOf = (value: unknown) => (value instanceof Date ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}` : String(value).slice(0, 10));
    return groups.map((g) => {
      const m = metricColumns(countsOf(g));
      return { day: dayOf(g.bucketDate), messages: m.messages, delivered: m.delivered, opensUnique: m.opensUnique, openRateEstimate: m.openRateEstimate, clicksUnique: m.clicksUnique, clickRate: m.clickRate, bounced: m.bounced };
    }).sort((a, b) => a.day.localeCompare(b.day));
  }
  if (key === "comm_campaign_runs") {
    const groups = await rollupGroups(tx, range, "MESSAGE", ["campaignId", "runId"]);
    const attribution = sumAttribution(await attributedConversions(tx, range), (row) => String(row.runId));
    const runIds = groups.map((g) => g.runId).filter(Boolean);
    const runs = await runFacts(tx, tenantId, runIds);
    const names = await campaignNames(tx, tenantId, groups.map((g) => g.campaignId));
    return groups.map((g) => {
      const run = runs.get(g.runId);
      const counts = countsOf(g);
      const eligible = Number(run?.counts?.eligible);
      const winner = run?.reasons?.winner && typeof run.reasons.winner === "object" ? run.reasons.winner as Record<string, unknown> : null;
      return {
        campaignName: names.get(g.campaignId) ?? null, runId: g.runId, runKind: run?.kind ?? null, parentRunId: run?.parentRunId ?? null, runStatus: run?.status ?? null,
        abStage: run?.abStage ?? null, winnerVariant: typeof winner?.variantKey === "string" ? winner.variantKey : null, winnerMethod: typeof winner?.method === "string" ? winner.method : null,
        scheduledFor: run?.scheduledFor ?? null, startedAt: run?.startedAt ?? null, finishedAt: run?.finishedAt ?? null,
        // Separate denominators (WP-3F/3I): eligible at expansion, held back by an A/B test, dispatched (written), accepted by the provider.
        eligible: Number.isFinite(eligible) ? eligible : null, held: run?.held ?? 0, dispatched: counts.messages,
        ...metricColumns(counts), attributedConversions: attribution.get(String(g.runId)) ?? 0,
      };
    }).sort((a, b) => String(b.scheduledFor ?? b.startedAt ?? "").localeCompare(String(a.scheduledFor ?? a.startedAt ?? "")));
  }
  if (key === "comm_campaign_variants") {
    // Per run: a test run's variants are comparable with each other; a REMAINDER sends the winner only and a
    // RESEND re-targets non-openers/non-clickers, so neither is a comparison (WP-3I: compare on the test run only).
    const groups = await rollupGroups(tx, range, "MESSAGE", ["campaignId", "runId", "variantKey"]);
    const attribution = sumAttribution(await attributedConversions(tx, range), (row) => `${row.runId}|${row.variantKey ?? "A"}`);
    const runs = await runFacts(tx, tenantId, [...new Set(groups.map((g) => g.runId).filter(Boolean))]);
    const variantsPerRun = new Map<string, number>();
    for (const g of groups) variantsPerRun.set(g.runId, (variantsPerRun.get(g.runId) ?? 0) + 1);
    const names = await campaignNames(tx, tenantId, groups.map((g) => g.campaignId));
    return groups.map((g) => {
      const run = runs.get(g.runId);
      const variantKey = g.variantKey ?? "A";
      const comparison = run?.kind === "REMAINDER" ? "Remainder (winner only): not a comparison"
        : run?.kind === "RESEND" ? "Resend: not a comparison"
        : (variantsPerRun.get(g.runId) ?? 0) > 1 ? "Test run: compare these variants" : "Single variant";
      return {
        campaignName: names.get(g.campaignId) ?? null, runId: g.runId, runKind: run?.kind ?? null, comparison, variantKey,
        assigned: run?.assigned?.[variantKey] ?? null, ...metricColumns(countsOf(g)), attributedConversions: attribution.get(`${g.runId}|${variantKey}`) ?? 0,
      };
    }).sort((a, b) => `${a.campaignName}|${a.runId}|${a.variantKey}`.localeCompare(`${b.campaignName}|${b.runId}|${b.variantKey}`));
  }
  if (key === "comm_campaign_links") {
    const groups = await rollupGroups(tx, range, "LINK", ["campaignId", "runId", "variantKey", "linkKey"]);
    const runIds = [...new Set(groups.map((g) => g.runId).filter(Boolean))];
    const runs = runIds.length ? (await tx.query<{ id: string; versionId: string; versionNumber: number }>(
      `select r.id, r."versionId", v."versionNumber" from "MarketingCampaignRun" r join "MarketingCampaignVersion" v on v."tenantId" = r."tenantId" and v.id = r."versionId"
        where r."tenantId" = $1 and r.id = any($2::text[])`, [tenantId, runIds])).rows : [];
    const versionOf = new Map(runs.map((run) => [run.id, run]));
    const merged = new Map<string, { campaignId: string; versionId: string | null; versionNumber: number | null; variantKey: string; linkKey: string; counts: RollupCounts }>();
    for (const g of groups) {
      const run = versionOf.get(g.runId);
      const id = `${g.campaignId}|${run?.versionId ?? ""}|${g.variantKey ?? "A"}|${g.linkKey}`;
      const entry = merged.get(id) ?? { campaignId: g.campaignId, versionId: run?.versionId ?? null, versionNumber: run?.versionNumber ?? null, variantKey: g.variantKey ?? "A", linkKey: g.linkKey, counts: emptyCounts() };
      addCounts(entry.counts, g);
      merged.set(id, entry);
    }
    const versionIds = [...new Set([...merged.values()].map((m) => m.versionId).filter(Boolean))] as string[];
    const catalogue = versionIds.length ? (await tx.query<{ scopeId: string; variantKey: string; linkKey: string; label: string; sanitizedUrl: string }>(
      `select "scopeId", "variantKey", "linkKey", label, "sanitizedUrl" from "CommunicationLinkCatalogue" where "tenantId" = $1 and "scopeKind" = 'CAMPAIGN_VARIANT' and "scopeId" = any($2::text[])`,
      [tenantId, versionIds])).rows : [];
    const cat = new Map(catalogue.map((row) => [`${row.scopeId}|${row.variantKey}|${row.linkKey}`, row]));
    const attributionRows = await attributedConversions(tx, range);
    const runVersion = new Map(runs.map((run) => [run.id, run.versionId]));
    const attribution = sumAttribution(attributionRows, (row) => `${row.campaignId}|${(row.runId && runVersion.get(row.runId)) ?? ""}|${row.variantKey ?? "A"}|${row.linkKey ?? ""}`);
    const names = await campaignNames(tx, tenantId, [...new Set([...merged.values()].map((m) => m.campaignId))]);
    return [...merged.entries()].map(([id, m]) => {
      const entry = cat.get(`${m.versionId}|${m.variantKey}|${m.linkKey}`);
      return {
        campaignName: names.get(m.campaignId) ?? null, versionNumber: m.versionNumber, variantKey: m.variantKey, linkKey: m.linkKey,
        label: entry?.label ?? null, url: entry?.sanitizedUrl ?? null,
        clicksTotal: m.counts.clicksTotal, clicksUnique: m.counts.clicksUnique, clicksHumanUnique: m.counts.clicksHumanUnique, clicksAutomated: m.counts.clicksAutomated,
        attributedConversions: attribution.get(id) ?? 0,
      };
    }).sort((a, b) => `${a.campaignName}|${a.versionNumber}|${a.variantKey}|${a.linkKey}`.localeCompare(`${b.campaignName}|${b.versionNumber}|${b.variantKey}|${b.linkKey}`, undefined, { numeric: true }));
  }
  if (key === "comm_campaign_financial") {
    // From the P2 credit ledger itself (reservations and their price version), not from rollups.
    const values: unknown[] = [tenantId, range.startsAt, range.endsAt];
    const clauses = [`d."tenantId" = $1`, `d."queuedAt" >= $2`, `d."queuedAt" < $3`, `d."campaignId" is not null`];
    if (range.filters.campaignId) { values.push(range.filters.campaignId); clauses.push(`d."campaignId" = $${values.length}`); }
    if (range.filters.runId) { values.push(range.filters.runId); clauses.push(`d."runId" = $${values.length}`); }
    // Amounts are computed per price version (sum of credits x that price), never rounded per message.
    const rows = (await tx.query<Record<string, any>>(
      `select x."campaignId", x."runId", x.currency,
              sum(x.reserved)::float8 as "creditsReserved", sum(x.held)::float8 as "creditsHeld",
              sum(x.captured)::float8 as "creditsCaptured", sum(x.released)::float8 as "creditsReleased",
              sum(round(x.captured::numeric * x."unitPriceMinor" / x."unitCredits"))::float8 as "amountCapturedMinor"
         from (
           select d."campaignId", d."runId", p.id as price, p.currency, p."unitPriceMinor", p."unitCredits",
                  coalesce(sum(r."requestedCredits") filter (where r.state = 'RESERVED'), 0) as reserved,
                  coalesce(sum(r."requestedCredits") filter (where r.state = 'HELD'), 0) as held,
                  coalesce(sum(r."capturedCredits"), 0) as captured,
                  coalesce(sum(r."releasedCredits"), 0) as released
             from "CommunicationMessageDimension" d
             join "CommunicationOutbox" o on o."tenantId" = d."tenantId" and o.id = d."messageId"
             join "CommunicationCreditReservation" r on r."tenantId" = o."tenantId" and r.id = o."creditReservationId"
             join "CommunicationPriceVersion" p on p.id = r."priceVersionId"
            where ${clauses.join(" and ")}
            group by 1, 2, 3, 4, 5, 6) x
        group by 1, 2, 3`, values)).rows;
    const names = await campaignNames(tx, tenantId, rows.map((row) => row.campaignId));
    return rows.map((row) => ({ campaignName: names.get(row.campaignId) ?? null, runId: row.runId, currency: row.currency, creditsReserved: row.creditsReserved, creditsHeld: row.creditsHeld, creditsCaptured: row.creditsCaptured, creditsReleased: row.creditsReleased, amountCapturedMinor: row.amountCapturedMinor }))
      .sort((a, b) => `${a.campaignName}|${a.runId}`.localeCompare(`${b.campaignName}|${b.runId}`));
  }
  // comm_campaign_attribution
  const rows = await attributedConversions(tx, range);
  const names = await campaignNames(tx, tenantId, [...new Set(rows.map((row) => row.campaignId))]);
  return rows.map((row) => ({ campaignName: names.get(row.campaignId) ?? null, ...row, model: `${ATTRIBUTION_MODEL.id} v${ATTRIBUTION_MODEL.version} (${range.filters.windowDays} days): ${ATTRIBUTION_MODEL.label}` }))
    .sort((a, b) => b.conversions - a.conversions);
}

/** One dataset, permission-checked and tenant-scoped. */
export async function getAnalyticsDataset(user: AnalyticsUser, key: string, params: URLSearchParams | Record<string, unknown>, now = new Date()): Promise<DatasetResult> {
  if (!user?.id || !user.tenantId) throw new AnalyticsError("TENANT_CONTEXT_REQUIRED");
  if (!isDatasetKey(key)) throw new AnalyticsError("NOT_FOUND");
  const tenantId = user.tenantId;
  const definition = DATASETS[key];
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async (tx) => {
    await assertAnalyticsAccess(tx, user, tenantId, definition.financial, now);
    const timeZone = await getTenantTimeZone(tenantId, tx);
    const filters = parseDatasetFilters(params, timeZone, now);
    const bounds = (await tx.query<{ startsAt: Date; endsAt: Date }>(
      `select ($1::date)::timestamp at time zone $3 as "startsAt", ($2::date + 1)::timestamp at time zone $3 as "endsAt"`, [filters.from, filters.to, timeZone])).rows[0];
    const range: Range = { tenantId, timeZone, filters, startsAt: new Date(bounds.startsAt).toISOString(), endsAt: new Date(bounds.endsAt).toISOString() };
    const rows = await buildRows(tx, key, range);
    const freshness = await analyticsFreshness(tx, tenantId);
    const otherZone = (await tx.query<{ n: number }>(
      `select count(*)::int as n from "CommunicationRollupDaily" where "tenantId" = $1 and "timeZone" <> $2 and "bucketDate" between $3::date and $4::date`,
      [tenantId, timeZone, filters.from, filters.to])).rows[0]?.n ?? 0;
    const caveats: string[] = [CAVEATS.cohort, CAVEATS.clicks, CAVEATS.opens, CAVEATS.attribution];
    if (definition.financial) caveats.push(CAVEATS.financial);
    if (otherZone > 0) caveats.push("Some days were counted in a previous time zone; a backfill recounts them in the current one.");
    return {
      key,
      label: definition.label,
      columns: [...definition.columns],
      rows,
      meta: {
        timeZone, from: filters.from, to: filters.to,
        cohort: "send time (each email counts on the day it was sent)",
        metricVersion: METRIC_VERSION,
        freshness: { ...freshness, otherTimeZoneRows: otherZone > 0 },
        caveats,
        notApplicable: "N/A (null) means the scope never measured that metric (for example no email in it had tracking), not zero.",
        attribution: { model: ATTRIBUTION_MODEL.id, version: ATTRIBUTION_MODEL.version, windowDays: filters.windowDays, label: ATTRIBUTION_MODEL.label, description: ATTRIBUTION_MODEL.description },
        denominators: {
          deliveryRate: "accepted", bounceRate: "accepted", complaintRate: "delivered",
          openRateEstimate: "delivered with open tracking", clickRate: "delivered with click tracking", humanClickRate: "delivered with click tracking",
          runs: "eligible, dispatched and accepted are separate counts, not a funnel",
        },
      },
    };
  });
}

/** For the report export path (exports.ts): rows keyed by column label. */
export async function analyticsDatasetExportRows(user: AnalyticsUser, key: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>[]> {
  const result = await getAnalyticsDataset(user, key, params);
  return result.rows.map((row) => Object.fromEntries(result.columns.map((column) => [column.label, row[column.key] ?? (column.kind === "text" || column.kind === "datetime" ? "" : "N/A")])));
}

export function isAnalyticsDatasetReportKey(reportKey: string) {
  return reportKey.startsWith("comm_campaign_") && isDatasetKey(reportKey);
}
