import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { logEvent } from "@/lib/server/logger";
import {
  projectProviderEvent,
  suppressionForEvent,
  type CommBounceType,
  type CommDeliveryState,
  type CommMessageStatus,
  type CommProjectionState,
  type CommProviderEventType,
} from "@/lib/server/comm-message-state";
import { normalizeRecipientForHash, recordPlatformSuppression } from "@/lib/server/comm-suppression";
import { eventSetOwnership } from "@/lib/communication-domains/configuration-sets";
import { addTenantSuppression } from "@/lib/server/comm-preferences";
import { setDoNotEmailForAddress } from "@/lib/server/contact-flags";
import { settleTenantCredits } from "@/lib/server/comm-rows";
import { projectTenantMessageEvent } from "@/lib/server/comm-timeline";

// Communications P1 WP-9 (p1-3 Task P1-3.5; spec §3 "Provider events", §10; D09; T06/T07/T08):
// the CRM projection of the service's provider event inbox.
//
// The service writes `comm.provider_event_inbox` (append-only, deduplicated by transport key and
// event fingerprint). Its rows are untrusted until projected here. One inbox row gets exactly one
// "CommunicationEventProjection" row, keyed by the inbox id, and every effect of that row (message
// state, platform suppression, its audit row, the projection status) commits in ONE transaction.
//
// Never twice under concurrency: a runner takes a transaction-scoped advisory try-lock on the inbox
// id (another runner skips it instead of waiting), locks the projection row, re-checks that it is
// still due and writes it fenced on its `attempts` generation. A PROJECTED / IGNORED_SIMULATOR /
// finally-QUARANTINED row is never picked up again, so a replay is a no-op.
//
// Correlation (payload tenant/ids are never authority; tags are only lookup keys, the authority is
// the service's own `comm.attempt` row, written before the provider call):
//   1. the `crm_attempt` tag -> that `comm.attempt` (+ its `comm.attempt_result`): if the result
//      names a provider message id it must be this event's; this also covers events that arrive
//      before the acceptance (or the CRM outcome) committed, and UNKNOWN_ACCEPTANCE attempts;
//   2. otherwise the SES message id -> the `comm.attempt_result` that recorded it;
//   3. otherwise QUARANTINED + retry schedule (an attempt may still become visible), and once the
//      window passes (24 h after receipt by default) left QUARANTINED for manual review.
//   The matched attempt must agree with the event on account, region and configuration set, the
//   `crm_scope` tag must agree with the attempt's scope, and the event's recipient hash must equal
//   the hash of the message's own recipient. Any disagreement quarantines; nothing is ever
//   assigned to an arbitrary record.
//
// State: comm-message-state.ts (projectProviderEvent) is the only rule set: delivery is a
// monotonic join (a later bounce never erases DELIVERED), latestEvent* never regress, every event
// proves acceptance (SENDING / UNKNOWN_ACCEPTANCE -> SENT, acceptedAt once, never re-queued), an
// event for a QUEUED/closed message is a conflict (quarantined STATUS_CONFLICT, its status never
// changes). Review I-1: suppression concerns the ADDRESS, so a matched event (correlated, verified,
// recipient hash equal) suppresses on a hard bounce or complaint whatever the message's status, and
// a CLOSED message records the late evidence (delivery, latest event, acceptance) without reopening.
// Effects: platform suppression only for a real permanent bounce or complaint (suppressionForEvent);
// simulator rows update the test message's own state but are IGNORED_SIMULATOR for suppression and
// reporting. Platform intents get no activity, notification or workflow (spec §9).
// P2 WP-J: tenant rows (CommunicationOutbox, dispatcher COMM_SERVICE) are projected the same way,
// after WP-F's eventSetOwnership confirms the event came from that workspace's OWN configuration set
// (OTHER_TENANT / SCOPE_MISMATCH / UNKNOWN_SET / NO_SET quarantine as PROVIDER_CONTEXT_MISMATCH):
// status / delivery / latest event onto the outbox row (credits follow an acceptance it proves:
// UNKNOWN_ACCEPTANCE -> SENT resolves the hold as accepted), and a matched hard bounce or complaint
// adds a WP-H tenant suppression (reason HARD_BOUNCE / COMPLAINT, source PROVIDER_EVENT), whatever
// the message status (late evidence still suppresses, review I-1). P2 WP-L: every matched tenant
// event is also handed to comm-timeline.ts projectTenantMessageEvent (history row, activity, sender
// notification, realtime invalidation) inside a savepoint of this transaction.
//
// Registration (not done here; job-registry.ts and scripts/worker.ts are shared files):
//   registry: "communications.projectProviderEvents": realtime class, isRecurring, repeatMs 5_000,
//             isTenantScoped false;
//   worker:   "communications.projectProviderEvents": () => projectProviderEvents({ limit: 500, timeBudgetMs: 4_500, ... })
//             (WP-3P F5: batches looped within the tick; the old single batch of 100 per 5 s capped it at 20 events/s).

export const COMM_PROJECTION_BATCH_DEFAULT = 100;
export const COMM_PROJECTION_BATCH_MAX = 500;
/** `COMM_UNMATCHED_QUARANTINE_AFTER` default (p1-3 3.5): retry unmatched events this long after receipt. */
export const COMM_UNMATCHED_WINDOW_MS_DEFAULT = 24 * 60 * 60 * 1000;
/** Total processing attempts (failures and quarantine retries) before a failing row stops retrying. */
export const COMM_PROJECTION_MAX_ATTEMPTS = 50;
const UNMATCHED_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000] as const;
const FAILURE_BASE_DELAY_MS = 5_000;
const FAILURE_MAX_DELAY_MS = 600_000;
// pg_try_advisory_xact_lock(classid, objid): fixed class "CMPR" so these locks never collide with
// another feature's advisory locks; a hash collision between two inbox ids only makes one wait a tick.
const ADVISORY_LOCK_CLASS = 0x434d5052;

