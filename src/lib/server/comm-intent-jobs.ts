// Communications P1 WP-5, p1-2 Task P1-2.6: the CRM jobs for platform intents (and tenant
// COMM_SERVICE rows: expiry always, review M-3; reconcile and ageing only with
// COMM_TENANT_DISPATCH_ENABLED): expiry, attempt reconciliation and UNKNOWN_ACCEPTANCE ageing. Plain functions with bounded batches; the coordinator registers them
// (job-registry.ts + scripts/worker.ts are outside this slice):
//   communications.expirePlatformIntents  realtime class,    every 30 s, expireCommIntents({ limit: 200 })
//   communications.reconcileAttempts      operational class, every 60 s, reconcileCommAttempts({ limit: 200 })
// None of them ever sends, re-queues an UNKNOWN_ACCEPTANCE message, or falls back to SMTP.
import { queryAsSystem } from "@/lib/db/query";
import {
  COMM_JOB_BATCH_MAX,
  COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS,
  attemptEvidenceForRow,
  isUnresolvedAttempt,
  readCommOperationSettings,
  withPlatformOwnerTransaction,
  withTenantWorkerTransaction,
  type CommOperationSettings,
} from "@/lib/server/comm-operation-support";
import { applyEvidence, lockPlatformRow, lockTenantRow, writeRow, type CommRow } from "@/lib/server/comm-rows";
import { applyRecordedOutcome } from "@/lib/server/comm-outcomes";
import type { Queryable } from "@/lib/db/query";

export type CommJobOptions = {
  /** Default and maximum 200. */
  limit?: number;
  /** Override of the database clock (tests). Default: the database's clock_timestamp(). */
  now?: Date;
  settings?: CommOperationSettings;
};

function batchLimit(limit: number | undefined): number {
  const value = limit ?? COMM_JOB_BATCH_MAX;
  if (!Number.isInteger(value) || value < 1) throw new Error("COMM_JOB_BATCH_INVALID");
  return Math.min(value, COMM_JOB_BATCH_MAX);
}

const nowParam = (now: Date | undefined) => (now ? now.toISOString() : null);

// ---------------------------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------------------------
export type CommExpiryResult = { expiredQueued: number; expiredUnknown: number; expiredStale: number; tenantExpired: number };

/** Settles one lease-expired SENDING row that is past its expiry. Never sends; an open attempt keeps its history. */
async function expireStaleRow(tx: Queryable, row: CommRow): Promise<boolean> {
  if (row.status !== "SENDING") return false;
  const attempts = await attemptEvidenceForRow(tx, row.scope, row.id, row.tenantId);
  // Provider acceptance always wins (the message was sent).
  const accepted = attempts.find(item => item.outcome === "ACCEPTED");
  if (accepted) return (await applyEvidence(tx, row, accepted, attempts)).applied;
  // Open, or a recorded UNKNOWN_ACCEPTANCE from any generation (review RELEASE-1): it may have been sent.
  const open = attempts.some(isUnresolvedAttempt);
  if (!open) {
    // The service recorded a result but never reported it: apply it (past expiry that is EXPIRED or FAILED).
    const recorded = attempts.find(item => item.claimId === row.claimId && item.claimGeneration === row.generation && item.outcome !== null);
    if (recorded) {
      const applied = await applyEvidence(tx, row, recorded, attempts);
      if (applied.applied) return true;
    }
  }
  return !!await writeRow(tx, row, {
    status: "EXPIRED", clearLease: true, clearPayload: true, errorCode: open ? "UNKNOWN_ACCEPTANCE_EXPIRED" : "EXPIRED",
    // Review I-1: a message that may have been sent never expires silently.
    ...(open ? { needsManualDecision: true } : {}),
  });
}

/**
 * QUEUED / UNKNOWN_ACCEPTANCE past expiresAt -> EXPIRED with the sealed payload cleared (an
 * UNKNOWN_ACCEPTANCE row keeps its history as errorCode UNKNOWN_ACCEPTANCE_EXPIRED and is flagged
 * needsManualDecision: review I-1, it may have been sent, so it never expires silently; a later
 * provider event for it records the evidence and clears the flag, see comm-projection.ts). Lease-expired
 * SENDING rows past expiry are settled one by one (a recorded result first, otherwise EXPIRED).
 * SMTP-routed intents never reported by their caller expire here too.
 */
