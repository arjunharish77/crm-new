import { commTablesReadable } from "@/lib/server/comm-readable";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { DEFAULT_SERVER_TIME_ZONE, zonedWallClockParts } from "@/lib/server/date-format";
import { redactForLog } from "@/lib/log-redaction";
import { expirableCredits } from "@/lib/communication-credits/rules";
import { bucketFromRow, insertEntry, lockCreditLedger } from "@/lib/server/comm-credits";

// Communications P2 WP-I: the daily credit reconciliation (spec §15 "reconcile usage/ledger/provider
// acceptance daily ... immutable adjustment entries for corrections, don't rewrite history").
// Registered as `communications.reconcileCredits` (job-registry.ts, scripts/worker.ts): it ticks
// hourly and does the work once per platform day (Asia/Kolkata), recorded in
// "CommunicationCreditReconciliationRun" (unique per day), so a restart or a missed tick neither
// skips nor repeats a day. It never edits the ledger to "fix" anything: it
//   1. journals EXPIRE entries for unused credits in prepaid grants past their expiry (bookkeeping;
//      reserves already ignore expired grants on read);
//   2. flags mismatches in "CommunicationCreditMismatch" for a person to resolve with an adjustment:
//      bucket running totals vs the journal, reservation totals vs allocations vs the journal,
//      captures vs accepted attempts (comm.attempt / attempt_result, scope TENANT, outboxId =
//      intentRef; a capture backed by a matched provider event or a manual "treat as sent" decision
//      instead, WP-3P F3, is not a mismatch), stale reservations and aged holds;
//   3. refreshes the metered platform mail rollup ("CommunicationPlatformUsageDaily", never billed).
// Cross-workspace by nature: it runs on the owner pool, one short transaction per step, with the
// workspace's ledger lock for every journal write.

const STALE_AFTER_SECONDS = 24 * 3600;
const MATCH_AFTER_SECONDS = 3600; // give the send path time to report an outcome before flagging it
export type ReconcileTiming = { staleAfterSeconds?: number; matchAfterSeconds?: number };
const MAX_MISMATCHES_PER_RUN = 5000;

type MismatchKind = "BUCKET_TOTAL_MISMATCH" | "RESERVATION_TOTAL_MISMATCH" | "CAPTURE_WITHOUT_ACCEPTANCE" | "ACCEPTED_WITHOUT_CAPTURE" | "RELEASED_BUT_ACCEPTED" | "STALE_RESERVATION" | "AGED_HOLD";

async function ownerTransaction<T>(work: (client: PoolClient) => Promise<T>, tenantId = ""): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)", [tenantId]);
      const result = await work(client);
      assertCommitted(await client.query("commit"));
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

