import { randomUUID } from "crypto";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { analyticsTenantScope, cohortHour, localDaysOverlappingHour } from "@/lib/server/comm-analytics-scope";
import { trackingMode, type TrackingMode } from "@/lib/server/comm-tracking-token";
import { AGGREGATE_RETENTION_DAYS, COUNT_KEYS, METRIC_VERSION, RAW_EVENT_RETENTION_DAYS, ROLLUP_FROZEN_AFTER_DAYS } from "@/lib/communication-analytics/metrics";

// Communications P3 WP-3L (P3_PLAN §6.12 layers; spec §16 "incremental and idempotent"): message
// dimension snapshots, cohort rollups, backfill, reconciliation and retention.
//
// Design (an engineering choice recorded in the WP-3L report, refining P3-E11):
// - A bucket is a COHORT: every message belongs to the UTC hour (hourly table) and the workspace-local
//   date (daily table) of its send time. Later deliveries, opens and clicks change their message's own
//   bucket, so unique counts add up across buckets and every rate divides one cohort by itself.
// - A bucket is always RECOMPUTED WHOLE from the sources (outbox state, credit reservation, dimension
//   snapshot, raw tracking events) inside one transaction holding an advisory lock on the bucket. A replay,
//   a duplicate mark or a second worker therefore cannot double count: recomputing is idempotent by
//   construction, and backfill and repair are the same code path.
// - Incremental: only DIRTY buckets are recomputed. The tracking endpoints mark their message's bucket in
//   the event's own transaction; this job marks the buckets of outbox rows changed since its cursor
//   (keyset on updatedAt, id, with a short overlap when caught up) and snapshots their dimensions.
// - Buckets older than ROLLUP_FROZEN_AFTER_DAYS are frozen (their raw events may be past the 90-day
//   retention): never recomputed, never "repaired" by reconciliation, and kept for 2 years.
// Cross-workspace discovery reads run on the app login (queryAsSystem; deliberate system paths); all
// per-workspace work runs in analyticsTenantScope (row security when ENFORCE_TENANT_RLS=true).

const OVERLAP_MS = 5 * 60_000;
const CURSOR_KEY = "rollup.outbox_cursor";
const LAST_RUN_KEY = "rollup.last_run";
const RECONCILE_KEY = "rollup.last_reconciliation";

export type RollupRunSummary = { scanned: number; snapshots: number; marked: number; recomputed: number; frozenSkipped: number; failed: number };

function frozenBefore(now: Date) {
  return new Date(now.getTime() - ROLLUP_FROZEN_AFTER_DAYS * 86_400_000);
}

async function readState(key: string): Promise<{ watermark: Date | null; exactAt: string | null; details: Record<string, unknown> } | null> {
  const row = (await queryAsSystem<{ watermark: Date | null; exactAt: string | null; details: Record<string, unknown> }>(`select watermark, watermark::text as "exactAt", details from "CommunicationAnalyticsState" where key = $1`, [key]))[0];
  return row ?? null;
}

async function writeState(key: string, watermark: Date | string | null, details: Record<string, unknown>) {
  await queryAsSystem(
    `insert into "CommunicationAnalyticsState" (key, watermark, details, "updatedAt") values ($1, $2, $3::jsonb, now())
     on conflict (key) do update set watermark = excluded.watermark, details = excluded.details, "updatedAt" = now()`,
    [key, watermark instanceof Date ? watermark.toISOString() : watermark, JSON.stringify(details)]);
}

// ---------------------------------------------------------------------------------------------
// Dimension snapshots
// ---------------------------------------------------------------------------------------------
/**
 * Writes the missing dimension snapshots for these messages (one workspace). Immutable once written: a
 * later owner or team change never moves a past count. Tracking flags: the message is MARKETING, its
 * campaign version (if any) has tracking on, its template has HTML and the CRM tracking switch was on
 * when the snapshot was taken (a recorded click or open marks it tracked whatever the switch says).
 */
