import { randomUUID } from "crypto";
import type { Queryable } from "@/lib/db/query";
import {
  AB_ASSIGN_BATCH,
  FOLLOW_UP_MATERIALIZE_BATCH,
  abBucket,
  abWindow,
  addressHashForBucket,
  assignBucket,
  engagementEventsFor,
  hasRemainderPhase,
  type AbTestConfig,
  type ResendBasis,
  type VariantTally,
} from "@/lib/communication-campaigns/ab-test";
import { recordRunEvent, type VersionFacts } from "@/lib/server/communication-campaign-run-control";
import { attributedConversionsByVariantForRun } from "@/lib/server/comm-analytics-attribution";

// Communications P3 WP-3I (P3_PLAN §6.10; spec §14; P3-Q10, Q11, P3-12): the database half of A/B tests and
// resends, used by the WP-3F execution engine (communication-campaign-execution.ts) and the person-facing
// service (communication-campaign-ab.ts). It never imports communication-campaigns.ts (no import cycle).
//
//   assignVariantsBatch      after eligibility (WP-3D expansion is EXPANDED), each eligible READY row of an
//                            A/B test run gets its stable bucket; test-group rows get their variant, the
//                            rest are HELD for the remainder. Bounded batches under the run lock.
//   ensureRemainderRun       when an A/B test run completes with held rows: one DUE REMAINDER run (unique
//                            per test run), released at the end of the predeclared window, waiting for the
//                            winner (the author's pick, or the optional rule at window end).
//   materializeFollowUpBatch a started REMAINDER / RESEND run's recipient rows, in bounded batches, straight
//                            from its parent run (never a second audience expansion): the held rows with
//                            the winner (remainder), or the parent's delivered messages with no open/click
//                            from the whole family yet (resend). Eligibility (Do not Email, suppression) is
//                            re-checked by the send intent for every recipient at intent and again at claim.
//   budgetRootRunId / creditsUsedByRunFamily
//                            P3-12: the budget cap applies per run; follow-ups spend their original run's.
//   loadVariantTallies       per-variant counts of a test run within the window (results and the rule).
//
// Every statement names "tenantId" and runs in the caller's workspace transaction. Ids and counts only in
// logs and run history; never addresses.

const MAX_FAMILY_DEPTH = 5;

// ---------------------------------------------------------------------------------------------
// Budget family (P3-12)
// ---------------------------------------------------------------------------------------------
/** The run whose budget a run spends: itself, or (for REMAINDER / RESEND) its original run. */
export async function budgetRootRunId(tx: Queryable, tenantId: string, runId: string): Promise<string> {
  const row = (await tx.query<{ id: string }>(
    `with recursive up as (
       select id, "parentRunId", 0 as depth from "MarketingCampaignRun" where "tenantId" = $1 and id = $2
       union all
       select r.id, r."parentRunId", up.depth + 1 from "MarketingCampaignRun" r join up on r.id = up."parentRunId"
        where r."tenantId" = $1 and up.depth < $3)
     select id from up where "parentRunId" is null order by depth desc limit 1`, [tenantId, runId, MAX_FAMILY_DEPTH])).rows[0];
  return row?.id ?? runId;
}

/**
 * Credits held or spent by the messages of a run and every run below it (reserved + held + captured;
 * releases excluded), plus (review M-9) one credit per recipient of the family's frozen chunks that are
 * still SENDING (sized and committed, intent not yet linked): their credits are about to be reserved.
 * While such a chunk's intent has committed but the chunk is not linked yet both are counted: the
 * check errs on the safe side (a smaller next chunk), never past the cap.
 */
export async function creditsUsedByRunFamily(tx: Queryable, tenantId: string, rootRunId: string): Promise<number> {
  const row = (await tx.query<{ used: string | number | null; pending: string | number | null }>(
    `with recursive fam as (
       select id, 0 as depth from "MarketingCampaignRun" where "tenantId" = $1 and id = $2
       union all
       select r.id, fam.depth + 1 from "MarketingCampaignRun" r join fam on r."parentRunId" = fam.id
        where r."tenantId" = $1 and fam.depth < $3)
     select (select coalesce(sum(cr."requestedCredits" - cr."releasedCredits"), 0)
               from fam
               join "CommunicationOutbox" o on o."tenantId" = $1 and o."campaignRunId" = fam.id
               join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id) as used,
            (select coalesce(sum(c."recipientCount"), 0)
               from fam join "MarketingCampaignDispatchChunk" c on c."tenantId" = $1 and c."runId" = fam.id and c.status = 'SENDING') as pending`,
    [tenantId, rootRunId, MAX_FAMILY_DEPTH])).rows[0];
  return Number(row?.used ?? 0) + Number(row?.pending ?? 0);
}