export function platformDay(now: Date) {
  const { year, month, day } = zonedWallClockParts(now, DEFAULT_SERVER_TIME_ZONE);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Step 1: EXPIRE entries for unused credits in expired prepaid grants. Returns the number of grants expired. */
export async function expirePrepaidCredits(now: Date = new Date(), limit = 500) {
  const due = (await getPool().query<{ tenantId: string; id: string }>(
    `select "tenantId", id from "CommunicationCreditBucket"
      where kind = 'PREPAID' and "expiresAt" <= $1 and "grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits" > 0
      order by "expiresAt" limit $2`, [now, limit])).rows;
  let expired = 0;
  for (const { tenantId, id } of due) {
    expired += await ownerTransaction(async tx => {
      await lockCreditLedger(tx, tenantId);
      const row = (await tx.query(`select id, kind, "periodKey", "validFrom", "expiresAt", "createdAt", "grantedCredits", "reservedCredits", "capturedCredits", "expiredCredits"
        from "CommunicationCreditBucket" where "tenantId" = $1 and id = $2`, [tenantId, id])).rows[0];
      if (!row) return 0;
      const bucket = bucketFromRow(row);
      const credits = expirableCredits(bucket, now);
      if (credits <= 0) return 0;
      await tx.query(`update "CommunicationCreditBucket" set "expiredCredits" = "expiredCredits" + $3 where "tenantId" = $1 and id = $2`, [tenantId, id, credits]);
      // Keyed by the running expired total, so a re-run never journals the same forfeiture twice
      // and credits released later (after a reservation on an expired grant settles) expire too.
      await insertEntry(tx, { tenantId, entryType: "EXPIRE", bucketId: id, credits, reason: "Prepaid grant expired", actorType: "SYSTEM", idempotencyKey: `expire:${id}:${bucket.expired + credits}` });
      return 1;
    }, tenantId);
  }
  return expired;
}

type Finding = { tenantId: string; kind: MismatchKind; bucketId?: string | null; reservationId?: string | null; intentRef?: string | null; expected?: unknown; actual?: unknown };

/** Step 2: read-only checks. Returns findings and counts (nothing is written here). */
export async function findCreditMismatches(client: Pick<PoolClient, "query">, timing: ReconcileTiming = {}) {
  const stale = Math.max(0, Math.floor(timing.staleAfterSeconds ?? STALE_AFTER_SECONDS));
  const match = Math.max(0, Math.floor(timing.matchAfterSeconds ?? MATCH_AFTER_SECONDS));
  const findings: Finding[] = [];
  // Bucket running totals vs journal sums.
  const buckets = await client.query(`
    with sums as (
      select "tenantId", "bucketId",
             coalesce(sum(credits) filter (where "entryType" in ('GRANT', 'ADJUST')), 0) as granted,
             coalesce(sum(credits) filter (where "entryType" = 'RESERVE'), 0) - coalesce(sum(credits) filter (where "entryType" in ('CAPTURE', 'RELEASE')), 0) as reserved,
             coalesce(sum(credits) filter (where "entryType" = 'CAPTURE'), 0) as captured,
             coalesce(sum(credits) filter (where "entryType" = 'EXPIRE'), 0) as expired
        from "CommunicationCreditEntry" where "bucketId" is not null group by "tenantId", "bucketId")
    select b."tenantId", b.id, b."grantedCredits"::text as bg, b."reservedCredits"::text as br, b."capturedCredits"::text as bc, b."expiredCredits"::text as be,
           coalesce(s.granted, 0)::text as jg, coalesce(s.reserved, 0)::text as jr, coalesce(s.captured, 0)::text as jc, coalesce(s.expired, 0)::text as je
      from "CommunicationCreditBucket" b left join sums s on s."tenantId" = b."tenantId" and s."bucketId" = b.id`);
  for (const row of buckets.rows) {
    if (row.bg !== row.jg || row.br !== row.jr || row.bc !== row.jc || row.be !== row.je) {
      findings.push({ tenantId: row.tenantId, kind: "BUCKET_TOTAL_MISMATCH", bucketId: row.id,
        expected: { granted: row.jg, reserved: row.jr, captured: row.jc, expired: row.je }, actual: { granted: row.bg, reserved: row.br, captured: row.bc, expired: row.be } });
    }
  }
  // Reservation totals vs allocations vs journal.
  const reservations = await client.query(`
    with alloc as (
      select "tenantId", "reservationId", sum(credits) as credits, sum("capturedCredits") as captured, sum("releasedCredits") as released
        from "CommunicationCreditAllocation" group by "tenantId", "reservationId"),
    journal as (
      select "tenantId", "reservationId",
             coalesce(sum(credits) filter (where "entryType" = 'RESERVE'), 0) as reserved,
             coalesce(sum(credits) filter (where "entryType" = 'CAPTURE'), 0) as captured,
             coalesce(sum(credits) filter (where "entryType" = 'RELEASE'), 0) as released
        from "CommunicationCreditEntry" where "reservationId" is not null group by "tenantId", "reservationId")
    select r."tenantId", r.id, r."intentRef", r."requestedCredits"::text as rq, r."capturedCredits"::text as rc, r."releasedCredits"::text as rr,
           coalesce(a.credits, 0)::text as aq, coalesce(a.captured, 0)::text as ac, coalesce(a.released, 0)::text as ar,
           coalesce(j.reserved, 0)::text as jq, coalesce(j.captured, 0)::text as jc, coalesce(j.released, 0)::text as jr
      from "CommunicationCreditReservation" r
      left join alloc a on a."tenantId" = r."tenantId" and a."reservationId" = r.id
      left join journal j on j."tenantId" = r."tenantId" and j."reservationId" = r.id`);
  for (const row of reservations.rows) {
    if (!(row.rq === row.aq && row.aq === row.jq && row.rc === row.ac && row.ac === row.jc && row.rr === row.ar && row.ar === row.jr)) {
      findings.push({ tenantId: row.tenantId, kind: "RESERVATION_TOTAL_MISMATCH", reservationId: row.id, intentRef: row.intentRef,
        expected: { requested: row.rq, captured: row.rc, released: row.rr }, actual: { allocations: { credits: row.aq, captured: row.ac, released: row.ar }, journal: { reserved: row.jq, captured: row.jc, released: row.jr } } });
    }
  }
  // Stale reservations and aged holds.
  // Review I-3: a reservation for a scheduled message (outbox "notBefore", 0205) is stale only counted from
  // its send time, not from when it was reserved (legacy drip steps days ahead are not stale).
  const open = await client.query(`select r."tenantId", r.id, r."intentRef", r.state, r."createdAt", r."heldAt" from "CommunicationCreditReservation" r
     where (r.state = 'RESERVED' and r."createdAt" < now() - make_interval(secs => $1)
            and not exists (select 1 from "CommunicationOutbox" o where o."tenantId" = r."tenantId" and o.id = r."intentRef"
                             and o."notBefore" is not null and o."notBefore" >= now() - make_interval(secs => $1)))
        or (r.state = 'HELD' and r."heldAt" < now() - make_interval(secs => $1))`, [stale]);
  for (const row of open.rows) {
    findings.push({ tenantId: row.tenantId, kind: row.state === "HELD" ? "AGED_HOLD" : "STALE_RESERVATION", reservationId: row.id, intentRef: row.intentRef,
      actual: { state: row.state, since: (row.heldAt ?? row.createdAt) instanceof Date ? (row.heldAt ?? row.createdAt).toISOString() : String(row.heldAt ?? row.createdAt) } });
  }
  // Captures vs accepted attempts (when the CRM login can read the service's intake schema).
  // Review I-4: CASE-guarded (schema, USAGE, to_regclass, SELECT): without the grant this answers false and
  // the attempt comparison is skipped (attemptChecks UNAVAILABLE) instead of raising.
  const readable = await commTablesReadable(client, ["attempt", "attempt_result", "provider_event_inbox"]);
  let checkedAttempts = 0;
  let acceptedByOtherEvidence = 0;
  if (readable) {
    const accepted = await client.query(`
      with acc as (
        select a."tenantId", a."outboxId", count(*) as accepted, max(ar."recordedAt") as "lastAt"
          from comm.attempt a join comm.attempt_result ar on ar."attemptId" = a.id
         where a.scope = 'TENANT' and ar.outcome = 'ACCEPTED' group by a."tenantId", a."outboxId")
      select coalesce(r."tenantId", acc."tenantId") as "tenantId", r.id, coalesce(r."intentRef", acc."outboxId") as "intentRef", r.state,
             r."capturedCredits"::text as captured, coalesce(acc.accepted, 0)::int as accepted
        from "CommunicationCreditReservation" r
        full join acc on acc."tenantId" = r."tenantId" and acc."outboxId" = r."intentRef"
       where (r.id is null or r."updatedAt" < now() - make_interval(secs => $1)) and (acc."lastAt" is null or acc."lastAt" < now() - make_interval(secs => $1))
         and ((r.state = 'CAPTURED' and acc."outboxId" is null) or (acc."outboxId" is not null and (r.id is null or r.state <> 'CAPTURED')))`, [match]);
    // WP-3P F3: a capture with no ACCEPTED attempt result is still backed when the acceptance was proven
    // another way (see acceptanceEvidence): those are not flagged.
    const captureOnly = accepted.rows.filter(row => row.state === "CAPTURED");
    const evidenced = await acceptanceEvidence(client, captureOnly.map(row => ({ tenantId: String(row.tenantId), intentRef: String(row.intentRef) })));
    for (const row of accepted.rows) {
      const kind: MismatchKind = row.state === "CAPTURED" ? "CAPTURE_WITHOUT_ACCEPTANCE" : row.state === "RELEASED" ? "RELEASED_BUT_ACCEPTED" : "ACCEPTED_WITHOUT_CAPTURE";
      if (kind === "CAPTURE_WITHOUT_ACCEPTANCE" && evidenced.has(evidenceKey(String(row.tenantId), String(row.intentRef)))) {
        acceptedByOtherEvidence += 1;
        continue;
      }
      findings.push({ tenantId: row.tenantId, kind, reservationId: row.id, intentRef: row.intentRef, expected: { acceptedAttempts: row.accepted }, actual: { state: row.state ?? "NO_RESERVATION", captured: row.captured ?? "0" } });
    }
    checkedAttempts = (await client.query<{ n: number }>(`select count(*)::int as n from comm.attempt where scope = 'TENANT'`)).rows[0]?.n ?? 0;
  }
  return { findings, checkedBuckets: buckets.rowCount ?? 0, checkedReservations: reservations.rowCount ?? 0, checkedAttempts, acceptedByOtherEvidence, attemptChecks: readable ? "RAN" as const : "UNAVAILABLE" as const };
}

const evidenceKey = (tenantId: string, intentRef: string) => `${tenantId}\u0000${intentRef}`;

/** The manual "treat as sent" decision's error code (platform-comm-resolution.ts MANUAL_SENT_ERROR_CODE). */
const MANUAL_SENT_ERROR_CODE = "MANUAL_TREATED_AS_SENT";

/**
 * WP-3P F3: which of these captured messages have acceptance evidence other than an ACCEPTED attempt
 * result. A send that ended UNKNOWN_ACCEPTANCE (e.g. an SES 5xx) has no ACCEPTED result; its hold is
 * resolved as accepted (captured) by
 *   - a provider event (comm-projection.ts decideTenant): the outbox carries the event's acceptance time
 *     and provider message id, and a projection row MATCHED this message (TENANT, outbox id) from an
 *     inbox event with that same provider message id (PROJECTED / IGNORED_SIMULATOR, or the
 *     STATUS_CONFLICT late evidence on a closed message, review M-2); or
 *   - a manual decision: SENT with error MANUAL_TREATED_AS_SENT (the tenant action is G-W17; the code is
 *     the platform decision's).
 * Anything else (no acceptance time, an event matched to another message, another provider id) is
 * still flagged. Only the candidates are looked up (index on the inbox provider message id), never the
 * whole projection table.
 */
async function acceptanceEvidence(client: Pick<PoolClient, "query">, refs: Array<{ tenantId: string; intentRef: string }>): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const rows = (await client.query<{ tenantId: string; intentRef: string }>(
    `select o."tenantId", o.id as "intentRef"
       from unnest($1::text[], $2::text[]) as x("tenantId", "intentRef")
       join public."CommunicationOutbox" o on o."tenantId" = x."tenantId" and o.id = x."intentRef"
      where o."acceptedAt" is not null
        and ((o.status = 'SENT' and o.error = $3)
             or (o."providerMessageId" is not null and exists (
                   select 1 from comm.provider_event_inbox i
                     join public."CommunicationEventProjection" p on p."inboxId" = i.id
                    where i."providerMessageId" = o."providerMessageId"
                      and p."matchedScope" = 'TENANT' and p."matchedId" = o.id
                      and (p.status in ('PROJECTED', 'IGNORED_SIMULATOR') or (p.status = 'QUARANTINED' and p."lastErrorCode" = 'STATUS_CONFLICT')))))`,
    [refs.map(ref => ref.tenantId), refs.map(ref => ref.intentRef), MANUAL_SENT_ERROR_CODE])).rows;
  return new Set(rows.map(row => evidenceKey(row.tenantId, row.intentRef)));
}