export const COMM_QUARANTINE_REASONS = [
  /** No attempt matches yet; retried until the window passes. */
  "UNMATCHED_RETRYING",
  /** No attempt matched within the window: manual review. */
  "UNMATCHED",
  /** More than one attempt recorded this provider message id. */
  "AMBIGUOUS_MATCH",
  /** Tags and recorded provider ids disagree (crm_attempt, crm_scope, provider message id). */
  "TAG_MISMATCH",
  /** The matched attempt used another account, region or configuration set. */
  "PROVIDER_CONTEXT_MISMATCH",
  /** The event's recipient hash is not the message's recipient. */
  "RECIPIENT_MISMATCH",
  /**
   * The message is QUEUED or closed (FAILED, SUPPRESSED, CANCELLED, EXPIRED): its status never
   * changes (manual review). Review I-1: the address effect still applies (a matched hard bounce or
   * complaint suppresses the address), and for a CLOSED message the late evidence is recorded on it
   * without reopening it (delivery state, latest event, acceptance time / provider id; an
   * UNKNOWN_ACCEPTANCE_EXPIRED message's manual-decision flag is cleared, the question is answered).
   */
  "STATUS_CONFLICT",
  /** A tenant (CommunicationOutbox) message that can't be projected (P1 only; kept for history rows). */
  "TENANT_SCOPE_DEFERRED",
] as const;
export type CommQuarantineReason = (typeof COMM_QUARANTINE_REASONS)[number];

export type ProjectionInboxEvent = {
  id: string;
  providerAccount: string;
  providerRegion: string;
  configurationSet: string | null;
  providerMessageId: string;
  eventType: CommProviderEventType;
  bounceType: CommBounceType | null;
  occurredAt: Date;
  receivedAt: Date;
  recipientHash: string;
  recipientDomain: string;
  isSimulator: boolean;
  tags: Record<string, unknown>;
  /** SES mail.timestamp (the send time) from the redacted payload, when valid. */
  sentAt: Date | null;
};

export type ProjectionAttemptCandidate = {
  id: string;
  scope: "TENANT" | "PLATFORM";
  platformIntentId: string | null;
  tenantId: string | null;
  outboxId: string | null;
  providerAccount: string;
  providerRegion: string;
  configurationSet: string | null;
  resultOutcome: string | null;
  resultProviderMessageId: string | null;
};

export type CorrelationVia = "ATTEMPT_TAG" | "PROVIDER_MESSAGE_ID";