export async function snapshotMessageDimensions(tx: Queryable, tenantId: string, messageIds: string[], mode: TrackingMode = trackingMode()): Promise<number> {
  if (!messageIds.length) return 0;
  const result = await tx.query(
    `insert into "CommunicationMessageDimension"
       ("tenantId", "messageId", "queuedAt", category, "entryPoint", "campaignId", "campaignVersionId", "runId", "runKind", "parentRunId", "variantKey",
        "templateId", "senderIdentityId", "sendingDomainId", "entityType", "entityId", "attributionLeadId", "ownerUserId", "teamId",
        "clickTracking", "openTracking", "metricVersion")
     select o."tenantId", o.id, o."createdAt", o.category, o."entryPoint", r."campaignId", r."versionId", r.id, r.kind, r."parentRunId",
            case when r.id is not null then coalesce(o."campaignVariantKey", 'A') end,
            o."templateId", o."senderIdentityId", o."sendingDomainId",
            case when o."entityType" in ('LEAD', 'OPPORTUNITY') then o."entityType" end,
            case when o."entityType" in ('LEAD', 'OPPORTUNITY') then o."entityId" end,
            case when o."entityType" = 'LEAD' then o."entityId" when o."entityType" = 'OPPORTUNITY' then opp."leadId" end,
            coalesce(l."ownerId", opp."ownerId"), u."teamId"::text,
            (o.category = 'MARKETING' and $3 <> 'off' and coalesce(v.content->>'trackingMode', 'ON') <> 'OFF' and coalesce(t."editorType", 'plain') <> 'plain')
              -- 22 Dec 2026: a non-campaign workspace email counts as click-tracked when its links were rewritten.
              or coalesce((o.payload->>'clickTracking')::boolean, false)
              or exists (select 1 from "CommunicationTrackingEvent" e where e."tenantId" = o."tenantId" and e."messageId" = o.id and e.kind = 'CLICK'),
            (o.category = 'MARKETING' and $3 = 'on' and coalesce(v.content->>'trackingMode', 'ON') <> 'OFF' and coalesce(t."editorType", 'plain') <> 'plain')
              -- 22 Dec 2026: a non-campaign workspace email counts as open-tracked when it carried the pixel (flag
              -- set at send), so its open rate isn't inflated by counting only the emails that were opened.
              or coalesce((o.payload->>'openTracking')::boolean, false)
              or exists (select 1 from "CommunicationTrackingEvent" e where e."tenantId" = o."tenantId" and e."messageId" = o.id and e.kind = 'OPEN'),
            $4
       from "CommunicationOutbox" o
       left join "MarketingCampaignRun" r on r."tenantId" = o."tenantId" and r.id = o."campaignRunId"
       left join "MarketingCampaignVersion" v on v."tenantId" = r."tenantId" and v.id = r."versionId"
       left join "CommunicationTemplate" t on t."tenantId" = o."tenantId" and t.id = o."templateId"
       left join "Lead" l on o."entityType" = 'LEAD' and l."tenantId" = o."tenantId" and l.id = o."entityId"
       left join "Opportunity" opp on o."entityType" = 'OPPORTUNITY' and opp."tenantId" = o."tenantId" and opp.id = o."entityId"
       left join "User" u on u.id = coalesce(l."ownerId", opp."ownerId")
      where o."tenantId" = $1 and o.id = any($2::text[]) and o.dispatcher = 'COMM_SERVICE' and o.channel = 'EMAIL'
     on conflict ("tenantId", "messageId") do nothing`,
    [tenantId, messageIds, mode, METRIC_VERSION]);
  return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Bucket computation (one SQL definition for recompute, reconciliation and the dataset freshness check)
// ---------------------------------------------------------------------------------------------
const DIMENSIONS = [`"campaignId"`, `"runId"`, `"variantKey"`, `"templateId"`, `"senderIdentityId"`, `"sendingDomainId"`, `category`, `"entryPoint"`];
const DIM_HASH = `encode(sha256(convert_to(concat_ws('|', ${DIMENSIONS.map((d) => `coalesce(m.${d}, '')`).join(", ")}), 'UTF8')), 'hex')`;
const LINK_HASH = `encode(sha256(convert_to(concat_ws('|', ${DIMENSIONS.map((d) => `coalesce(m.${d}, '')`).join(", ")}, ev."linkKey"), 'UTF8')), 'hex')`;

const MESSAGES_CTE = `
  m as (
    select d."messageId" as id, d."campaignId", d."runId", d."variantKey", d."templateId", d."senderIdentityId", d."sendingDomainId",
           d.category, d."entryPoint", d."clickTracking", d."openTracking",
           o.status, o."acceptedAt", o."deliveryState",
           r.state as "creditState", coalesce(r."requestedCredits", 0) as req, coalesce(r."capturedCredits", 0) as cap, coalesce(r."releasedCredits", 0) as rel
      from "CommunicationMessageDimension" d
      join "CommunicationOutbox" o on o."tenantId" = d."tenantId" and o.id = d."messageId"
      left join "CommunicationCreditReservation" r on r."tenantId" = o."tenantId" and r.id = o."creditReservationId"
     where d."tenantId" = $1 and d."queuedAt" >= $2 and d."queuedAt" < $3
  ),
  e as (
    select ev."messageId",
           count(*) filter (where ev.kind = 'OPEN') as opens,
           count(*) filter (where ev.kind = 'OPEN' and ev."suspectedAutomated") as opens_auto,
           count(*) filter (where ev.kind = 'CLICK') as clicks,
           count(*) filter (where ev.kind = 'CLICK' and not ev."suspectedAutomated") as clicks_human,
           count(*) filter (where ev.kind = 'CLICK' and ev."suspectedAutomated") as clicks_auto
      from "CommunicationTrackingEvent" ev join m on m.id = ev."messageId"
     where ev."tenantId" = $1
     group by ev."messageId"
  )`;

const DELIVERED = `(m."acceptedAt" is not null and m."deliveryState" in ('DELIVERED', 'COMPLAINED'))`;

/** SELECT of MESSAGE rows for one cohort range ($1 tenant, $2 from, $3 to). Columns: dims, hash, counts. */
export const MESSAGE_ROWS_SQL = `
  with ${MESSAGES_CTE}
  select 'MESSAGE'::text as "rowKind", ${DIM_HASH} as "dimensionHash", ${DIMENSIONS.map((d) => `m.${d}`).join(", ")}, null::text as "linkKey",
         count(*) as messages,
         count(*) filter (where m."acceptedAt" is not null) as accepted,
         count(*) filter (where ${DELIVERED}) as delivered,
         count(*) filter (where m."acceptedAt" is not null and coalesce(m."deliveryState", 'NONE') in ('NONE', 'DELAYED')) as pending,
         count(*) filter (where m."deliveryState" = 'BOUNCED') as bounced,
         count(*) filter (where m."deliveryState" = 'COMPLAINED') as complained,
         count(*) filter (where m."deliveryState" = 'REJECTED') as rejected,
         count(*) filter (where m.status = 'FAILED') as failed,
         count(*) filter (where m.status = 'SUPPRESSED') as suppressed,
         count(*) filter (where m.status = 'CANCELLED') as cancelled,
         count(*) filter (where m.status = 'EXPIRED') as expired,
         count(*) filter (where m.status = 'UNKNOWN_ACCEPTANCE') as "unknownAcceptance",
         count(*) filter (where m.status in ('QUEUED', 'SENDING')) as queued,
         count(*) filter (where ${DELIVERED} and m."clickTracking") as "deliveredClickTracked",
         count(*) filter (where ${DELIVERED} and m."openTracking") as "deliveredOpenTracked",
         coalesce(sum(e.opens), 0) as "opensTotal",
         count(*) filter (where coalesce(e.opens, 0) > 0) as "opensUnique",
         coalesce(sum(e.opens_auto), 0) as "opensAutomated",
         coalesce(sum(e.clicks), 0) as "clicksTotal",
         count(*) filter (where coalesce(e.clicks, 0) > 0) as "clicksUnique",
         coalesce(sum(e.clicks_human), 0) as "clicksHumanTotal",
         count(*) filter (where coalesce(e.clicks_human, 0) > 0) as "clicksHumanUnique",
         coalesce(sum(e.clicks_auto), 0) as "clicksAutomated",
         coalesce(sum(m.req) filter (where m."creditState" = 'RESERVED'), 0) as "creditsReserved",
         coalesce(sum(m.req) filter (where m."creditState" = 'HELD'), 0) as "creditsHeld",
         coalesce(sum(m.cap), 0) as "creditsCaptured",
         coalesce(sum(m.rel), 0) as "creditsReleased"
    from m left join e on e."messageId" = m.id
   group by ${DIMENSIONS.map((d) => `m.${d}`).join(", ")}`;

/** SELECT of LINK rows (click counts per link) for one cohort range. */
export const LINK_ROWS_SQL = `
  with ${MESSAGES_CTE}
  select 'LINK'::text as "rowKind", ${LINK_HASH} as "dimensionHash", ${DIMENSIONS.map((d) => `m.${d}`).join(", ")}, ev."linkKey",
         ${COUNT_KEYS.filter((k) => !k.startsWith("clicks")).map((k) => `0::bigint as "${k}"`).join(", ")},
         count(*) as "clicksTotal",
         count(distinct ev."messageId") as "clicksUnique",
         count(*) filter (where not ev."suspectedAutomated") as "clicksHumanTotal",
         count(distinct ev."messageId") filter (where not ev."suspectedAutomated") as "clicksHumanUnique",
         count(*) filter (where ev."suspectedAutomated") as "clicksAutomated"
    from "CommunicationTrackingEvent" ev join m on m.id = ev."messageId"
   where ev."tenantId" = $1 and ev.kind = 'CLICK'
   group by ${DIMENSIONS.map((d) => `m.${d}`).join(", ")}, ev."linkKey"`;

const ROLLUP_COLUMNS = [`"rowKind"`, `"dimensionHash"`, ...DIMENSIONS, `"linkKey"`, ...COUNT_KEYS.map((k) => `"${k}"`)];

export type BucketRow = Record<string, unknown> & { rowKind: string; dimensionHash: string };

/** The rows a bucket SHOULD have now (no write). */
export async function computeBucketRows(tx: Queryable, tenantId: string, from: Date, to: Date): Promise<BucketRow[]> {
  const params = [tenantId, from.toISOString(), to.toISOString()];
  const messages = (await tx.query<BucketRow>(MESSAGE_ROWS_SQL, params)).rows;
  const links = (await tx.query<BucketRow>(LINK_ROWS_SQL, params)).rows;
  return [...messages, ...links];
}

async function lockBucket(tx: Queryable, label: string) {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [label]);
}

