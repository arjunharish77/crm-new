import { z } from "zod";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { canTransition, COMM_MESSAGE_STATUSES, type CommMessageStatus } from "@/lib/server/comm-message-state";
import { COMM_LEASE_SECONDS } from "@/lib/server/comm-operation-support";
import { lockPlatformRow, writeRow, type RowPatch } from "@/lib/server/comm-rows";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import {
  PlatformCommConsoleError,
  reasonSchema,
  rowIdSchema,
  type ConsoleActor,
  type ConsoleRequestContext,
  type PlatformIntentListRow,
} from "@/lib/server/platform-comm-console";

// Communications P1-4.7 (p1-4 Task P1-4.7; p1-2 Tasks 2.5/2.6; review I-1/M-5): the Super Admin's
// manual decision on a platform intent flagged `needsManualDecision`. There is no "resend" action,
// here or anywhere: a message the provider may have accepted is never sent again automatically.
//
//   TREAT_AS_SENT    UNKNOWN_ACCEPTANCE -> SENT (acceptedAt = decision time, errorCode
//                    MANUAL_TREATED_AS_SENT). The provider probably took it. Never resent.
//   TREAT_AS_FAILED  UNKNOWN_ACCEPTANCE -> FAILED (errorCode MANUAL_TREATED_AS_FAILED). Terminal:
//                    nothing re-queues it; the person asks again (a new intent) if needed. Refused
//                    while the service has RECORDED an ACCEPTED result for the message (the reconcile
//                    job applies it; failing it would contradict the evidence).
//   CLEAR_FLAG       SENT or EXPIRED rows flagged by late/contradicting evidence: status unchanged.
//
// Rules: the transition goes through the WP-4 state model (canTransition) and the WP-5 compare-and-
// swap writer (comm-rows.ts writeRow, which clears the sealed payload for every terminal status as the
// 0171 payload check requires), under the row lock, in withPlatformAdminTransaction, with the
// PlatformAuditLog row on the same transaction (a failed audit rolls the decision back). Each request
// carries the status and the evidence version the admin saw; any change since (row or attempt
// evidence) answers INTENT_CHANGED. Refused: unflagged rows, rows whose open attempt may still be
// inside its claim lease, tenant rows (P2). Addresses are never read here.

export const MANUAL_DECISION_ACTIONS = ["TREAT_AS_SENT", "TREAT_AS_FAILED", "CLEAR_FLAG"] as const;
export type ManualDecisionAction = (typeof MANUAL_DECISION_ACTIONS)[number];

export const MANUAL_SENT_ERROR_CODE = "MANUAL_TREATED_AS_SENT";
export const MANUAL_FAILED_ERROR_CODE = "MANUAL_TREATED_AS_FAILED";

const AUDIT_ACTION: Record<ManualDecisionAction, string> = {
  TREAT_AS_SENT: "PLATFORM_EMAIL_INTENT_TREATED_AS_SENT",
  TREAT_AS_FAILED: "PLATFORM_EMAIL_INTENT_TREATED_AS_FAILED",
  CLEAR_FLAG: "PLATFORM_EMAIL_INTENT_FLAG_CLEARED",
};

export const manualDecisionSchema = z.object({
  intentId: rowIdSchema,
  /** Tenant rows (CommunicationOutbox) get their manual decision in P2; refused here. */
  scope: z.enum(["PLATFORM", "TENANT"]).default("PLATFORM"),
  action: z.enum(MANUAL_DECISION_ACTIONS),
  /** What the admin saw: a change since answers INTENT_CHANGED. */
  expectedStatus: z.enum(COMM_MESSAGE_STATUSES),
  expectedVersion: z.string().regex(/^[a-f0-9]{32}$/),
  /** Typed confirmation: must equal `action` exactly. */
  confirmation: z.string().max(40),
  reason: reasonSchema,
}).strict();

export type ManualDecisionInput = z.infer<typeof manualDecisionSchema>;