export function correlationTag(tags: Record<string, unknown> | null | undefined, name: "crm_scope" | "crm_intent" | "crm_attempt" | "crm_env"): string | null {
  const value = tags && Object.prototype.hasOwnProperty.call(tags, name) ? tags[name] : undefined;
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

/** Consistency checks between an event and the attempt it was correlated to. Pure. */
export function verifyCandidate(event: ProjectionInboxEvent, candidate: ProjectionAttemptCandidate, via: CorrelationVia): CommQuarantineReason | null {
  if (candidate.providerAccount !== event.providerAccount || candidate.providerRegion !== event.providerRegion) return "PROVIDER_CONTEXT_MISMATCH";
  if ((candidate.configurationSet ?? null) !== (event.configurationSet ?? null)) return "PROVIDER_CONTEXT_MISMATCH";
  const scopeTag = correlationTag(event.tags, "crm_scope");
  if (scopeTag !== null && scopeTag !== (candidate.scope === "PLATFORM" ? "P" : "T")) return "TAG_MISMATCH";
  const attemptTag = correlationTag(event.tags, "crm_attempt");
  if (attemptTag !== null && attemptTag !== candidate.id) return "TAG_MISMATCH";
  // crm_intent is WP-5's intentRef: the bare PlatformMessageIntent id (platform) or outbox id (tenant).
  const intentTag = correlationTag(event.tags, "crm_intent");
  if (intentTag !== null && intentTag !== (candidate.scope === "PLATFORM" ? candidate.platformIntentId : candidate.outboxId)) return "TAG_MISMATCH";
  if (candidate.resultProviderMessageId !== null && candidate.resultProviderMessageId !== event.providerMessageId) return "TAG_MISMATCH";
  if (via === "PROVIDER_MESSAGE_ID" && candidate.resultProviderMessageId !== event.providerMessageId) return "TAG_MISMATCH";
  return null;
}

/** When an unmatched event is tried again, or null once the window has passed (manual review). Pure. */
export function unmatchedRetryAt(receivedAt: Date, attemptsAfter: number, now: Date, windowMs: number): Date | null {
  const deadline = receivedAt.getTime() + windowMs;
  if (now.getTime() >= deadline) return null;
  const delay = UNMATCHED_RETRY_DELAYS_MS[Math.min(Math.max(attemptsAfter, 1), UNMATCHED_RETRY_DELAYS_MS.length) - 1];
  return new Date(Math.min(now.getTime() + delay, deadline));
}

/** Retry time after a processing failure, or null when the row has used its attempts. Pure. */
export function failureRetryAt(attemptsAfter: number, now: Date): Date | null {
  if (attemptsAfter >= COMM_PROJECTION_MAX_ATTEMPTS) return null;
  const delay = Math.min(FAILURE_BASE_DELAY_MS * 2 ** Math.min(Math.max(attemptsAfter - 1, 0), 20), FAILURE_MAX_DELAY_MS);
  return new Date(now.getTime() + delay);
}

/** A stable error code for the projection row (`lastErrorCode`); never a message or value. */
export function projectionErrorCode(error: unknown): string {
  const value = error as { code?: unknown; name?: unknown; message?: unknown } | null;
  switch (value?.code) {
    case "55P03": return "LOCK_TIMEOUT";
    case "57014": return "STATEMENT_TIMEOUT";
    case "40P01": return "DEADLOCK";
    case "40001": return "SERIALIZATION_FAILURE";
    case "23505": case "23503": case "23514": case "23502": return "CONSTRAINT_VIOLATION";
  }
  if (value?.name === "PlatformAuditError") return "AUDIT_WRITE_FAILED";
  if (value?.message === "COMM_PROJECTION_FENCE_LOST") return "FENCE_LOST";
  return "PROJECTION_ERROR";
}

type ProjectionRowState = { status: "PENDING" | "PROJECTED" | "QUARANTINED" | "IGNORED_SIMULATOR" | "FAILED"; attempts: number; leaseExpiresAt: Date | null };

/** Whether a projection row is due for (re)processing at `now`. Final rows never are. Pure. */
export function isProjectionDue(row: ProjectionRowState, now: Date): boolean {
  if (row.status === "PENDING") return row.leaseExpiresAt === null || row.leaseExpiresAt.getTime() <= now.getTime();
  if (row.status === "FAILED" || row.status === "QUARANTINED") return row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() <= now.getTime();
  return false;
}

type Matched = { scope: "TENANT" | "PLATFORM"; id: string };
type Decision =
  | { kind: "QUARANTINE"; reason: CommQuarantineReason; retryAt: Date | null; matched: Matched | null; suppressionId?: string | null; lateEvidence?: boolean }
  | { kind: "APPLIED"; status: "PROJECTED" | "IGNORED_SIMULATOR"; matched: Matched; suppressionId: string | null; resolvedUnknown: boolean; acceptedNow: boolean };

export type ProjectProviderEventsOptions = {
  /** Rows per run (1–500, default 100). */
  limit?: number;
  /** Injected clock for scheduling (tests). Defaults to the wall clock. */
  clock?: () => Date;
  /** How long unmatched events are retried after receipt (default 24 h). */
  unmatchedWindowMs?: number;
  /** Stop starting new rows after this long (default 20 s), so a run stays bounded. */
  maxDurationMs?: number;
  /** Owner-pool connection (tests inject one). Defaults to getPool().connect(). */
  connect?: () => Promise<PoolClient>;
  /**
   * Discovery of rows with no projection row: true = the unbounded backstop anti-join, false = the
   * bounded high-water-mark query. Default: the backstop at most once an hour per process.
   */
  fullSweep?: boolean;
  /** How far below the high-water mark new rows are looked for (default COMM_PROJECTION_DISCOVERY_LAG_SECONDS; tests). */
  discoveryLagSeconds?: number;
  /**
   * WP-3P F5: loop batches of `limit` within this time budget (ms, 1–60 000) until a batch finds fewer
   * rows than `limit` (drained), finds nothing it can take, or the budget is used up (as the nonce purge
   * loops). Each batch is its own discovery, connection and per-row transactions. Omitted: one batch.
   */
  timeBudgetMs?: number;
};

export type ProjectProviderEventsResult = {
  examined: number;
  projected: number;
  ignoredSimulator: number;
  quarantined: number;
  quarantineRetrying: number;
  failedRetrying: number;
  failedTerminal: number;
  /** Locked by another runner, or no longer due when re-checked under the lock. */
  skipped: number;
  /** WP-3P F5: batches run (1 without a time budget). */
  batches?: number;
};

type Outcome = Exclude<keyof ProjectProviderEventsResult, "examined" | "batches">;

// Review M-1: discovery is bounded by indexes (migration 0178), never a scan of either table.
// Due retries: two partial-index range scans (PENDING with no lease; any retrying status whose lease
// is due), the PENDING-without-lease rows first.
const DISCOVER_RETRIES_SQL = `select id from (
    (select p."inboxId" as id, 0 as part, null::timestamptz as due from public."CommunicationEventProjection" p
      where p.status = 'PENDING' and p."leaseExpiresAt" is null order by p."inboxId" limit $2)
    union all
    (select p."inboxId" as id, 1 as part, p."leaseExpiresAt" as due from public."CommunicationEventProjection" p
      where p.status in ('PENDING', 'FAILED', 'QUARANTINED') and p."leaseExpiresAt" is not null and p."leaseExpiresAt" <= $1
      order by p."leaseExpiresAt", p."inboxId" limit $2)
  ) due order by part, due, id limit $2`;
/**
 * How far below the newest projected inbox row discovery looks for rows that have no projection row
 * yet. The inbox writer commits one short transaction per event, so a row committed later than its
 * neighbours (its "recordedAt" is taken at insert time) is late by far less than this; the hourly
 * backstop sweep below catches anything later still.
 */
export const COMM_PROJECTION_DISCOVERY_LAG_SECONDS = 15 * 60;
/** The unbounded anti-join, run at most this often per process (and on a process's first run). */
export const COMM_PROJECTION_FULL_SWEEP_INTERVAL_MS = 60 * 60_000;
// New rows: first the high-water mark (the inbox time of the most recently created projection row,
// read through CommunicationEventProjection_created_idx and the inbox primary key), then an index
// range scan of provider_event_recorded_idx ("recordedAt", id) from mark minus the lag, each row
// checked against the projection primary key. The mark is passed as a bound value (not a subquery) so
// the planner sees how narrow the range is and probes the primary key instead of hashing the whole
// projection table. Cost grows with the rows since the mark, not with either table.
const DISCOVER_MARK_SQL = `select i."recordedAt" as mark from public."CommunicationEventProjection" p
  join comm.provider_event_inbox i on i.id = p."inboxId" order by p."createdAt" desc limit 1`;
const DISCOVER_NEW_SQL = `select i.id from comm.provider_event_inbox i
  where i."recordedAt" >= $2::timestamptz - make_interval(secs => $3::int)
    and not exists (select 1 from public."CommunicationEventProjection" p where p."inboxId" = i.id)
  order by i."recordedAt", i.id limit $1`;
const DISCOVER_NEW_FULL_SQL = `select i.id from comm.provider_event_inbox i
  where not exists (select 1 from public."CommunicationEventProjection" p where p."inboxId" = i.id)
  order by i."recordedAt", i.id limit $1`;
let lastFullSweepAt = Number.NEGATIVE_INFINITY;

async function discoverFromMark(client: PoolClient, limit: number, lagSeconds: number): Promise<string[]> {
  const mark = (await client.query<{ mark: Date }>(DISCOVER_MARK_SQL)).rows[0]?.mark;
  // Nothing projected yet: the first run is a sweep of whatever exists (empty before the dark deploy).
  const rows = mark
    ? (await client.query<{ id: string }>(DISCOVER_NEW_SQL, [limit, mark, lagSeconds])).rows
    : (await client.query<{ id: string }>(DISCOVER_NEW_FULL_SQL, [limit])).rows;
  return rows.map(r => r.id);
}

const INBOX_SQL = `select id, "providerAccount", "providerRegion", "configurationSet", "providerMessageId", "eventType", "bounceType",
    "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload"->>'sentAt' as "sentAt"
  from comm.provider_event_inbox where id = $1`;
const ATTEMPT_COLUMNS = `a.id, a.scope, a."platformIntentId", a."tenantId", a."outboxId", a."providerAccount", a."providerRegion",
    a."configurationSet", r.outcome as "resultOutcome", r."providerMessageId" as "resultProviderMessageId"`;
const ATTEMPT_BY_ID_SQL = `select ${ATTEMPT_COLUMNS} from comm.attempt a left join comm.attempt_result r on r."attemptId" = a.id where a.id = $1`;
const ATTEMPT_BY_PROVIDER_ID_SQL = `select ${ATTEMPT_COLUMNS} from comm.attempt_result r join comm.attempt a on a.id = r."attemptId"
  where r."providerMessageId" = $1 order by a.id limit 2`;
const INTENT_BY_PROVIDER_ID_SQL = `select id from public."PlatformMessageIntent" where "providerMessageId" = $1 limit 2`;
const INTENT_LOCK_SQL = `select id, recipient, status, "deliveryState", "acceptedAt", "latestEventAt", "latestEventType", "errorCode"
  from public."PlatformMessageIntent" where id = $1 for no key update`;

/** Closed statuses: late provider evidence is recorded on them (never reopening them). QUEUED is not closed. */
const CLOSED_STATUSES: ReadonlySet<CommMessageStatus> = new Set(["FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"]);

function parseSentAt(value: unknown): Date | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

async function correlate(client: Queryable, event: ProjectionInboxEvent): Promise<{ candidate: ProjectionAttemptCandidate; via: CorrelationVia } | { reason: "UNMATCHED" | "AMBIGUOUS_MATCH" | "TAG_MISMATCH" }> {
  const attemptTag = correlationTag(event.tags, "crm_attempt");
  if (attemptTag !== null) {
    const tagged = (await client.query<ProjectionAttemptCandidate>(ATTEMPT_BY_ID_SQL, [attemptTag])).rows[0];
    if (tagged) {
      // An intent that already recorded this provider id must be the tagged attempt's intent.
      const owners = (await client.query<{ id: string }>(INTENT_BY_PROVIDER_ID_SQL, [event.providerMessageId])).rows;
      if (owners.length > 1) return { reason: "AMBIGUOUS_MATCH" };
      if (owners.length === 1 && (tagged.scope !== "PLATFORM" || owners[0].id !== tagged.platformIntentId)) return { reason: "TAG_MISMATCH" };
      return { candidate: tagged, via: tagged.resultProviderMessageId === event.providerMessageId ? "PROVIDER_MESSAGE_ID" : "ATTEMPT_TAG" };
    }
  }
  // Untagged (or the tagged attempt is not visible): the attempt result that recorded this id.
  // (No index on attempt_result."providerMessageId" yet; this path is rare. See the WP-9 report.)
  const byProvider = (await client.query<ProjectionAttemptCandidate>(ATTEMPT_BY_PROVIDER_ID_SQL, [event.providerMessageId])).rows;
  if (byProvider.length > 1) return { reason: "AMBIGUOUS_MATCH" };
  if (byProvider.length === 1) {
    if (attemptTag !== null) return { reason: "TAG_MISMATCH" };
    return { candidate: byProvider[0], via: "PROVIDER_MESSAGE_ID" };
  }
  return { reason: "UNMATCHED" };
}

type IntentRow = {
  id: string;
  recipient: string;
  status: CommMessageStatus;
  deliveryState: CommDeliveryState;
  acceptedAt: Date | null;
  latestEventAt: Date | null;
  latestEventType: CommProviderEventType | null;
  errorCode: string | null;
};

/**
 * Review I-1: evidence for a message that is already closed. The status never changes; delivery
 * state (the join), latest event (monotonic) and acceptance (captured once) are recorded so history
 * tells the truth. Returns true when the row changed.
 */
async function recordLateEvidence(client: Queryable, intent: IntentRow, event: ProjectionInboxEvent): Promise<boolean> {
  // The same rule set, evaluated as if accepted: gives the delivery join and the latest-event choice.
  const asAccepted = projectProviderEvent(
    { status: "SENT", deliveryState: intent.deliveryState, acceptedAt: intent.acceptedAt, latestEventAt: intent.latestEventAt, latestEventType: intent.latestEventType },
    { eventType: event.eventType, bounceType: event.bounceType, occurredAt: event.occurredAt, isSimulator: event.isSimulator },
    { alreadyProjected: false },
  );
  if (asAccepted.kind !== "APPLIED") return false;
  const acceptedAt = intent.acceptedAt ?? event.sentAt ?? event.occurredAt;
  const answered = intent.status === "EXPIRED" && intent.errorCode === "UNKNOWN_ACCEPTANCE_EXPIRED";
  const updated = await client.query(
    `update public."PlatformMessageIntent" set
       "deliveryState" = $2, "latestEventAt" = $3, "latestEventType" = $4,
       "acceptedAt" = coalesce("acceptedAt", $5), "providerMessageId" = coalesce("providerMessageId", $6),
       "needsManualDecision" = case when $7::boolean then false else "needsManualDecision" end,
       "updatedAt" = clock_timestamp()
     where id = $1 and status = $8`,
    [intent.id, asAccepted.state.deliveryState, asAccepted.state.latestEventAt, asAccepted.state.latestEventType, acceptedAt, event.providerMessageId, answered, intent.status],
  );
  return updated.rowCount === 1;
}

async function decide(client: Queryable, event: ProjectionInboxEvent, attemptsAfter: number, now: Date, windowMs: number): Promise<Decision> {
  const correlation = await correlate(client, event);
  if ("reason" in correlation) {
    if (correlation.reason === "UNMATCHED") {
      const retryAt = unmatchedRetryAt(event.receivedAt, attemptsAfter, now, windowMs);
      return { kind: "QUARANTINE", reason: retryAt ? "UNMATCHED_RETRYING" : "UNMATCHED", retryAt, matched: null };
    }
    return { kind: "QUARANTINE", reason: correlation.reason, retryAt: null, matched: null };
  }
  const { candidate, via } = correlation;
  const mismatch = verifyCandidate(event, candidate, via);
  if (mismatch) return { kind: "QUARANTINE", reason: mismatch, retryAt: null, matched: null };
  if (candidate.scope === "TENANT") return decideTenant(client, event, candidate);
  if (!candidate.platformIntentId) return { kind: "QUARANTINE", reason: "UNMATCHED", retryAt: null, matched: null };
  const intent = (await client.query<IntentRow>(INTENT_LOCK_SQL, [candidate.platformIntentId])).rows[0];
  if (!intent) return { kind: "QUARANTINE", reason: "UNMATCHED", retryAt: null, matched: null };
  const matched: Matched = { scope: "PLATFORM", id: intent.id };
  const recipient = normalizeRecipientForHash(intent.recipient);
  if (!recipient || recipient.hash !== event.recipientHash) return { kind: "QUARANTINE", reason: "RECIPIENT_MISMATCH", retryAt: null, matched };

  const current: CommProjectionState = {
    status: intent.status,
    deliveryState: intent.deliveryState,
    acceptedAt: intent.acceptedAt,
    latestEventAt: intent.latestEventAt,
    latestEventType: intent.latestEventType,
  };
  const normalized = { eventType: event.eventType, bounceType: event.bounceType, occurredAt: event.occurredAt, isSimulator: event.isSimulator };
  const result = projectProviderEvent(current, normalized, { alreadyProjected: false });
  if (result.kind !== "APPLIED") {
    // Review I-1: the event is correlated to this intent and is about its own recipient, so its
    // address effect applies whatever the message's status (suppression is about the address, not the
    // message). The message itself is not reopened; a closed one records the late evidence.
    const lateEvidence = CLOSED_STATUSES.has(intent.status) ? await recordLateEvidence(client, intent, event) : false;
    const suppression = suppressionForEvent(normalized);
    const suppressionId = suppression
      ? await recordPlatformSuppression(client, { recipient, reason: suppression, sourceInboxId: event.id, platformIntentId: intent.id, eventType: event.eventType, bounceType: event.bounceType })
      : null;
    return { kind: "QUARANTINE", reason: "STATUS_CONFLICT", retryAt: null, matched, suppressionId, lateEvidence };
  }

  // Evidence of acceptance: acceptedAt is the event's send time (SES mail.timestamp) when known.
  const next = { ...result.state };
  if (result.acceptedNow && event.sentAt) next.acceptedAt = event.sentAt;
  const resolvedUnknown = intent.status === "UNKNOWN_ACCEPTANCE" && next.status === "SENT";
  if (via === "ATTEMPT_TAG" && (candidate.resultOutcome === "REJECTED" || candidate.resultOutcome === "TRANSIENT")) {
    // The service recorded "nothing was sent" but SES reports this attempt: the event is the evidence.
    logEvent("warn", "comm_projection_evidence_contradicts_attempt", { inboxId: event.id, attemptId: candidate.id, outcome: candidate.resultOutcome, eventType: event.eventType });
  }
  if (result.changed || result.acceptedNow) {
    const moved = next.status !== intent.status;
    await client.query(
      `update public."PlatformMessageIntent" set
         status = $2, "deliveryState" = $3, "acceptedAt" = $4, "latestEventAt" = $5, "latestEventType" = $6,
         "providerMessageId" = coalesce("providerMessageId", $7),
         "sealedPayload" = case when $2 = 'SENT' then null else "sealedPayload" end,
         "payloadConsumedAt" = case when $8::boolean then coalesce("payloadConsumedAt", clock_timestamp()) else "payloadConsumedAt" end,
         "needsManualDecision" = case when $8::boolean then false else "needsManualDecision" end,
         "updatedAt" = clock_timestamp()
       where id = $1`,
      [intent.id, next.status, next.deliveryState, next.acceptedAt, next.latestEventAt, next.latestEventType, event.providerMessageId, moved],
    );
  }
  let suppressionId: string | null = null;
  if (result.effects.suppression) {
    suppressionId = await recordPlatformSuppression(client, {
      recipient,
      reason: result.effects.suppression,
      sourceInboxId: event.id,
      platformIntentId: intent.id,
      eventType: event.eventType,
      bounceType: event.bounceType,
    });
  }
  return { kind: "APPLIED", status: event.isSimulator ? "IGNORED_SIMULATOR" : "PROJECTED", matched, suppressionId, resolvedUnknown, acceptedNow: result.acceptedNow };
}

type OutboxRow = IntentRow & { tenantId: string; creditReservationId: string | null; error: string | null };

const OUTBOX_LOCK_SQL = `select id, "tenantId", recipient, status, coalesce("deliveryState", 'NONE') as "deliveryState", "acceptedAt", "latestEventAt", "latestEventType",
    error, error as "errorCode", "creditReservationId"
  from public."CommunicationOutbox" where "tenantId" = $1 and id = $2 and dispatcher = 'COMM_SERVICE' for no key update`;

/** P2 WP-J: a tenant message's suppression is a WP-H tenant suppression (the address, not the message). */
async function suppressTenantRecipient(client: Queryable, row: OutboxRow, recipient: NonNullable<ReturnType<typeof normalizeRecipientForHash>>, reason: "HARD_BOUNCE" | "COMPLAINT", event: ProjectionInboxEvent) {
  const added = await addTenantSuppression(client, { tenantId: row.tenantId, recipient, reason, source: "PROVIDER_EVENT", sourceRef: event.id });
  // Owner decision Q3/Q4 (14 Dec 2026): a hard bounce or a spam complaint sets Do not Email on every lead
  // of the workspace with this address (system change, history source HARD_BOUNCE / COMPLAINT). In a
  // savepoint: the suppression above already refuses every send, so a failure here can't block it.
  await client.query("savepoint comm_dnc_flags");
  try {
    await setDoNotEmailForAddress(client, row.tenantId, recipient, { source: reason, actor: { kind: "SYSTEM" }, sourceRef: `provider-event:${event.id}` });
    await client.query("release savepoint comm_dnc_flags");
  } catch (error) {
    await client.query("rollback to savepoint comm_dnc_flags");
    logEvent("warn", "comm_dnc_flag_set_failed", { tenantId: row.tenantId, reason, errorClass: error instanceof Error ? error.name : "unknown", sqlState: (error as { code?: string })?.code ?? null });
  }
  return added.id ?? null;
}

/**
 * P2 WP-J: the tenant half of decide(). The attempt matched (tags / provider id) and agreed on
 * account, region and configuration set; here the set must also be the message workspace's OWN set
 * (WP-F eventSetOwnership against "CommunicationSesTenant".opaqueId), and the event must be about the
 * message's own recipient.
 */
async function decideTenant(client: Queryable, event: ProjectionInboxEvent, candidate: ProjectionAttemptCandidate): Promise<Decision> {
  if (!candidate.tenantId || !candidate.outboxId) return { kind: "QUARANTINE", reason: "UNMATCHED", retryAt: null, matched: null };
  // The writes below are tenant rows: scope this transaction to the message's workspace.
  await client.query("select set_config('app.tenant_id', $1, true)", [candidate.tenantId]);
  const row = (await client.query<OutboxRow>(OUTBOX_LOCK_SQL, [candidate.tenantId, candidate.outboxId])).rows[0];
  if (!row) return { kind: "QUARANTINE", reason: "UNMATCHED", retryAt: null, matched: null };
  const matched: Matched = { scope: "TENANT", id: row.id };
  const ses = (await client.query<{ opaqueId: string }>(
    `select "opaqueId" from public."CommunicationSesTenant" where "tenantId" = $1 and "awsAccountId" = $2 and region = $3`,
    [row.tenantId, event.providerAccount, event.providerRegion])).rows[0];
  if (eventSetOwnership(event.configurationSet, { scope: "TENANT", sesTenantOpaqueId: ses?.opaqueId ?? null }) !== "OWN_TENANT") {
    return { kind: "QUARANTINE", reason: "PROVIDER_CONTEXT_MISMATCH", retryAt: null, matched };
  }
  const recipient = normalizeRecipientForHash(row.recipient);
  if (!recipient || recipient.hash !== event.recipientHash) return { kind: "QUARANTINE", reason: "RECIPIENT_MISMATCH", retryAt: null, matched };
  const current: CommProjectionState = { status: row.status, deliveryState: row.deliveryState, acceptedAt: row.acceptedAt, latestEventAt: row.latestEventAt, latestEventType: row.latestEventType };
  const normalized = { eventType: event.eventType, bounceType: event.bounceType, occurredAt: event.occurredAt, isSimulator: event.isSimulator };
  const result = projectProviderEvent(current, normalized, { alreadyProjected: false });
  if (result.kind !== "APPLIED") {
    // Late evidence still suppresses (review I-1); a closed message records it without reopening.
    let lateEvidence = false;
    if (CLOSED_STATUSES.has(row.status)) {
      const asAccepted = projectProviderEvent({ ...current, status: "SENT" }, normalized, { alreadyProjected: false });
      if (asAccepted.kind === "APPLIED") {
        const answered = row.status === "EXPIRED" && row.error === "UNKNOWN_ACCEPTANCE_EXPIRED";
        const updated = await client.query(
          `update public."CommunicationOutbox" set "deliveryState" = $3, "latestEventAt" = $4, "latestEventType" = $5,
             "acceptedAt" = coalesce("acceptedAt", $6), "providerMessageId" = coalesce("providerMessageId", $7),
             "needsManualDecision" = case when $8::boolean then false else "needsManualDecision" end, "updatedAt" = clock_timestamp()
           where "tenantId" = $1 and id = $2 and status = $9`,
          [row.tenantId, row.id, asAccepted.state.deliveryState, asAccepted.state.latestEventAt, asAccepted.state.latestEventType,
            row.acceptedAt ?? event.sentAt ?? event.occurredAt, event.providerMessageId, answered, row.status]);
        lateEvidence = updated.rowCount === 1;
        // Review M-2: an expired UNKNOWN_ACCEPTANCE message kept its credits HELD. A provider event for it
        // proves SES accepted it, so the hold resolves as accepted (captured: the message is billable), in
        // this transaction, after the row lock (one lock order). A row expired from QUEUED was released
        // and is left to the daily reconciliation (RELEASED_BUT_ACCEPTED): the ledger is never rewritten.
        if (lateEvidence && answered) {
          await settleTenantCredits(client, { tenantId: row.tenantId, outboxId: row.id, creditReservationId: row.creditReservationId }, row.status, "SENT");
        }
      }
    }
    const suppression = suppressionForEvent(normalized);
    const suppressionId = suppression ? await suppressTenantRecipient(client, row, recipient, suppression, event) : null;
    // P2 WP-L: the matched event is part of the message's history (savepoint; never blocks the above).
    await projectTenantMessageEvent(client, timelineInput(row, event));
    return { kind: "QUARANTINE", reason: "STATUS_CONFLICT", retryAt: null, matched, suppressionId, lateEvidence };
  }
  const next = { ...result.state };
  if (result.acceptedNow && event.sentAt) next.acceptedAt = event.sentAt;
  const resolvedUnknown = row.status === "UNKNOWN_ACCEPTANCE" && next.status === "SENT";
  if (result.changed || result.acceptedNow) {
    const moved = next.status !== row.status;
    await client.query(
      `update public."CommunicationOutbox" set
         status = $3, "deliveryState" = $4, "acceptedAt" = $5, "latestEventAt" = $6, "latestEventType" = $7,
         "providerMessageId" = coalesce("providerMessageId", $8),
         "sentAt" = case when $9::boolean then coalesce("sentAt", $5) else "sentAt" end,
         "leaseExpiresAt" = case when $9::boolean then null else "leaseExpiresAt" end,
         error = case when $9::boolean then null else error end,
         "needsManualDecision" = case when $9::boolean then false else "needsManualDecision" end,
         "updatedAt" = clock_timestamp()
       where "tenantId" = $1 and id = $2`,
      [row.tenantId, row.id, next.status, next.deliveryState, next.acceptedAt, next.latestEventAt, next.latestEventType, event.providerMessageId, moved]);
    // The event proves acceptance: the reservation follows (capture, or resolve a hold as accepted).
    if (moved) await settleTenantCredits(client, { tenantId: row.tenantId, outboxId: row.id, creditReservationId: row.creditReservationId }, row.status, next.status);
  }
  const suppressionId = result.effects.suppression ? await suppressTenantRecipient(client, row, recipient, result.effects.suppression, event) : null;
  // P2 WP-L: timeline (history row, activity, sender notification, realtime) in a savepoint.
  await projectTenantMessageEvent(client, timelineInput(row, event));
  return { kind: "APPLIED", status: event.isSimulator ? "IGNORED_SIMULATOR" : "PROJECTED", matched, suppressionId, resolvedUnknown, acceptedNow: result.acceptedNow };
}

function timelineInput(row: OutboxRow, event: ProjectionInboxEvent) {
  return { tenantId: row.tenantId, outboxId: row.id, inboxId: event.id, eventType: event.eventType, bounceType: event.bounceType, occurredAt: event.occurredAt, isSimulator: event.isSimulator };
}

async function writeProjection(client: Queryable, inboxId: string, generation: number, decision: Decision) {
  const quarantine = decision.kind === "QUARANTINE";
  const written = await client.query(
    `update public."CommunicationEventProjection" set
       status = $2, attempts = attempts + 1, "leaseExpiresAt" = $3, "matchedScope" = $4, "matchedId" = $5, "lastErrorCode" = $6,
       "projectedAt" = case when $2 in ('PROJECTED', 'IGNORED_SIMULATOR') then clock_timestamp() else null end,
       "updatedAt" = clock_timestamp()
     where "inboxId" = $1 and attempts = $7`,
    [
      inboxId,
      quarantine ? "QUARANTINED" : decision.status,
      quarantine ? decision.retryAt : null,
      decision.matched?.scope ?? null,
      decision.matched?.id ?? null,
      quarantine ? decision.reason : null,
      generation,
    ],
  );
  if (written.rowCount !== 1) throw new Error("COMM_PROJECTION_FENCE_LOST");
}

async function beginLocked(client: PoolClient, inboxId: string): Promise<boolean> {
  await client.query("begin");
  // Transaction-local: an owner connection with no workspace scope (the platform audit writer
  // refuses a scoped client), and a bounded wait on the message row.
  await client.query(
    "select set_config('app.tenant_id', '', true), set_config('app.user_id', '', true), set_config('app.role_id', '', true), set_config('lock_timeout', '5s', true)",
  );
  const locked = await client.query<{ ok: boolean }>("select pg_try_advisory_xact_lock($1::int, hashtext($2)) as ok", [ADVISORY_LOCK_CLASS, inboxId]);
  return locked.rows[0]?.ok === true;
}

async function lockProjectionRow(client: PoolClient, inboxId: string) {
  await client.query(`insert into public."CommunicationEventProjection" ("inboxId") values ($1) on conflict ("inboxId") do nothing`, [inboxId]);
  return (await client.query<ProjectionRowState>(
    `select status, attempts, "leaseExpiresAt" from public."CommunicationEventProjection" where "inboxId" = $1 for update`,
    [inboxId],
  )).rows[0];
}

type InboxRaw = Omit<ProjectionInboxEvent, "sentAt"> & { sentAt: string | null };

async function projectOne(client: PoolClient, inboxId: string, now: Date, windowMs: number): Promise<Outcome> {
  let generation: number | null = null;
  try {
    if (!(await beginLocked(client, inboxId))) {
      await client.query("rollback");
      return "skipped";
    }
    const raw = (await client.query<InboxRaw>(INBOX_SQL, [inboxId])).rows[0];
    const row = raw ? await lockProjectionRow(client, inboxId) : undefined;
    if (!raw || !row || !isProjectionDue(row, now)) {
      await client.query("rollback");
      return "skipped";
    }
    generation = row.attempts;
    const event: ProjectionInboxEvent = { ...raw, sentAt: parseSentAt(raw.sentAt) };
    const decision = await decide(client, event, row.attempts + 1, now, windowMs);
    await writeProjection(client, inboxId, row.attempts, decision);
    assertCommitted(await client.query("commit"));

    if (decision.kind === "QUARANTINE") {
      logEvent("warn", "comm_projection_quarantined", {
        inboxId, reason: decision.reason, eventType: event.eventType, retrying: decision.retryAt !== null, simulator: event.isSimulator,
        ...(decision.matched ? { matchedId: decision.matched.id } : {}),
        ...(decision.lateEvidence ? { lateEvidenceRecorded: true } : {}),
      });
      if (decision.suppressionId) logEvent("info", decision.matched?.scope === "TENANT" ? "comm_projection_tenant_suppression" : "comm_projection_platform_suppression", { inboxId, suppressionId: decision.suppressionId, eventType: event.eventType, recipientDomain: event.recipientDomain, messageStatusConflict: true });
      return decision.retryAt ? "quarantineRetrying" : "quarantined";
    }
    if (decision.suppressionId) logEvent("info", decision.matched.scope === "TENANT" ? "comm_projection_tenant_suppression" : "comm_projection_platform_suppression", { inboxId, suppressionId: decision.suppressionId, eventType: event.eventType, recipientDomain: event.recipientDomain });
    if (decision.resolvedUnknown) logEvent("info", "comm_projection_unknown_acceptance_resolved", { inboxId, intentId: decision.matched.id, eventType: event.eventType });
    return decision.status === "IGNORED_SIMULATOR" ? "ignoredSimulator" : "projected";
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    return recordFailure(client, inboxId, generation, error, now);
  }
}

// After a rolled-back attempt: FAILED with a retry time (or terminal), fenced on the generation
// read under the lock, so a row another runner finished meanwhile is never overwritten.
async function recordFailure(client: PoolClient, inboxId: string, generation: number | null, error: unknown, now: Date): Promise<Outcome> {
  const code = projectionErrorCode(error);
  try {
    if (!(await beginLocked(client, inboxId))) {
      await client.query("rollback");
      return "skipped";
    }
    const row = await lockProjectionRow(client, inboxId);
    const finished = !row || row.status === "PROJECTED" || row.status === "IGNORED_SIMULATOR" || (row.status === "QUARANTINED" && row.leaseExpiresAt === null);
    if (finished || (generation !== null && row.attempts !== generation)) {
      await client.query("rollback");
      return "skipped";
    }
    const retryAt = failureRetryAt(row.attempts + 1, now);
    await client.query(
      `update public."CommunicationEventProjection" set status = 'FAILED', attempts = attempts + 1, "leaseExpiresAt" = $2,
         "lastErrorCode" = $3, "updatedAt" = clock_timestamp() where "inboxId" = $1 and attempts = $4`,
      [inboxId, retryAt, code, row.attempts],
    );
    assertCommitted(await client.query("commit"));
    logEvent(retryAt ? "warn" : "error", "comm_projection_failed", { inboxId, code, attempts: row.attempts + 1, retrying: retryAt !== null });
    return retryAt ? "failedRetrying" : "failedTerminal";
  } catch {
    await client.query("rollback").catch(() => undefined);
    throw new Error("COMM_PROJECTION_FAILURE_PERSIST_FAILED");
  }
}

/** WP-3P F5: the registered job's batch size and time budget (scripts/worker.ts; repeatMs 5 s in job-registry.ts). */
export const COMM_PROJECTION_JOB_LIMIT = COMM_PROJECTION_BATCH_MAX;
export const COMM_PROJECTION_JOB_TIME_BUDGET_MS = 4_500;
const COMM_PROJECTION_TIME_BUDGET_MAX_MS = 60_000;

/**
 * One bounded projection run (the recurring CRM job). Uses one owner-pool connection per batch, one
 * short transaction per inbox row. With `timeBudgetMs` (the registered job: COMM_PROJECTION_JOB_*),
 * batches are looped until drained or the budget is used (WP-3P F5). Safe to run on several workers
 * at once. Database errors are never returned or logged with values; only stable codes.
 */
export async function projectProviderEvents(options: ProjectProviderEventsOptions = {}): Promise<ProjectProviderEventsResult> {
  if (options.timeBudgetMs === undefined) return { ...(await projectProviderEventsBatch(options)), batches: 1 };
  const budget = options.timeBudgetMs;
  if (!Number.isInteger(budget) || budget < 1 || budget > COMM_PROJECTION_TIME_BUDGET_MAX_MS) throw new Error("COMM_PROJECTION_BUDGET_INVALID");
  const limit = options.limit ?? COMM_PROJECTION_BATCH_DEFAULT;
  const deadline = Date.now() + budget;
  const total: ProjectProviderEventsResult = { examined: 0, projected: 0, ignoredSimulator: 0, quarantined: 0, quarantineRetrying: 0, failedRetrying: 0, failedTerminal: 0, skipped: 0, batches: 0 };
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const batch = await projectProviderEventsBatch({
      ...options,
      // An explicit full sweep is for the first batch only; later batches use the high-water mark.
      fullSweep: total.batches === 0 ? options.fullSweep : undefined,
      maxDurationMs: Math.min(options.maxDurationMs ?? remaining, remaining),
    });
    total.batches! += 1;
    for (const key of Object.keys(batch) as Array<keyof ProjectProviderEventsResult>) if (key !== "batches") total[key] = (total[key] ?? 0) + (batch[key] ?? 0);
    // Drained (a short batch), or nothing this runner could take (all locked elsewhere / no longer due).
    if (batch.examined < limit || batch.skipped === batch.examined) break;
  }
  return total;
}