/** Step 3: metered platform mail per day (accepted platform intents; never billed). */
export async function rollupPlatformUsage(client: Pick<PoolClient, "query">, days = 3) {
  if (!(await client.query<{ ok: boolean }>(`select to_regclass('public."PlatformMessageIntent"') is not null as ok`)).rows[0]?.ok) return 0;
  const result = await client.query(`
    insert into "CommunicationPlatformUsageDaily" (day, category, purpose, route, "attributedTenantId", "acceptedRecipients", "computedAt")
    select ("acceptedAt" at time zone $1)::date, category, purpose, route, coalesce("subjectTenantId", ''), count(*)::int, now()
      from "PlatformMessageIntent"
     where "acceptedAt" is not null and ("acceptedAt" at time zone $1)::date > (now() at time zone $1)::date - $2::int
     group by 1, 2, 3, 4, 5
    on conflict (day, category, purpose, route, "attributedTenantId") do update set "acceptedRecipients" = excluded."acceptedRecipients", "computedAt" = now()`,
    [DEFAULT_SERVER_TIME_ZONE, days]);
  return result.rowCount ?? 0;
}

/**
 * The daily job. `force` runs again on the same day (MANUAL trigger, e.g. from a smoke or an
 * operator); otherwise a day already started is skipped.
 */