// ---------------------------------------------------------------------------------------------
// Evidence summary (attempts, results, latest event) and the version token
// ---------------------------------------------------------------------------------------------
export type ManualDecisionEvidence = {
  /** md5 over the row fields a decision depends on plus the attempt/result counts. */
  version: string;
  attempts: number;
  /** Attempts with no comm.attempt_result: the provider may have received the request. */
  openAttempts: number;
  results: { ACCEPTED: number; REJECTED: number; TRANSIENT: number; UNKNOWN_ACCEPTANCE: number };
  latestAttemptAt: string | null;
  latestResult: { outcome: string; errorCode: string | null; finishedAt: string } | null;
  latestEvent: { type: string; at: string } | null;
  deliveryState: string;
  hasProviderMessageId: boolean;
  /** An open attempt started less than one claim lease ago (or the row holds a live lease). */
  attemptInLiveLease: boolean;
  allowedActions: ManualDecisionAction[];
};

type EvidenceRow = {
  id: string;
  status: CommMessageStatus;
  errorCode: string | null;
  needsManualDecision: boolean;
  deliveryState: string;
  latestEventType: string | null;
  latestEventAt: Date | null;
  hasProviderMessageId: boolean;
  attempts: number;
  openAttempts: number;
  accepted: number;
  rejected: number;
  transient: number;
  unknown: number;
  latestAttemptAt: Date | null;
  latestOutcome: string | null;
  latestErrorCode: string | null;
  latestFinishedAt: Date | null;
  liveLease: boolean;
  version: string;
};

const utc = (column: string) => `coalesce(to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '-')`;

/**
 * One statement for any number of intents. Never selects the recipient, the sealed payload or a
 * provider message id (only whether one exists). The live-lease test uses the later of the
 * service's startedAt and the database's recordedAt, so a skewed service clock refuses longer, never
 * shorter.
 */
const EVIDENCE_SQL = `
  select i.id, i.status, i."errorCode", i."needsManualDecision", i."deliveryState", i."latestEventType", i."latestEventAt",
         (i."providerMessageId" is not null) as "hasProviderMessageId",
         coalesce(e.attempts, 0) as attempts, coalesce(e.open, 0) as "openAttempts",
         coalesce(e.accepted, 0) as accepted, coalesce(e.rejected, 0) as rejected,
         coalesce(e.transient, 0) as transient, coalesce(e.unknown, 0) as unknown,
         e."latestAttemptAt", lr.outcome as "latestOutcome", lr."errorCode" as "latestErrorCode", lr."finishedAt" as "latestFinishedAt",
         ((i.status = 'SENDING' and i."leaseExpiresAt" > clock_timestamp()) or coalesce(e.live, 0) > 0) as "liveLease",
         md5(concat_ws('|', i.status, i."needsManualDecision"::text, i."claimGeneration"::text, i.attempts::text,
           coalesce(i."errorCode", '-'), i."deliveryState", coalesce(i."latestEventType", '-'), ${utc(`i."latestEventAt"`)},
           ${utc(`i."acceptedAt"`)}, ${utc(`i."updatedAt"`)}, coalesce(e.attempts, 0)::text, coalesce(e.results, 0)::text)) as version
    from "PlatformMessageIntent" i
    left join lateral (
      select count(*)::int as attempts,
             count(r.id)::int as results,
             (count(*) filter (where r.id is null))::int as open,
             (count(*) filter (where r.outcome = 'ACCEPTED'))::int as accepted,
             (count(*) filter (where r.outcome = 'REJECTED'))::int as rejected,
             (count(*) filter (where r.outcome = 'TRANSIENT'))::int as transient,
             (count(*) filter (where r.outcome = 'UNKNOWN_ACCEPTANCE'))::int as unknown,
             (count(*) filter (where r.id is null
                and greatest(a."startedAt", a."recordedAt") + make_interval(secs => $2::int) > clock_timestamp()))::int as live,
             max(a."startedAt") as "latestAttemptAt"
        from comm.attempt a left join comm.attempt_result r on r."attemptId" = a.id
       where a."platformIntentId" = i.id
    ) e on true
    left join lateral (
      select r.outcome, r."errorCode", r."finishedAt"
        from comm.attempt a join comm.attempt_result r on r."attemptId" = a.id
       where a."platformIntentId" = i.id
       order by r."finishedAt" desc, r.id desc
       limit 1
    ) lr on true
   where i.id = any($1::text[])`;

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