type LocalDay = { day: string; start: Date; end: Date };

/** The [start, end) instants of these workspace-local dates, from PostgreSQL's own zone rules (DST days are 23 or 25 hours). */
async function localDayBounds(tx: Queryable, days: string[], timeZone: string): Promise<LocalDay[]> {
  if (!days.length) return [];
  return (await tx.query<LocalDay>(
    `select to_char(d, 'YYYY-MM-DD') as day, d::timestamp at time zone $2 as start, (d + 1)::timestamp at time zone $2 as "end"
       from unnest($1::date[]) as d order by d`,
    [days, timeZone])).rows.map((row) => ({ day: row.day, start: new Date(row.start), end: new Date(row.end) }));
}

/**
 * Recomputes these workspace-local days whole from the sources, in ascending order (one lock order for every
 * caller, so two recomputes sharing a day cannot deadlock). Runs inside the caller's workspace transaction.
 */
async function recomputeLocalDays(tx: Queryable, tenantId: string, timeZone: string, days: string[]): Promise<LocalDay[]> {
  const bounds = await localDayBounds(tx, [...new Set(days)].sort(), timeZone);
  for (const day of bounds) {
    await lockBucket(tx, `comm-rollup-day:${tenantId}:${timeZone}:${day.day}`);
    await tx.query(`delete from "CommunicationRollupDaily" where "tenantId" = $1 and "bucketDate" = $2::date and "timeZone" = $3 and "metricVersion" = $4`, [tenantId, day.day, timeZone, METRIC_VERSION]);
    for (const select of [MESSAGE_ROWS_SQL, LINK_ROWS_SQL]) {
      await tx.query(
        `insert into "CommunicationRollupDaily" ("tenantId", "bucketDate", "timeZone", "metricVersion", ${ROLLUP_COLUMNS.join(", ")}, "refreshedAt")
         select $1, $4::date, $5, ${METRIC_VERSION}, ${ROLLUP_COLUMNS.map((c) => `s.${c}`).join(", ")}, now() from (${select}) s`,
        [tenantId, day.start.toISOString(), day.end.toISOString(), day.day, timeZone]);
    }
  }
  return bounds;
}