export async function runCreditReconciliation(options: { now?: Date; force?: boolean } & ReconcileTiming = {}) {
  const now = options.now ?? new Date();
  const runDay = platformDay(now);
  const runId = randomUUID();
  const started = await ownerTransaction(async tx => (await tx.query(
    `insert into "CommunicationCreditReconciliationRun" (id, "runDay", trigger) values ($1, $2::date, $3)
     on conflict ("runDay") where trigger = 'SCHEDULED' do nothing returning id`, [runId, runDay, options.force ? "MANUAL" : "SCHEDULED"])).rowCount === 1);
  if (!started) return { skipped: true as const, runDay };
  try {
    const expiredBuckets = await expirePrepaidCredits(now);
    const result = await ownerTransaction(async tx => {
      const checks = await findCreditMismatches(tx, options);
      const kept = checks.findings.slice(0, MAX_MISMATCHES_PER_RUN);
      for (const finding of kept) {
        await tx.query(
          `insert into "CommunicationCreditMismatch" (id, "runId", "tenantId", kind, "bucketId", "reservationId", "intentRef", expected, actual)
           select $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb where exists (select 1 from "Tenant" where id = $3)`,
          [randomUUID(), runId, finding.tenantId, finding.kind, finding.bucketId ?? null, finding.reservationId ?? null, finding.intentRef ?? null,
            finding.expected === undefined ? null : JSON.stringify(finding.expected), finding.actual === undefined ? null : JSON.stringify(finding.actual)]);
      }
      await rollupPlatformUsage(tx);
      await tx.query(
        `update "CommunicationCreditReconciliationRun" set status = 'SUCCEEDED', "finishedAt" = now(), "checkedBuckets" = $2, "checkedReservations" = $3,
           "checkedAttempts" = $4, "attemptChecks" = $5, "expiredBuckets" = $6, "mismatchCount" = $7 where id = $1`,
        [runId, checks.checkedBuckets, checks.checkedReservations, checks.checkedAttempts, checks.attemptChecks, expiredBuckets, checks.findings.length]);
      return { ...checks, findings: undefined, mismatchCount: checks.findings.length, kinds: [...new Set(checks.findings.map(finding => finding.kind))] };
    });
    if (result.mismatchCount > 0) {
      // Counts and kinds only; never amounts per workspace or any address.
      console.warn(JSON.stringify({ ts: new Date().toISOString(), level: "warn", msg: "COMM_CREDIT_RECONCILIATION_MISMATCH", runId, mismatchCount: result.mismatchCount, kinds: result.kinds }));
    }
    return { skipped: false as const, runId, runDay, expiredBuckets, ...result };
  } catch (error) {
    await ownerTransaction(tx => tx.query(`update "CommunicationCreditReconciliationRun" set status = 'FAILED', "finishedAt" = now(), "errorCode" = 'RECONCILIATION_FAILED' where id = $1`, [runId])).catch(() => undefined);
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "COMM_CREDIT_RECONCILIATION_FAILED", runId, error: error instanceof Error ? redactForLog(error.message).slice(0, 200) : "unknown" }));
    throw error;
  }
}