/** What the console may offer for this row now (the server rechecks everything under the lock). */
export function allowedManualActions(row: Pick<EvidenceRow, "status" | "needsManualDecision" | "liveLease" | "accepted">): ManualDecisionAction[] {
  if (!row.needsManualDecision || row.liveLease) return [];
  if (row.status === "UNKNOWN_ACCEPTANCE") return row.accepted > 0 ? ["TREAT_AS_SENT"] : ["TREAT_AS_SENT", "TREAT_AS_FAILED"];
  if (row.status === "SENT" || row.status === "EXPIRED") return ["CLEAR_FLAG"];
  return [];
}

function toEvidence(row: EvidenceRow): ManualDecisionEvidence {
  return {
    version: row.version,
    attempts: Number(row.attempts),
    openAttempts: Number(row.openAttempts),
    results: { ACCEPTED: Number(row.accepted), REJECTED: Number(row.rejected), TRANSIENT: Number(row.transient), UNKNOWN_ACCEPTANCE: Number(row.unknown) },
    latestAttemptAt: iso(row.latestAttemptAt),
    latestResult: row.latestOutcome ? { outcome: row.latestOutcome, errorCode: row.latestErrorCode, finishedAt: iso(row.latestFinishedAt)! } : null,
    latestEvent: row.latestEventType && row.latestEventAt ? { type: row.latestEventType, at: iso(row.latestEventAt)! } : null,
    deliveryState: row.deliveryState,
    hasProviderMessageId: row.hasProviderMessageId === true,
    attemptInLiveLease: row.liveLease === true,
    allowedActions: allowedManualActions({ ...row, accepted: Number(row.accepted) }),
  };
}

async function readEvidenceRows(ids: string[], client?: Queryable): Promise<Map<string, EvidenceRow>> {
  if (ids.length === 0) return new Map();
  const rows = await queryAsSystem<EvidenceRow>(EVIDENCE_SQL, [ids, COMM_LEASE_SECONDS], client);
  return new Map(rows.filter(row => typeof row?.version === "string" && /^[a-f0-9]{32}$/.test(row.version)).map(row => [row.id, row]));
}

export async function readManualDecisionEvidence(ids: string[], client?: Queryable): Promise<Map<string, ManualDecisionEvidence>> {
  const rows = await readEvidenceRows(ids, client);
  return new Map([...rows].map(([id, row]) => [id, toEvidence(row)]));
}

export type PlatformIntentListRowWithDecision = PlatformIntentListRow & { manualDecision: ManualDecisionEvidence | null };

/** Adds the evidence summary to the flagged rows of a list page (one extra statement, flagged rows only). */
export async function attachManualDecisionEvidence(rows: PlatformIntentListRow[], client?: Queryable): Promise<PlatformIntentListRowWithDecision[]> {
  const flagged = rows.filter(row => row.needsManualDecision).map(row => row.id);
  const evidence = await readManualDecisionEvidence(flagged, client);
  return rows.map(row => ({ ...row, manualDecision: row.needsManualDecision ? evidence.get(row.id) ?? null : null }));
}