/**
 * Recomputes one hourly bucket and EVERY workspace-local day it overlaps (final-gate R1: in Asia/Kolkata the
 * 18:00 UTC hour is 23:30–00:30 local and feeds two days); clears its dirty mark.
 */
export async function recomputeHour(tenantId: string, hourStart: Date, zone?: string): Promise<{ rows: number; days: string[] }> {
  const hour = cohortHour(hourStart);
  const next = new Date(hour.getTime() + 3_600_000);
  return analyticsTenantScope(tenantId, async (tx) => {
    // Read inside the workspace's transaction (row security applies to TenantConfig too).
    const timeZone = zone ?? await getTenantTimeZone(tenantId, tx);
    await lockBucket(tx, `comm-rollup-hour:${tenantId}:${hour.toISOString()}`);
    // Hold the dirty mark while computing: a click committing meanwhile re-marks after this commits.
    await tx.query(`select 1 from "CommunicationRollupDirty" where "tenantId" = $1 and "bucketStart" = $2 for update`, [tenantId, hour.toISOString()]);
    const params = [tenantId, hour.toISOString(), next.toISOString()];
    await tx.query(`delete from "CommunicationRollupHourly" where "tenantId" = $1 and "bucketStart" = $2 and "metricVersion" = $3`, [tenantId, hour.toISOString(), METRIC_VERSION]);
    let rows = 0;
    for (const select of [MESSAGE_ROWS_SQL, LINK_ROWS_SQL]) {
      const inserted = await tx.query(
        `insert into "CommunicationRollupHourly" ("tenantId", "bucketStart", "metricVersion", ${ROLLUP_COLUMNS.join(", ")}, "refreshedAt")
         select $1, $2::timestamptz, ${METRIC_VERSION}, ${ROLLUP_COLUMNS.map((c) => `s.${c}`).join(", ")}, now() from (${select}) s`,
        params);
      rows += inserted.rowCount ?? 0;
    }
    // Every local day the hour overlaps, each recomputed whole from the sources (half-hour, quarter-hour and DST zones).
    const days = (await recomputeLocalDays(tx, tenantId, timeZone, localDaysOverlappingHour(hour, timeZone))).map((day) => day.day);
    await tx.query(`delete from "CommunicationRollupDirty" where "tenantId" = $1 and "bucketStart" = $2`, [tenantId, hour.toISOString()]);
    return { rows, days };
  });
}

/** Recomputes one workspace-local day whole (reconciliation's daily repair). */
export async function recomputeLocalDay(tenantId: string, day: string, zone?: string): Promise<void> {
  await analyticsTenantScope(tenantId, async (tx) => {
    const timeZone = zone ?? await getTenantTimeZone(tenantId, tx);
    await recomputeLocalDays(tx, tenantId, timeZone, [day]);
  });
}