/**
 * Review M-9: one transaction-scoped advisory lock per budget family (the root run), taken before the
 * family's budget is read and held until the caller commits the chunk it sized. Lock order: the run row
 * (FOR UPDATE, taken first by every caller), then this lock, then the WP-3K allowance / WP-I ledger locks.
 */
export async function lockRunBudgetFamily(tx: Queryable, tenantId: string, runId: string): Promise<string> {
  const root = await budgetRootRunId(tx, tenantId, runId);
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`campaign-budget-family:${tenantId}:${root}`]);
  return root;
}

/** What the run's budget family may still spend; null = the version has no budget cap. */
export async function runBudgetRemaining(tx: Queryable, tenantId: string, runId: string, budgetCredits: number | null): Promise<number | null> {
  if (budgetCredits === null) return null;
  const root = await budgetRootRunId(tx, tenantId, runId);
  return budgetCredits - (await creditsUsedByRunFamily(tx, tenantId, root));
}

// ---------------------------------------------------------------------------------------------
// Variant assignment (A/B test runs)
// ---------------------------------------------------------------------------------------------
export type AssignmentSummary = { assigned: Record<string, number>; holdout: number };

/**
 * Assigns up to `limit` eligible, still-unassigned READY rows of the run (the caller holds the run lock).
 * Test-group rows keep READY with their variant; holdout rows become HELD (eligible, never dispatched by
 * this run). Returns how many were assigned and whether any unassigned row is left.
 */
export async function assignVariantsBatch(tx: Queryable, run: { tenantId: string; id: string }, ab: AbTestConfig, variantKeys: readonly string[], limit = AB_ASSIGN_BATCH): Promise<{ done: boolean; assigned: number }> {
  const rows = (await tx.query<{ id: string; normalizedAddress: string }>(
    `select id, "normalizedAddress" from "MarketingCampaignRecipient"
      where "tenantId" = $1 and "runId" = $2 and status = 'READY' and eligibility = 'ELIGIBLE' and "variantKey" is null
      order by id limit $3 for update`, [run.tenantId, run.id, Math.max(1, Math.min(AB_ASSIGN_BATCH, limit))])).rows;
  if (!rows.length) return { done: true, assigned: 0 };
  const plan = rows.map(row => {
    const bucket = abBucket({ runId: run.id, addressHash: addressHashForBucket(row.normalizedAddress), seed: ab.seed });
    const assignment = assignBucket(bucket, { variantKeys, testPercent: ab.testPercent });
    return { id: row.id, bucket, variantKey: assignment.phase === "TEST" ? assignment.variantKey : null, status: assignment.phase === "TEST" ? "READY" : "HELD" };
  });
  await tx.query(
    `update "MarketingCampaignRecipient" r set bucket = x.bucket, "variantKey" = x.vk, status = x.status, "updatedAt" = now()
       from unnest($3::text[], $4::int[], $5::text[], $6::text[]) as x(id, bucket, vk, status)
      where r."tenantId" = $1 and r."runId" = $2 and r.id = x.id`,
    [run.tenantId, run.id, plan.map(p => p.id), plan.map(p => p.bucket), plan.map(p => p.variantKey), plan.map(p => p.status)]);
  return { done: rows.length < Math.max(1, Math.min(AB_ASSIGN_BATCH, limit)), assigned: rows.length };
}

/** Eligible rows per variant (any dispatch status) and the holdout, for the run history and results. */
export async function assignmentSummary(tx: Queryable, run: { tenantId: string; id: string }): Promise<AssignmentSummary> {
  const rows = (await tx.query<{ variantKey: string | null; status: string; n: number }>(
    `select "variantKey", status, count(*)::int as n from "MarketingCampaignRecipient"
      where "tenantId" = $1 and "runId" = $2 and ("variantKey" is not null or (status = 'HELD' and eligibility = 'ELIGIBLE'))
      group by "variantKey", status`, [run.tenantId, run.id])).rows;
  const assigned: Record<string, number> = {};
  let holdout = 0;
  for (const row of rows) {
    if (row.status === "HELD" && !row.variantKey) holdout += row.n;
    else if (row.variantKey) assigned[row.variantKey] = (assigned[row.variantKey] ?? 0) + row.n;
  }
  return { assigned, holdout };
}

