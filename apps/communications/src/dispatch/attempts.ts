import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { CommAttemptOutcome } from "../../../../packages/communication-contracts/src/index";
import { isAttemptFenceError } from "./attempt-fence";
import type { AttemptResultRow, AttemptRow, AttemptStore, OutcomeReportBody, ProviderScope } from "./types";

// comm.attempt / comm.attempt_result (migration 0172) through the comm_service pool. Both tables are
// append-only (FORCE RLS, no UPDATE/DELETE policy, ENABLE ALWAYS triggers), so the service only
// SELECTs and INSERTs. Each insert is its own autocommit statement: the provider call is never
// inside a SQL transaction (p1-2 Task P1-2.7).
//
// attemptNumber is the claim's attemptHint (clamped to 1..100). The unique key
// (claimId, claimGeneration, attemptNumber) therefore allows at most ONE attempt per claim
// generation: a second worker that picks up the same claim gets 23505 and must not send.
//
// Review M-3 (migration 0183): the insert is also refused (P0001 COMM_ATTEMPT_FENCE) unless the
// message is SENDING under exactly this claim id and generation with a lease the database clock has
// not passed. That is "CLAIM_LOST": a newer claim owns the message. Nothing was written, so the
// pipeline must not send, must not report anything (no UNKNOWN_ACCEPTANCE can arise) and drops the job.

/** Random id matching 0172's `^[A-Za-z0-9_-]{16,64}$` (24 chars, 144 bits). */
export function newCommId(): string {
  return randomBytes(18).toString("base64url");
}

export function attemptNumberFor(attemptHint: number): number {
  return Math.min(100, Math.max(1, Math.floor(attemptHint)));
}

const UNIQUE_VIOLATION = "23505";

function isUnique(error: unknown): boolean {
  return (error as { code?: string })?.code === UNIQUE_VIOLATION;
}

export function createPgAttemptStore(pool: Pick<Pool, "query">): AttemptStore {
  return {
    async findByClaim(claimId, generation) {
      const result = await pool.query<{
        id: string;
        claimId: string;
        claimGeneration: number;
        outcome: CommAttemptOutcome | null;
        providerMessageId: string | null;
        errorCode: string | null;
        retryAfterSeconds: number | null;
      }>(
        `select a.id, a."claimId", a."claimGeneration", r.outcome, r."providerMessageId", r."errorCode", r."retryAfterSeconds"
         from comm.attempt a left join comm.attempt_result r on r."attemptId" = a.id
         where a."claimId" = $1 and a."claimGeneration" = $2
         order by a."attemptNumber"`,
        [claimId, generation],
      );
      return result.rows.map(row => ({
        attemptId: row.id,
        claimId: row.claimId,
        claimGeneration: row.claimGeneration,
        result: row.outcome
          ? { outcome: row.outcome, providerMessageId: row.providerMessageId, errorCode: row.errorCode, retryAfterSeconds: row.retryAfterSeconds }
          : null,
      }));
    },

    async insertAttempt(row: AttemptRow, scope: ProviderScope) {
      try {
        await pool.query(
          `insert into comm.attempt (id, scope, "tenantId", "outboxId", "platformIntentId", "claimId", "claimGeneration", "attemptNumber",
             provider, "providerAccount", "providerRegion", "configurationSet", "correlationId", "startedAt")
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [
            row.id,
            row.scope,
            row.scope === "TENANT" ? row.tenantId : null,
            row.scope === "TENANT" ? row.targetId : null,
            row.scope === "PLATFORM" ? row.targetId : null,
            row.claimId,
            row.claimGeneration,
            row.attemptNumber,
            scope.provider,
            scope.account,
            scope.region,
            row.configurationSet,
            row.correlationId,
            row.startedAt,
          ],
        );
        return "INSERTED";
      } catch (error) {
        if (isUnique(error)) return "DUPLICATE";
        if (isAttemptFenceError(error)) return "CLAIM_LOST";
        throw error;
      }
    },

    async insertResult(row: AttemptResultRow) {
      try {
        await pool.query(
          `insert into comm.attempt_result (id, "attemptId", outcome, "providerMessageId", "errorCode", "retryAfterSeconds", "finishedAt")
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [row.id, row.attemptId, row.outcome, row.providerMessageId, row.errorCode, row.retryAfterSeconds, row.finishedAt],
        );
        return "INSERTED";
      } catch (error) {
        if (isUnique(error)) return "DUPLICATE";
        throw error;
      }
    },

    async recentResults(since: Date, limit: number) {
      const result = await pool.query<{
        claimId: string;
        claimGeneration: number;
        attemptId: string;
        outcome: OutcomeReportBody["outcome"];
        providerMessageId: string | null;
        errorCode: string | null;
        retryAfterSeconds: number | null;
      }>(
        `select a."claimId", a."claimGeneration", r."attemptId", r.outcome, r."providerMessageId", r."errorCode", r."retryAfterSeconds"
         from comm.attempt_result r join comm.attempt a on a.id = r."attemptId"
         where r."recordedAt" >= $1
         order by r."recordedAt", r.id
         limit $2`,
        [since, Math.max(1, Math.min(limit, 1_000))],
      );
      return result.rows.map(row => ({
        claimId: row.claimId,
        generation: row.claimGeneration,
        attemptId: row.attemptId,
        outcome: row.outcome,
        ...(row.providerMessageId ? { providerMessageId: row.providerMessageId } : {}),
        ...(row.errorCode ? { errorCode: row.errorCode } : {}),
        ...(row.retryAfterSeconds !== null ? { retryAfterSeconds: row.retryAfterSeconds } : {}),
      }));
    },
  };
}