// ---------------------------------------------------------------------------------------------
// The incremental job
// ---------------------------------------------------------------------------------------------
/** Marks the buckets of outbox rows changed since the cursor and snapshots their dimensions. */
export async function markChangedMessages(options: { limit?: number; now?: Date } = {}): Promise<{ scanned: number; snapshots: number; marked: number }> {
  const limit = Math.min(10_000, Math.max(1, Math.floor(options.limit ?? 2000)));
  const now = options.now ?? new Date();
  const state = await readState(CURSOR_KEY);
  const cursorTs = state?.watermark ?? new Date(0);
  const cursorId = typeof state?.details?.id === "string" ? state.details.id : "";
  // Discovery across workspaces on the app login (the comm_updated index serves it).
  const changed = await queryAsSystem<{ tenantId: string; id: string; createdAt: Date; updatedAt: Date; exactAt: string }>(
    `select o."tenantId", o.id, o."createdAt", o."updatedAt", o."updatedAt"::text as "exactAt" from "CommunicationOutbox" o
      where o.dispatcher = 'COMM_SERVICE' and o.channel = 'EMAIL' and (o."updatedAt", o.id) > ($1::timestamptz, $2::text)
      order by o."updatedAt", o.id limit $3`,
    [state?.exactAt ?? cursorTs.toISOString(), cursorId, limit]);
  const frozen = frozenBefore(now);
  const byTenant = new Map<string, Array<{ id: string; createdAt: Date }>>();
  for (const row of changed) {
    const list = byTenant.get(row.tenantId) ?? [];
    list.push({ id: row.id, createdAt: new Date(row.createdAt) });
    byTenant.set(row.tenantId, list);
  }
  let snapshots = 0;
  let marked = 0;
  for (const [tenantId, rows] of byTenant) {
    await analyticsTenantScope(tenantId, async (tx) => {
      snapshots += await snapshotMessageDimensions(tx, tenantId, rows.map((row) => row.id));
      const hours = [...new Set(rows.filter((row) => row.createdAt >= frozen).map((row) => cohortHour(row.createdAt).toISOString()))];
      if (hours.length) {
        const result = await tx.query(
          `insert into "CommunicationRollupDirty" ("tenantId", "bucketStart", "markedAt") select $1, h::timestamptz, clock_timestamp() from unnest($2::text[]) h
           on conflict ("tenantId", "bucketStart") do update set "markedAt" = excluded."markedAt"`,
          [tenantId, hours]);
        marked += result.rowCount ?? 0;
      }
    });
  }
  if (changed.length === limit) {
    const last = changed[changed.length - 1];
    // As text: a Date drops the microseconds, and a batch of rows changed at one moment would come back for ever.
    await writeState(CURSOR_KEY, last.exactAt, { id: last.id });
  } else {
    // Caught up: keep a short overlap so a transaction that committed late (older updatedAt) is still seen.
    const latest = changed.length ? new Date(changed[changed.length - 1].updatedAt) : cursorTs;
    const overlap = new Date(Math.min(latest.getTime(), now.getTime() - OVERLAP_MS));
    await writeState(CURSOR_KEY, overlap > cursorTs ? overlap : cursorTs, { id: "" });
  }
  return { scanned: changed.length, snapshots, marked };
}

/** Recomputes dirty buckets, oldest mark first, within a time budget. Frozen marks are dropped. */
export async function processDirtyBuckets(options: { maxBuckets?: number; timeBudgetMs?: number; now?: Date; tenantId?: string } = {}): Promise<{ recomputed: number; frozenSkipped: number; failed: number }> {
  const maxBuckets = Math.min(5000, Math.max(1, Math.floor(options.maxBuckets ?? 500)));
  const deadline = Date.now() + Math.max(1000, options.timeBudgetMs ?? 25_000);
  const now = options.now ?? new Date();
  const frozen = frozenBefore(now);
  const dropped = await queryAsSystem<{ n: number }>(`with d as (delete from "CommunicationRollupDirty" where "bucketStart" < $1 returning 1) select count(*)::int as n from d`, [frozen.toISOString()]);
  const dirty = await queryAsSystem<{ tenantId: string; bucketStart: Date }>(
    `select "tenantId", "bucketStart" from "CommunicationRollupDirty" where ($2::text is null or "tenantId" = $2) order by "markedAt", "tenantId", "bucketStart" limit $1`,
    [maxBuckets, options.tenantId ?? null]);
  let recomputed = 0;
  let failed = 0;
  for (const bucket of dirty) {
    if (Date.now() > deadline) break;
    try {
      await recomputeHour(bucket.tenantId, new Date(bucket.bucketStart));
      recomputed += 1;
    } catch (error) {
      failed += 1;
      logEvent("error", "comm_analytics.recompute_failed", { errorClass: error instanceof Error ? error.name : typeof error });
    }
  }
  return { recomputed, frozenSkipped: dropped[0]?.n ?? 0, failed };
}