/** The next variant (after `last`, in key order) that still has READY eligible rows; null = none. */
export async function nextVariantWithReadyRows(tx: Queryable, run: { tenantId: string; id: string }, keys: readonly string[], last: string | null | undefined): Promise<string | null> {
  const start = last ? keys.indexOf(last) + 1 : 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[(start + i) % keys.length];
    const found = await tx.query(
      `select 1 from "MarketingCampaignRecipient" where "tenantId" = $1 and "runId" = $2 and status = 'READY' and eligibility = 'ELIGIBLE' and "variantKey" = $3 limit 1`,
      [run.tenantId, run.id, key]);
    if (found.rowCount) return key;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The remainder run
// ---------------------------------------------------------------------------------------------
/** Created when an A/B test run with held rows completes (one per test run). Returns its id, or null. */
export async function ensureRemainderRun(tx: Queryable, run: { tenantId: string; id: string; campaignId: string; versionId: string; executionOwnerId: string | null }, facts: VersionFacts, now: Date): Promise<{ id: string; held: number; windowEndsAt: string } | null> {
  const ab = facts.abTest;
  if (!ab || !hasRemainderPhase(ab)) return null;
  const held = Number((await tx.query<{ n: number }>(
    `select count(*)::int as n from "MarketingCampaignRecipient" where "tenantId" = $1 and "runId" = $2 and status = 'HELD' and eligibility = 'ELIGIBLE'`,
    [run.tenantId, run.id])).rows[0].n);
  if (!held) return null;
  const window = abWindow({ testFinishedAt: now, windowHours: ab.windowHours, now });
  const id = randomUUID();
  const inserted = (await tx.query<{ id: string }>(
    `insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "parentRunId", "occurrenceKey", "idempotencyKey", "scheduledFor", status,
       "statusReason", "executionOwnerId", "releaseAt", reasons, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, 'REMAINDER', $5, $6, $6, $7, 'DUE', 'AWAITING_WINNER', $8, $9, $10::jsonb, now(), now())
     on conflict do nothing returning id`,
    [id, run.tenantId, run.campaignId, run.versionId, run.id, `remainder:${run.id}`, now.toISOString(), run.executionOwnerId, window.endsAt!.toISOString(),
      JSON.stringify({ ab: { metric: ab.metric, windowHours: ab.windowHours, winnerRule: ab.winnerRule, testPercent: ab.testPercent, windowStartsAt: now.toISOString(), windowEndsAt: window.endsAt!.toISOString() }, held, winner: null })])).rows[0];
  if (!inserted) return null;
  await recordRunEvent(tx, { tenantId: run.tenantId, campaignId: run.campaignId, runId: id, kind: "AWAITING_WINNER", toStatus: "DUE", reason: ab.winnerRule,
    details: { testRunId: run.id, held, windowEndsAt: window.endsAt!.toISOString(), metric: ab.metric } });
  return { id, held, windowEndsAt: window.endsAt!.toISOString() };
}

// ---------------------------------------------------------------------------------------------
// Follow-up recipient rows (REMAINDER, RESEND)
// ---------------------------------------------------------------------------------------------
export type FollowUpRun = {
  tenantId: string; id: string; campaignId: string; kind: "REMAINDER" | "RESEND"; parentRunId: string;
  cursor: Record<string, any> | null; reasons: Record<string, any> | null;
};

/**
 * The parent run's recipients a resend goes to: delivered in the parent (accepted, deliveryState DELIVERED),
 * never bounced or complained anywhere in the family, and no open/click event (per basis; suspected automated
 * opens count as opens: conservative) on any message of the family to the same address. Parameters: $1
 * tenant, $2 parent run, $4 family run ids, $5 engagement event types ($3 / $6 are the caller's).
 */
const RESEND_SOURCE_FROM = `from "MarketingCampaignRecipient" p
         join "CommunicationOutbox" o on o."tenantId" = p."tenantId" and o.id = p."outboxId"
        where p."tenantId" = $1 and p."runId" = $2 and p.status = 'QUEUED'
          and o."acceptedAt" is not null and o."deliveryState" = 'DELIVERED'
          and not exists (
            select 1 from "MarketingCampaignRecipient" f
              join "CommunicationOutbox" fo on fo."tenantId" = f."tenantId" and fo.id = f."outboxId"
             where f."tenantId" = $1 and f."runId" = any($4::text[]) and f.channel = p.channel and f."normalizedAddress" = p."normalizedAddress"
               and (fo."deliveryState" in ('BOUNCED', 'COMPLAINED')
                    or exists (select 1 from "CommunicationMessageEvent" e where e."tenantId" = f."tenantId" and e."outboxId" = f."outboxId"
                                and e.source = 'PROVIDER' and e."eventType" = any($5::text[]))))`;

/** The original run and its resends (the family whose engagement and timing a new resend looks at). */
export async function resendFamilyRunIds(tx: Queryable, tenantId: string, parentRunId: string): Promise<string[]> {
  return (await tx.query<{ id: string }>(
    `select id from "MarketingCampaignRun" where "tenantId" = $1 and (id = $2 or ("parentRunId" = $2 and kind = 'RESEND'))`, [tenantId, parentRunId])).rows.map(r => r.id);
}

/** How many recipients a resend of `parentRunId` would go to now (preview; the run re-reads at start). */
export async function countResendCandidates(tx: Queryable, tenantId: string, parentRunId: string, basis: ResendBasis): Promise<number> {
  const family = await resendFamilyRunIds(tx, tenantId, parentRunId);
  const row = (await tx.query<{ n: number }>(
    `select count(*)::int as n ${RESEND_SOURCE_FROM} and $3::text is null and $6::int > 0`,
    [tenantId, parentRunId, null, family, engagementEventsFor(basis), 1])).rows[0];
  return Number(row?.n ?? 0);
}

const INSERT_COLUMNS = `id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, metadata, "runId", channel, "normalizedAddress", eligibility, "recipientId", "stepOrder", "variantKey", bucket`;

/**
 * Writes the next bounded batch of a follow-up run's recipient rows (one per address; ON CONFLICT keeps the
 * first). The caller holds the run row lock. Returns the updated cursor; `done` once the source is read.
 */
export async function materializeFollowUpBatch(tx: Queryable, run: FollowUpRun, limit = FOLLOW_UP_MATERIALIZE_BATCH): Promise<{ done: boolean; inserted: number; cursor: Record<string, any> }> {
  const size = Math.max(1, Math.min(FOLLOW_UP_MATERIALIZE_BATCH, limit));
  const previous = run.cursor ?? {};
  const afterId: string | null = previous.afterId ?? null;
  let sourceIds: string[];
  let variantFor: (row: { variantKey: string | null }) => string | null;
  if (run.kind === "REMAINDER") {
    const winner = run.reasons?.winner?.variantKey as string | undefined;
    if (!winner) throw new Error("REMAINDER_WINNER_REQUIRED");
    sourceIds = (await tx.query<{ id: string }>(
      `select id from "MarketingCampaignRecipient"
        where "tenantId" = $1 and "runId" = $2 and status = 'HELD' and eligibility = 'ELIGIBLE' and ($3::text is null or id > $3)
        order by id limit $4`, [run.tenantId, run.parentRunId, afterId, size])).rows.map(r => r.id);
    variantFor = () => winner;
  } else {
    const basis = (run.reasons?.basis ?? "NOT_OPENED") as ResendBasis;
    const family = await resendFamilyRunIds(tx, run.tenantId, run.parentRunId);
    sourceIds = (await tx.query<{ id: string }>(
      `select p.id ${RESEND_SOURCE_FROM} and ($3::text is null or p.id > $3) order by p.id limit $6`,
      [run.tenantId, run.parentRunId, afterId, family, engagementEventsFor(basis), size])).rows.map(r => r.id);
    variantFor = row => row.variantKey ?? "A";
  }
  let inserted = 0;
  if (sourceIds.length) {
    const source = (await tx.query<{ id: string; variantKey: string | null }>(
      `select id, "variantKey" from "MarketingCampaignRecipient" where "tenantId" = $1 and "runId" = $2 and id = any($3::text[])`,
      [run.tenantId, run.parentRunId, sourceIds])).rows;
    const variants = new Map(source.map(row => [row.id, variantFor(row)]));
    inserted = (await tx.query(
      `insert into "MarketingCampaignRecipient" (${INSERT_COLUMNS})
       select gen_random_uuid()::text, p."tenantId", p."campaignId", p."entityType", p."entityId", p.recipient, 'READY', p.metadata, $3, p.channel,
              p."normalizedAddress", 'ELIGIBLE', p."recipientId", 1, x.vk, p.bucket
         from "MarketingCampaignRecipient" p join unnest($4::text[], $5::text[]) as x(id, vk) on x.id = p.id
        where p."tenantId" = $1 and p."runId" = $2
       on conflict ("runId", channel, "normalizedAddress") where "runId" is not null do nothing`,
      [run.tenantId, run.parentRunId, run.id, sourceIds, sourceIds.map(id => variants.get(id) ?? "A")])).rowCount ?? 0;
  }
  const done = sourceIds.length < size;
  const cursor = {
    ...previous,
    phase: done ? "EXPANDED" : "MATERIALIZING",
    afterId: sourceIds.at(-1) ?? afterId,
    chunks: Number(previous.chunks ?? 0) + 1,
    records: Number(previous.records ?? 0) + sourceIds.length,
    eligible: Number(previous.eligible ?? 0) + inserted,
    source: run.kind === "REMAINDER" ? "AB_HOLDOUT" : `RESEND_${run.reasons?.basis ?? "NOT_OPENED"}`,
  };
  return { done, inserted, cursor };
}

// ---------------------------------------------------------------------------------------------
// Results (A/B test runs)
// ---------------------------------------------------------------------------------------------
/**
 * Per-variant counts of a test run: assigned recipients, messages written (cancelled ones excluded),
 * delivered (DELIVERED, or COMPLAINED which follows a delivery), and unique opens / clicks (messages with
 * at least one provider OPEN / CLICK event at or before `until`). Conversions are WP-3L's (null here).
 */
export async function loadVariantTallies(tx: Queryable, tenantId: string, runId: string, keys: readonly string[], until: Date): Promise<VariantTally[]> {
  const assigned = (await tx.query<{ key: string; n: number }>(
    `select "variantKey" as key, count(*)::int as n from "MarketingCampaignRecipient"
      where "tenantId" = $1 and "runId" = $2 and "variantKey" is not null group by "variantKey"`, [tenantId, runId])).rows;
  const messages = (await tx.query<{ key: string; dispatched: number; delivered: number; opens: number; clicks: number }>(
    `select o."campaignVariantKey" as key,
            count(*)::int as dispatched,
            count(*) filter (where o."deliveryState" in ('DELIVERED', 'COMPLAINED'))::int as delivered,
            count(*) filter (where exists (select 1 from "CommunicationMessageEvent" e where e."tenantId" = o."tenantId" and e."outboxId" = o.id
                                             and e.source = 'PROVIDER' and e."eventType" = 'OPEN' and e."occurredAt" <= $3))::int as opens,
            count(*) filter (where exists (select 1 from "CommunicationMessageEvent" e where e."tenantId" = o."tenantId" and e."outboxId" = o.id
                                             and e.source = 'PROVIDER' and e."eventType" = 'CLICK' and e."occurredAt" <= $3))::int as clicks
       from "CommunicationOutbox" o
      where o."tenantId" = $1 and o."campaignRunId" = $2 and o.status <> 'CANCELLED'
      group by o."campaignVariantKey"`, [tenantId, runId, until.toISOString()])).rows;
  // WP-3L: distinct conversions attributed (last eligible click, 7 days; attributed, not caused) to this run's clicks, by variant.
  const conversions = await attributedConversionsByVariantForRun(tx, tenantId, runId, until);
  return keys.map(key => {
    const m = messages.find(row => row.key === key);
    return {
      key,
      assigned: assigned.find(row => row.key === key)?.n ?? 0,
      dispatched: m?.dispatched ?? 0,
      delivered: m?.delivered ?? 0,
      uniqueOpens: m?.opens ?? 0,
      uniqueClicks: m?.clicks ?? 0,
      conversions: conversions.get(key) ?? 0,
    };
  });
}