// ---------------------------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------------------------
function decisionPatch(action: ManualDecisionAction, status: CommMessageStatus): RowPatch {
  if (action === "CLEAR_FLAG") {
    if (status !== "SENT" && status !== "EXPIRED") throw new PlatformCommConsoleError("STATUS_NOT_RESOLVABLE");
    return { status, needsManualDecision: false };
  }
  const target: CommMessageStatus = action === "TREAT_AS_SENT" ? "SENT" : "FAILED";
  // Only a message nobody holds and nothing settled: SENDING belongs to a claim, terminal rows have no edge.
  if (status !== "UNKNOWN_ACCEPTANCE" || !canTransition(status, target)) throw new PlatformCommConsoleError("STATUS_NOT_RESOLVABLE");
  return target === "SENT"
    ? { status: "SENT", clearLease: true, clearPayload: true, accept: { providerMessageId: null }, errorCode: MANUAL_SENT_ERROR_CODE, needsManualDecision: false }
    : { status: "FAILED", clearLease: true, clearPayload: true, errorCode: MANUAL_FAILED_ERROR_CODE, needsManualDecision: false };
}

export type ManualDecisionResult = { intentId: string; action: ManualDecisionAction; status: CommMessageStatus; needsManualDecision: false };

export async function resolvePlatformManualDecision(actor: ConsoleActor, input: ManualDecisionInput, ctx: ConsoleRequestContext = {}): Promise<ManualDecisionResult> {
  if (input.scope !== "PLATFORM") throw new PlatformCommConsoleError("TENANT_SCOPE_NOT_SUPPORTED");
  if (input.confirmation.trim() !== input.action) throw new PlatformCommConsoleError("CONFIRMATION_MISMATCH");
  return withPlatformAdminTransaction(actor, {}, async tx => {
    // Waits for a claim/outcome/projection transaction holding the row, then sees its result.
    const row = await lockPlatformRow(tx, input.intentId, { skipLocked: false });
    if (!row) {
      const tenantRow = await tx.query(`select 1 from "CommunicationOutbox" where id = $1 limit 1`, [input.intentId]);
      throw new PlatformCommConsoleError(tenantRow.rowCount ? "TENANT_SCOPE_NOT_SUPPORTED" : "INTENT_NOT_FOUND");
    }
    const evidence = (await readEvidenceRows([row.id], tx)).get(row.id);
    if (!evidence || row.status !== input.expectedStatus || evidence.version !== input.expectedVersion) throw new PlatformCommConsoleError("INTENT_CHANGED");
    if (!row.needsManualDecision) throw new PlatformCommConsoleError("NOT_FLAGGED");
    if (evidence.liveLease) throw new PlatformCommConsoleError("ATTEMPT_IN_PROGRESS");
    const patch = decisionPatch(input.action, row.status);
    if (input.action === "TREAT_AS_FAILED" && Number(evidence.accepted) > 0) throw new PlatformCommConsoleError("ACCEPTANCE_EVIDENCE_EXISTS");
    const written = await writeRow(tx, row, patch);
    if (!written) throw new PlatformCommConsoleError("INTENT_CHANGED");
    const summary = toEvidence(evidence);
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: actor.id },
      channel: "HTTP",
      requestId: ctx.requestId ?? null,
      sourceIp: ctx.sourceIp ?? null,
      action: AUDIT_ACTION[input.action],
      target: { type: "PLATFORM_MESSAGE_INTENT", id: row.id },
      reason: input.reason,
      before: { status: row.status, needsManualDecision: true, errorCode: evidence.errorCode },
      after: { status: written.status, needsManualDecision: false, errorCode: patch.errorCode === undefined ? evidence.errorCode : patch.errorCode },
      metadata: {
        decision: input.action,
        purpose: row.purpose,
        category: row.category,
        route: row.route,
        attempts: summary.attempts,
        openAttempts: summary.openAttempts,
        results: summary.results,
        latestResult: summary.latestResult ? { outcome: summary.latestResult.outcome, errorCode: summary.latestResult.errorCode } : null,
        latestEventType: summary.latestEvent?.type ?? null,
        deliveryState: summary.deliveryState,
        hasProviderMessageId: summary.hasProviderMessageId,
        version: input.expectedVersion,
      },
    });
    return { intentId: row.id, action: input.action, status: written.status, needsManualDecision: false };
  });
}