export async function expireCommIntents(options: CommJobOptions = {}): Promise<CommExpiryResult> {
  const limit = batchLimit(options.limit);
  const now = nowParam(options.now);
  const result: CommExpiryResult = { expiredQueued: 0, expiredUnknown: 0, expiredStale: 0, tenantExpired: 0 };
  const expired = await withPlatformOwnerTransaction(async tx => (await tx.query<{ errorCode: string }>(
    `with due as (
       select id from "PlatformMessageIntent"
       where status in ('QUEUED', 'UNKNOWN_ACCEPTANCE') and "expiresAt" <= coalesce($1::timestamptz, clock_timestamp())
       order by "expiresAt", id limit $2
       for no key update skip locked
     )
     update "PlatformMessageIntent" i
        set status = 'EXPIRED', "sealedPayload" = null, "leaseExpiresAt" = null, "updatedAt" = clock_timestamp(),
            "errorCode" = case when i.status = 'UNKNOWN_ACCEPTANCE' then 'UNKNOWN_ACCEPTANCE_EXPIRED' else 'EXPIRED' end,
            "needsManualDecision" = case when i.status = 'UNKNOWN_ACCEPTANCE' then true else i."needsManualDecision" end
       from due where i.id = due.id
     returning i."errorCode"`, [now, limit])).rows);
  for (const row of expired) {
    if (row.errorCode === "UNKNOWN_ACCEPTANCE_EXPIRED") result.expiredUnknown += 1;
    else result.expiredQueued += 1;
  }
  const remaining = limit - expired.length;
  if (remaining > 0) {
    const stale = await queryAsSystem<{ id: string }>(
      `select id from "PlatformMessageIntent"
       where status = 'SENDING' and "leaseExpiresAt" <= coalesce($1::timestamptz, clock_timestamp())
         and "expiresAt" <= coalesce($1::timestamptz, clock_timestamp())
       order by "expiresAt", id limit $2`, [now, remaining]);
    for (const { id } of stale) {
      const done = await withPlatformOwnerTransaction(async tx => {
        const row = await lockPlatformRow(tx, id, { skipLocked: true });
        return row ? expireStaleRow(tx, row) : false;
      });
      if (done) result.expiredStale += 1;
    }
  }
  {
    // Review M-3: tenant rows expire whatever COMM_TENANT_DISPATCH_ENABLED says. Intents are accepted (and
    // credits reserved) while dispatch is still off (dark deploy, rollout); every intent row carries an
    // expiresAt, so its RESERVED credits are released here at expiry instead of staying locked. Expiry
    // never sends; a claimed (SENDING) row is settled only after its lease AND expiry have passed (below).
    // Discovery of ids only; each change in its own exact-tenant transaction.
    const due = await queryAsSystem<{ id: string; tenantId: string }>(
      `select id, "tenantId" from "CommunicationOutbox"
       where dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'UNKNOWN_ACCEPTANCE') and "expiresAt" <= coalesce($1::timestamptz, clock_timestamp())
       order by "expiresAt", id limit $2`, [now, limit]);
    for (const candidate of due) {
      const done = await withTenantWorkerTransaction(candidate.tenantId, async tx => {
        const row = await lockTenantRow(tx, candidate.id, candidate.tenantId, { skipLocked: true });
        if (!row || (row.status !== "QUEUED" && row.status !== "UNKNOWN_ACCEPTANCE")) return false;
        // P2 WP-J: an UNKNOWN_ACCEPTANCE tenant row never expires silently either (its credits stay HELD).
        const unknown = row.status === "UNKNOWN_ACCEPTANCE";
        return !!await writeRow(tx, row, { status: "EXPIRED", clearLease: true, errorCode: unknown ? "UNKNOWN_ACCEPTANCE_EXPIRED" : "EXPIRED", ...(unknown ? { needsManualDecision: true } : {}) });
      });
      if (done) result.tenantExpired += 1;
    }
    // Review fix (22 Dec 2026, finding 4): a tenant row left SENDING after its lease ran out (the sender stopped,
    // dispatch was switched off) and past its expiry is settled like a platform row (expireStaleRow): provider
    // acceptance wins, a recorded result is applied, an open attempt expires flagged for a manual decision,
    // otherwise EXPIRED. Its credits are settled by writeRow, so they don't stay RESERVED for ever.
    const roomLeft = limit - due.length;
    if (roomLeft > 0) {
      const stale = await queryAsSystem<{ id: string; tenantId: string }>(
        `select id, "tenantId" from "CommunicationOutbox"
         where dispatcher = 'COMM_SERVICE' and status = 'SENDING'
           and "leaseExpiresAt" <= coalesce($1::timestamptz, clock_timestamp())
           and "expiresAt" <= coalesce($1::timestamptz, clock_timestamp())
         order by "expiresAt", id limit $2`, [now, roomLeft]);
      for (const candidate of stale) {
        const done = await withTenantWorkerTransaction(candidate.tenantId, async tx => {
          const row = await lockTenantRow(tx, candidate.id, candidate.tenantId, { skipLocked: true });
          return row ? expireStaleRow(tx, row) : false;
        });
        if (done) result.tenantExpired += 1;
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Reconciliation and UNKNOWN_ACCEPTANCE ageing
// ---------------------------------------------------------------------------------------------
export type CommReconcileResult = { applied: number; duplicates: number; skipped: number; flaggedForManualDecision: number };

/** How long after recording a result the service gets to report it itself before the job applies it. */
export const COMM_RECONCILE_GRACE_SECONDS = 30;

/**
 * 1. Results the service recorded but never reported (it crashed after comm.attempt_result, before
 *    `outcome`): applied exactly like an outcome report. Acceptance evidence for a message still
 *    QUEUED / SENDING / UNKNOWN_ACCEPTANCE is always applied (-> SENT).
 * 2. UNKNOWN_ACCEPTANCE flagged needsManualDecision (surfaced by p1-4.7) once it has waited
 *    COMM_UNKNOWN_MANUAL_AFTER (default 24 h) OR its expiry is within
 *    COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS (review I-1: auth intents live about 1 h, so the 24 h
 *    ageing alone never fired), unless provider evidence for it exists. Evidence counts only when it
 *    is VERIFIED (review M-8): a projection row PROJECTED/IGNORED_SIMULATOR onto this intent, or an
 *    inbox event whose SES message id equals one this intent's attempts recorded. An unverified
 *    crm_intent tag (possibly from a quarantined event) no longer counts. Never re-queued, never resent.
 */
export async function reconcileCommAttempts(options: CommJobOptions = {}): Promise<CommReconcileResult> {
  const limit = batchLimit(options.limit);
  const settings = options.settings ?? readCommOperationSettings();
  const now = nowParam(options.now);
  const result: CommReconcileResult = { applied: 0, duplicates: 0, skipped: 0, flaggedForManualDecision: 0 };

  const pending = await queryAsSystem<{ attemptId: string }>(
    `select r."attemptId" from comm.attempt_result r
     join comm.attempt a on a.id = r."attemptId"
     join "PlatformMessageIntent" i on i.id = a."platformIntentId"
     where r."recordedAt" <= coalesce($1::timestamptz, clock_timestamp()) - make_interval(secs => ${COMM_RECONCILE_GRACE_SECONDS})
       and ((i.status = 'SENDING' and i."claimId" = a."claimId" and i."claimGeneration" = a."claimGeneration")
         or (r.outcome = 'ACCEPTED' and i.status in ('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE')))
     order by r."recordedAt", r.id limit $2`, [now, limit]);
  const tenantPending = settings.tenantDispatchEnabled
    ? await queryAsSystem<{ attemptId: string }>(
      `select r."attemptId" from comm.attempt_result r
       join comm.attempt a on a.id = r."attemptId"
       join "CommunicationOutbox" o on o."tenantId" = a."tenantId" and o.id = a."outboxId" and o.dispatcher = 'COMM_SERVICE'
       where r."recordedAt" <= coalesce($1::timestamptz, clock_timestamp()) - make_interval(secs => ${COMM_RECONCILE_GRACE_SECONDS})
         and ((o.status = 'SENDING' and o."claimId" = a."claimId" and o."claimGeneration" = a."claimGeneration")
           or (r.outcome = 'ACCEPTED' and o.status in ('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE')))
       order by r."recordedAt", r.id limit $2`, [now, limit])
    : [];
  for (const { attemptId } of [...pending, ...tenantPending].slice(0, limit)) {
    const outcome = await applyRecordedOutcome(attemptId, { settings, skipLocked: true });
    if (!outcome) result.skipped += 1;
    else if (outcome.applied) result.applied += 1;
    else result.duplicates += 1;
  }

  const flagged = await withPlatformOwnerTransaction(async tx => (await tx.query(
    `with aged as (
       select i.id from "PlatformMessageIntent" i
       where i.status = 'UNKNOWN_ACCEPTANCE' and not i."needsManualDecision"
         and (i."updatedAt" <= coalesce($1::timestamptz, clock_timestamp()) - make_interval(secs => $2::int)
           or i."expiresAt" <= coalesce($1::timestamptz, clock_timestamp()) + make_interval(secs => $4::int))
         and not exists (
           select 1 from "CommunicationEventProjection" p
           where p."matchedScope" = 'PLATFORM' and p."matchedId" = i.id and p.status in ('PROJECTED', 'IGNORED_SIMULATOR'))
         and not exists (
           select 1 from comm.attempt a
           join comm.attempt_result r on r."attemptId" = a.id
           join comm.provider_event_inbox e on e."providerMessageId" = r."providerMessageId"
           where a."platformIntentId" = i.id)
       order by i."updatedAt", i.id limit $3
       for no key update of i skip locked
     )
     update "PlatformMessageIntent" i set "needsManualDecision" = true, "updatedAt" = clock_timestamp()
       from aged where i.id = aged.id and i.status = 'UNKNOWN_ACCEPTANCE'
     returning i.id`, [now, settings.unknownManualAfterSeconds, limit, COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS])).rowCount ?? 0);
  // P2 WP-J (WP-5 open question 5): tenant UNKNOWN_ACCEPTANCE ageing on the 0188 column, with the same
  // rule (aged, or close to expiry, and no verified provider evidence). Discovery on the owner pool,
  // each flag in its exact-tenant transaction.
  let tenantFlagged = 0;
  if (settings.tenantDispatchEnabled) {
    const aged = await queryAsSystem<{ id: string; tenantId: string }>(
      `select o.id, o."tenantId" from "CommunicationOutbox" o
       where o.dispatcher = 'COMM_SERVICE' and o.status = 'UNKNOWN_ACCEPTANCE' and not o."needsManualDecision"
         and (o."updatedAt" <= coalesce($1::timestamptz, clock_timestamp()) - make_interval(secs => $2::int)
           or o."expiresAt" <= coalesce($1::timestamptz, clock_timestamp()) + make_interval(secs => $4::int))
         and not exists (
           select 1 from "CommunicationEventProjection" p
           where p."matchedScope" = 'TENANT' and p."matchedId" = o.id and p.status in ('PROJECTED', 'IGNORED_SIMULATOR'))
         and not exists (
           select 1 from comm.attempt a
           join comm.attempt_result r on r."attemptId" = a.id
           join comm.provider_event_inbox e on e."providerMessageId" = r."providerMessageId"
           where a."tenantId" = o."tenantId" and a."outboxId" = o.id)
       order by o."updatedAt", o.id limit $3`, [now, settings.unknownManualAfterSeconds, limit, COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS]);
    for (const candidate of aged) {
      const done = await withTenantWorkerTransaction(candidate.tenantId, async tx => {
        const row = await lockTenantRow(tx, candidate.id, candidate.tenantId, { skipLocked: true });
        if (!row || row.status !== "UNKNOWN_ACCEPTANCE" || row.needsManualDecision) return false;
        return !!await writeRow(tx, row, { status: "UNKNOWN_ACCEPTANCE", needsManualDecision: true });
      });
      if (done) tenantFlagged += 1;
    }
  }
  result.flaggedForManualDecision = flagged + tenantFlagged;
  return result;
}