/** One batch: discovery of at most `limit` rows, then one transaction per row (bounded by maxDurationMs). */
async function projectProviderEventsBatch(options: ProjectProviderEventsOptions): Promise<ProjectProviderEventsResult> {
  const limit = options.limit ?? COMM_PROJECTION_BATCH_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > COMM_PROJECTION_BATCH_MAX) throw new Error("COMM_PROJECTION_BATCH_INVALID");
  const windowMs = options.unmatchedWindowMs ?? COMM_UNMATCHED_WINDOW_MS_DEFAULT;
  if (!Number.isFinite(windowMs) || windowMs < 0) throw new Error("COMM_PROJECTION_WINDOW_INVALID");
  const clock = options.clock ?? (() => new Date());
  const maxDurationMs = options.maxDurationMs ?? 20_000;
  const lagSeconds = options.discoveryLagSeconds ?? COMM_PROJECTION_DISCOVERY_LAG_SECONDS;
  if (!Number.isInteger(lagSeconds) || lagSeconds < 0 || lagSeconds > 7 * 86_400) throw new Error("COMM_PROJECTION_LAG_INVALID");
  const result: ProjectProviderEventsResult = { examined: 0, projected: 0, ignoredSimulator: 0, quarantined: 0, quarantineRetrying: 0, failedRetrying: 0, failedTerminal: 0, skipped: 0 };
  const client = await (options.connect ?? (() => getPool().connect()))();
  let broken = false;
  try {
    const startedAt = Date.now();
    let ids: string[];
    try {
      // Retries get at most a quarter of the batch so new events are never starved, and vice versa.
      const retries = (await client.query<{ id: string }>(DISCOVER_RETRIES_SQL, [clock(), Math.max(1, Math.floor(limit / 4))])).rows.map(r => r.id);
      let fresh: string[] = [];
      if (retries.length < limit) {
        const sweep = options.fullSweep ?? Date.now() - lastFullSweepAt >= COMM_PROJECTION_FULL_SWEEP_INTERVAL_MS;
        fresh = sweep
          ? (await client.query<{ id: string }>(DISCOVER_NEW_FULL_SQL, [limit - retries.length])).rows.map(r => r.id)
          : await discoverFromMark(client, limit - retries.length, lagSeconds);
        if (sweep) lastFullSweepAt = Date.now();
      }
      ids = [...new Set([...fresh, ...retries])];
    } catch {
      throw new Error("COMM_PROJECTION_DISCOVERY_FAILED");
    }
    for (const id of ids) {
      if (Date.now() - startedAt > maxDurationMs) break;
      result.examined++;
      try {
        result[await projectOne(client, id, clock(), windowMs)]++;
      } catch (error) {
        broken = true;
        throw error;
      }
    }
    return result;
  } finally {
    client.release(broken || undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Admin read: events left for review (QUARANTINED and terminal FAILED). Platform admins only;
// the route checks. Keyset on (updatedAt, inboxId), newest first. Codes and ids only.
// ---------------------------------------------------------------------------------------------
export type QuarantinedProviderEvent = {
  inboxId: string;
  status: "QUARANTINED" | "FAILED";
  reason: string | null;
  retrying: boolean;
  nextAttemptAt: string | null;
  attempts: number;
  matchedScope: "TENANT" | "PLATFORM" | null;
  matchedId: string | null;
  eventType: string;
  bounceType: string | null;
  occurredAt: string;
  receivedAt: string;
  providerMessageId: string;
  configurationSet: string | null;
  recipientDomain: string;
  isSimulator: boolean;
  updatedAt: string;
};

export async function listQuarantinedProviderEvents(input: { limit?: number; before?: { updatedAt: string; inboxId: string }; includeRetrying?: boolean } = {}, client?: Queryable): Promise<QuarantinedProviderEvent[]> {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50) || 50, 1), 100);
  const values: unknown[] = [];
  const clauses = [input.includeRetrying ? `p.status in ('QUARANTINED', 'FAILED')` : `((p.status = 'QUARANTINED' and p."leaseExpiresAt" is null) or (p.status = 'FAILED' and p."leaseExpiresAt" is null))`];
  if (input.before) {
    values.push(input.before.updatedAt, input.before.inboxId);
    clauses.push(`(p."updatedAt", p."inboxId") < ($1::timestamptz, $2)`);
  }
  values.push(limit);
  const rows = await queryAsSystem<Omit<QuarantinedProviderEvent, "retrying" | "nextAttemptAt" | "occurredAt" | "receivedAt" | "updatedAt" | "reason"> & {
    lastErrorCode: string | null; leaseExpiresAt: Date | null; occurredAt: Date; receivedAt: Date; updatedAt: Date;
  }>(
    `select p."inboxId", p.status, p."lastErrorCode", p."leaseExpiresAt", p.attempts, p."matchedScope", p."matchedId", p."updatedAt",
            i."eventType", i."bounceType", i."occurredAt", i."receivedAt", i."providerMessageId", i."configurationSet", i."recipientDomain", i."isSimulator"
       from public."CommunicationEventProjection" p join comm.provider_event_inbox i on i.id = p."inboxId"
      where ${clauses.join(" and ")}
      order by p."updatedAt" desc, p."inboxId" desc limit $${values.length}`,
    values,
    client,
  );
  return rows.map(row => ({
    inboxId: row.inboxId,
    status: row.status,
    reason: row.lastErrorCode,
    retrying: row.leaseExpiresAt !== null,
    nextAttemptAt: row.leaseExpiresAt ? row.leaseExpiresAt.toISOString() : null,
    attempts: row.attempts,
    matchedScope: row.matchedScope,
    matchedId: row.matchedId,
    eventType: row.eventType,
    bounceType: row.bounceType,
    occurredAt: row.occurredAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    providerMessageId: row.providerMessageId,
    configurationSet: row.configurationSet,
    recipientDomain: row.recipientDomain,
    isSimulator: row.isSimulator,
    updatedAt: row.updatedAt.toISOString(),
  }));
}