/** Job entry: mark changed messages, recompute dirty buckets, record the run. */
export async function processCommunicationAnalytics(options: { limit?: number; maxBuckets?: number; timeBudgetMs?: number; now?: Date } = {}): Promise<RollupRunSummary> {
  const mark = await markChangedMessages({ limit: options.limit, now: options.now });
  const work = await processDirtyBuckets({ maxBuckets: options.maxBuckets, timeBudgetMs: options.timeBudgetMs, now: options.now });
  const summary: RollupRunSummary = { ...mark, ...work };
  await writeState(LAST_RUN_KEY, options.now ?? new Date(), summary);
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Backfill
// ---------------------------------------------------------------------------------------------
/**
 * Backfill one workspace (or every workspace) for a send-time range: snapshot missing dimensions, mark
 * every non-frozen hour that has messages, then recompute them. Safe to repeat.
 */
export async function backfillCommunicationRollups(input: { from: Date; to: Date; tenantId?: string; now?: Date; maxBuckets?: number; timeBudgetMs?: number }): Promise<{ tenants: number; snapshots: number; marked: number; recomputed: number; failed: number }> {
  const now = input.now ?? new Date();
  if (!(input.from < input.to)) throw new RangeError("BACKFILL_RANGE_INVALID");
  const from = new Date(Math.max(input.from.getTime(), frozenBefore(now).getTime()));
  const tenants = await queryAsSystem<{ tenantId: string }>(
    `select distinct "tenantId" from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and channel = 'EMAIL' and "createdAt" >= $1 and "createdAt" < $2 and ($3::text is null or "tenantId" = $3)`,
    [from.toISOString(), input.to.toISOString(), input.tenantId ?? null]);
  let snapshots = 0;
  let marked = 0;
  for (const { tenantId } of tenants) {
    await analyticsTenantScope(tenantId, async (tx) => {
      const ids = (await tx.query<{ id: string }>(
        `select o.id from "CommunicationOutbox" o where o."tenantId" = $1 and o.dispatcher = 'COMM_SERVICE' and o.channel = 'EMAIL' and o."createdAt" >= $2 and o."createdAt" < $3
           and not exists (select 1 from "CommunicationMessageDimension" d where d."tenantId" = o."tenantId" and d."messageId" = o.id)`,
        [tenantId, from.toISOString(), input.to.toISOString()])).rows.map((row) => row.id);
      for (let i = 0; i < ids.length; i += 1000) snapshots += await snapshotMessageDimensions(tx, tenantId, ids.slice(i, i + 1000));
      const result = await tx.query(
        `insert into "CommunicationRollupDirty" ("tenantId", "bucketStart", "markedAt")
         select $1, h.hour, clock_timestamp() from (
           select distinct date_trunc('hour', d."queuedAt" at time zone 'UTC') at time zone 'UTC' as hour
             from "CommunicationMessageDimension" d where d."tenantId" = $1 and d."queuedAt" >= $2 and d."queuedAt" < $3) h
         on conflict ("tenantId", "bucketStart") do update set "markedAt" = excluded."markedAt"`,
        [tenantId, from.toISOString(), input.to.toISOString()]);
      marked += result.rowCount ?? 0;
    });
  }
  let recomputed = 0;
  let failed = 0;
  for (const { tenantId } of tenants) {
    const work = await processDirtyBuckets({ tenantId, now, maxBuckets: input.maxBuckets ?? 5000, timeBudgetMs: input.timeBudgetMs ?? 600_000 });
    recomputed += work.recomputed;
    failed += work.failed;
  }
  return { tenants: tenants.length, snapshots, marked, recomputed, failed };
}

// ---------------------------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------------------------
export type ReconciliationSummary = { runId: string; buckets: number; days: number; mismatches: number; repaired: number; failed: number };

function rowKey(row: BucketRow) {
  return `${row.rowKind}|${row.dimensionHash}`;
}

/** Compares stored hourly rows with a fresh computation; pure. Returns metric-level mismatches. */
export function diffBucketRows(stored: BucketRow[], fresh: BucketRow[]): Array<{ rowKind: string; dimensionHash: string; metric: string; expected: number; actual: number }> {
  const out: Array<{ rowKind: string; dimensionHash: string; metric: string; expected: number; actual: number }> = [];
  const storedBy = new Map(stored.map((row) => [rowKey(row), row]));
  const freshBy = new Map(fresh.map((row) => [rowKey(row), row]));
  for (const key of new Set([...storedBy.keys(), ...freshBy.keys()])) {
    const s = storedBy.get(key);
    const f = freshBy.get(key);
    const [rowKind, dimensionHash] = key.split("|");
    for (const metric of COUNT_KEYS) {
      const expected = Number(f?.[metric] ?? 0);
      const actual = Number(s?.[metric] ?? 0);
      if (expected !== actual) out.push({ rowKind, dimensionHash, metric, expected, actual });
    }
  }
  return out;
}

/**
 * Nightly: for every non-frozen hour of the last `days` days that has messages or stored rows, recompute
 * the expected rows from the sources and compare with what is stored; then the same for every
 * workspace-local day those hours overlap (final-gate R1). Mismatches are recorded and the bucket is
 * recomputed (repaired). Never touches frozen buckets.
 */
export async function reconcileCommunicationRollups(options: { days?: number; tenantId?: string; now?: Date; repair?: boolean } = {}): Promise<ReconciliationSummary> {
  const now = options.now ?? new Date();
  const days = Math.min(ROLLUP_FROZEN_AFTER_DAYS, Math.max(1, Math.floor(options.days ?? 3)));
  const since = new Date(Math.max(now.getTime() - days * 86_400_000, frozenBefore(now).getTime()));
  const runId = `rr_${randomUUID().replace(/-/g, "")}`;
  const buckets = await queryAsSystem<{ tenantId: string; bucketStart: Date }>(
    `select "tenantId", date_trunc('hour', "queuedAt" at time zone 'UTC') at time zone 'UTC' as "bucketStart" from "CommunicationMessageDimension"
      where "queuedAt" >= $1 and ($2::text is null or "tenantId" = $2)
     union
     select "tenantId", "bucketStart" from "CommunicationRollupHourly" where "bucketStart" >= $1 and ($2::text is null or "tenantId" = $2)
     order by 1, 2`,
    [since.toISOString(), options.tenantId ?? null]);
  let mismatches = 0;
  let repaired = 0;
  let failed = 0;
  for (const bucket of buckets) {
    const hour = new Date(bucket.bucketStart);
    try {
      const diffs = await analyticsTenantScope(bucket.tenantId, async (tx) => {
        const stored = (await tx.query<BucketRow>(
          `select ${ROLLUP_COLUMNS.join(", ")} from "CommunicationRollupHourly" where "tenantId" = $1 and "bucketStart" = $2 and "metricVersion" = $3`,
          [bucket.tenantId, hour.toISOString(), METRIC_VERSION])).rows;
        const fresh = await computeBucketRows(tx, bucket.tenantId, hour, new Date(hour.getTime() + 3_600_000));
        const found = diffBucketRows(stored, fresh);
        for (const diff of found) {
          await tx.query(
            `insert into "CommunicationRollupReconciliation" (id, "tenantId", "reconciliationRunId", "bucketStart", "rowKind", "dimensionHash", metric, expected, actual, repaired)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [`rm_${randomUUID().replace(/-/g, "")}`, bucket.tenantId, runId, hour.toISOString(), diff.rowKind, diff.dimensionHash, diff.metric, diff.expected, diff.actual, options.repair !== false]);
        }
        return found;
      });
      if (diffs.length) {
        mismatches += diffs.length;
        if (options.repair !== false) {
          await recomputeHour(bucket.tenantId, hour);
          repaired += 1;
        }
        logEvent("warn", "comm_analytics.rollup_mismatch", { metrics: diffs.length });
      }
    } catch (error) {
      failed += 1;
      logEvent("error", "comm_analytics.reconcile_failed", { errorClass: error instanceof Error ? error.name : typeof error });
    }
  }
  // Daily rows (final-gate R1): every workspace-local day the checked hours overlap, plus the stored days
  // in the window, is compared with a fresh computation of the whole day. A day whose start is frozen is
  // left alone, like a frozen hour. Mismatches are recorded with "daily." in front of the metric and the
  // day's local start as bucketStart.
  const frozen = frozenBefore(now);
  const hoursByTenant = new Map<string, Date[]>();
  for (const bucket of buckets) {
    const list = hoursByTenant.get(bucket.tenantId) ?? [];
    list.push(new Date(bucket.bucketStart));
    hoursByTenant.set(bucket.tenantId, list);
  }
  const storedDays = await queryAsSystem<{ tenantId: string }>(
    `select distinct "tenantId" from "CommunicationRollupDaily" where "bucketDate" >= ($1::timestamptz)::date - 1 and ($2::text is null or "tenantId" = $2)`,
    [since.toISOString(), options.tenantId ?? null]);
  for (const { tenantId } of storedDays) if (!hoursByTenant.has(tenantId)) hoursByTenant.set(tenantId, []);
  let checkedDays = 0;
  for (const [tenantId, hours] of [...hoursByTenant.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    try {
      const timeZone = await analyticsTenantScope(tenantId, (tx) => getTenantTimeZone(tenantId, tx));
      const wanted = new Set(hours.flatMap((hour) => localDaysOverlappingHour(hour, timeZone)));
      const stored = await analyticsTenantScope(tenantId, async (tx) => (await tx.query<{ day: string }>(
        `select distinct to_char("bucketDate", 'YYYY-MM-DD') as day from "CommunicationRollupDaily"
          where "tenantId" = $1 and "timeZone" = $2 and "metricVersion" = $3 and "bucketDate" >= ($4::timestamptz at time zone $2)::date`,
        [tenantId, timeZone, METRIC_VERSION, since.toISOString()])).rows);
      for (const row of stored) wanted.add(row.day);
      for (const day of [...wanted].sort()) {
        try {
          const found = await analyticsTenantScope(tenantId, async (tx) => {
            const [bounds] = await localDayBounds(tx, [day], timeZone);
            if (bounds.start < frozen) return null;
            const storedRows = (await tx.query<BucketRow>(
              `select ${ROLLUP_COLUMNS.join(", ")} from "CommunicationRollupDaily" where "tenantId" = $1 and "bucketDate" = $2::date and "timeZone" = $3 and "metricVersion" = $4`,
              [tenantId, day, timeZone, METRIC_VERSION])).rows;
            const fresh = await computeBucketRows(tx, tenantId, bounds.start, bounds.end);
            const diffs = diffBucketRows(storedRows, fresh);
            for (const diff of diffs) {
              await tx.query(
                `insert into "CommunicationRollupReconciliation" (id, "tenantId", "reconciliationRunId", "bucketStart", "rowKind", "dimensionHash", metric, expected, actual, repaired)
                 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [`rm_${randomUUID().replace(/-/g, "")}`, tenantId, runId, bounds.start.toISOString(), diff.rowKind, diff.dimensionHash, `daily.${diff.metric}`, diff.expected, diff.actual, options.repair !== false]);
            }
            return diffs;
          });
          if (found === null) continue;
          checkedDays += 1;
          if (found.length) {
            mismatches += found.length;
            if (options.repair !== false) {
              await recomputeLocalDay(tenantId, day, timeZone);
              repaired += 1;
            }
            logEvent("warn", "comm_analytics.rollup_mismatch", { metrics: found.length, kind: "daily" });
          }
        } catch (error) {
          failed += 1;
          logEvent("error", "comm_analytics.reconcile_failed", { errorClass: error instanceof Error ? error.name : typeof error, kind: "daily" });
        }
      }
    } catch (error) {
      failed += 1;
      logEvent("error", "comm_analytics.reconcile_failed", { errorClass: error instanceof Error ? error.name : typeof error, kind: "daily" });
    }
  }
  const summary = { runId, buckets: buckets.length, days: checkedDays, mismatches, repaired, failed };
  await writeState(RECONCILE_KEY, now, summary);
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Retention: raw tracking events 90 days; aggregates, snapshots and click touches 2 years.
// ---------------------------------------------------------------------------------------------
export async function processCommunicationAnalyticsRetention(options: { batchSize?: number; maxBatches?: number; now?: Date } = {}) {
  const batchSize = Math.min(10_000, Math.max(1, Math.floor(options.batchSize ?? 2000)));
  const maxBatches = Math.min(100, Math.max(1, Math.floor(options.maxBatches ?? 10)));
  const now = options.now ?? new Date();
  const rawCutoff = new Date(now.getTime() - RAW_EVENT_RETENTION_DAYS * 86_400_000).toISOString();
  const aggCutoff = new Date(now.getTime() - AGGREGATE_RETENTION_DAYS * 86_400_000).toISOString();
  // Cross-tenant maintenance on the app login (deliberate system path, like the WP-L history retention).
  const batches: Array<[string, string, string]> = [
    ["trackingEvents", `delete from "CommunicationTrackingEvent" where id in (select id from "CommunicationTrackingEvent" where "createdAt" < $1 order by "createdAt" limit $2)`, rawCutoff],
    ["hourly", `delete from "CommunicationRollupHourly" where ctid in (select ctid from "CommunicationRollupHourly" where "bucketStart" < $1 limit $2)`, aggCutoff],
    ["daily", `delete from "CommunicationRollupDaily" where ctid in (select ctid from "CommunicationRollupDaily" where "bucketDate" < ($1::timestamptz)::date limit $2)`, aggCutoff],
    ["dimensions", `delete from "CommunicationMessageDimension" where ("tenantId", "messageId") in (select "tenantId", "messageId" from "CommunicationMessageDimension" where "queuedAt" < $1 limit $2)`, aggCutoff],
    ["reconciliation", `delete from "CommunicationRollupReconciliation" where id in (select id from "CommunicationRollupReconciliation" where "createdAt" < $1 limit $2)`, aggCutoff],
    ["clickTouches", `delete from "MarketingAttributionTouch" where id in (select id from "MarketingAttributionTouch" where channel = 'COMMUNICATION_CLICK' and "trackingEventId" is not null and "occurredAt" < $1 limit $2)`, aggCutoff],
  ];
  const deleted: Record<string, number> = {};
  for (const [name, sql, cutoff] of batches) {
    deleted[name] = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      const rows = await queryAsSystem<{ n: number }>(`with x as (${sql} returning 1) select count(*)::int as n from x`, [cutoff, batchSize]);
      const n = rows[0]?.n ?? 0;
      deleted[name] += n;
      if (n < batchSize) break;
    }
  }
  return deleted;
}

/** Freshness facts for one workspace (datasets show them). */
export async function analyticsFreshness(tx: Queryable, tenantId: string) {
  const row = (await tx.query<{ refreshedAt: Date | null; pending: number; oldestPending: Date | null }>(
    `select (select max("refreshedAt") from "CommunicationRollupDaily" where "tenantId" = $1) as "refreshedAt",
            (select count(*)::int from "CommunicationRollupDirty" where "tenantId" = $1) as pending,
            (select min("markedAt") from "CommunicationRollupDirty" where "tenantId" = $1) as "oldestPending"`,
    [tenantId])).rows[0];
  return {
    refreshedAt: row?.refreshedAt ? new Date(row.refreshedAt).toISOString() : null,
    pendingBuckets: row?.pending ?? 0,
    oldestPendingSince: row?.oldestPending ? new Date(row.oldestPending).toISOString() : null,
    rawEventRetentionDays: RAW_EVENT_RETENTION_DAYS,
    aggregateRetentionDays: AGGREGATE_RETENTION_DAYS,
    frozenAfterDays: ROLLUP_FROZEN_AFTER_DAYS,
  };
}
