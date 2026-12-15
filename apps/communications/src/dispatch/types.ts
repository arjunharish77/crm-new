import type {
  ClaimedMessage,
  ClaimedTenant,
  PayloadHeaders,
  CommAttemptOutcome,
  CommReleaseReason,
  CommClaimableWorkload,
  OutcomeReport,
} from "../../../../packages/communication-contracts/src/index";

// Interfaces between the dispatcher (WP-6) and the parts other work packages build:
//   - CrmOperations: the CRM's signed private operations (claim / eligibility / payload / outcome /
//     release).
//     The CRM side is WP-5; the signed HTTP client is WP-3. Shapes follow the contract envelopes.
//   - DispatchSender: one provider send. The SES adapter is WP-7 (`SesAdapter.send`).
//   - AttemptStore: the append-only comm.attempt / comm.attempt_result rows (attempts.ts implements
//     it on the comm_service pool).

export type ClaimedWork = ClaimedMessage;
export type OutcomeReportBody = Omit<OutcomeReport, "contractVersion">;

/** Thrown by CrmOperations implementations. `retryable` false = a 4xx-style refusal (do not retry). */
export class CrmOperationError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly status: number | null;

  constructor(code: string, options: { retryable: boolean; status?: number | null }) {
    super(code);
    this.name = "CrmOperationError";
    this.code = code;
    this.retryable = options.retryable;
    this.status = options.status ?? null;
  }
}

export interface CrmOperations {
  claim(request: { workload: CommClaimableWorkload; batchSize: number }): Promise<readonly ClaimedWork[]>;
  eligibility(request: { claimId: string; generation: number }): Promise<{ ok: true } | { ok: false; errorCode: string }>;
  /** P2 WP-J: a tenant payload (the WP-K snapshot) also carries the snapshotted header values. */
  payload(request: { claimId: string; generation: number }): Promise<{ subject: string; html: string; text: string; headers?: PayloadHeaders }>;
  reportOutcome(report: OutcomeReportBody): Promise<void>;
  /**
   * Hands a claim back (re-queued at once, budget unspent). Only for a job that stopped BEFORE writing
   * its comm.attempt row; the CRM refuses it once an attempt exists. Best effort: on any failure the
   * caller logs and lets the lease expire.
   */
  releaseClaim(request: { claimId: string; generation: number; reason: CommReleaseReason }): Promise<{ released: boolean; status: string }>;
}

export type DispatchSendRequest = Readonly<{
  scope: "PLATFORM" | "TENANT";
  /** PLATFORM: auth → AUTHENTICATION, otherwise SYSTEM (P1 platform mail). TENANT: the workload's tenant category. */
  category: "AUTHENTICATION" | "SYSTEM" | "TRANSACTIONAL" | "BUSINESS_COMMUNICATION" | "MARKETING";
  workload: CommClaimableWorkload;
  intentRef: string;
  attemptId: string;
  correlationId: string;
  to: string;
  from: string;
  replyTo?: string;
  configurationSet: string;
  subject: string;
  text: string;
  html?: string;
  /**
   * P2 WP-J, TENANT only: the claim's workspace binding (never a caller's), the From display name and
   * the RFC 8058 header pair from the snapshot.
   */
  tenant?: Readonly<{ binding: ClaimedTenant; fromName?: string; listUnsubscribe?: string; listUnsubscribePost?: string }>;
}>;

export type DispatchSendResult = Readonly<{
  outcome: CommAttemptOutcome;
  providerMessageId?: string;
  errorCode?: string;
  retryAfterSeconds?: number;
  /** false only when the adapter proves nothing was transmitted. */
  networkCallMade: boolean;
}>;

/** One provider call. Must classify its own failures; a throw is treated as UNKNOWN_ACCEPTANCE. */
export interface DispatchSender {
  send(request: DispatchSendRequest): Promise<DispatchSendResult>;
}

export type ProviderScope = Readonly<{ provider: "SES"; account: string; region: string }>;

export type AttemptRow = Readonly<{
  id: string;
  scope: "PLATFORM" | "TENANT";
  /** Opaque intentRef from the claim: platform intent id (PLATFORM) or outbox id (TENANT). */
  targetId: string;
  tenantId: string | null;
  claimId: string;
  claimGeneration: number;
  attemptNumber: number;
  configurationSet: string;
  correlationId: string;
  startedAt: Date;
}>;

export type AttemptResultRow = Readonly<{
  id: string;
  attemptId: string;
  outcome: CommAttemptOutcome;
  providerMessageId: string | null;
  errorCode: string | null;
  retryAfterSeconds: number | null;
  finishedAt: Date;
}>;

export type ExistingAttempt = Readonly<{
  attemptId: string;
  claimId: string;
  claimGeneration: number;
  result: Omit<AttemptResultRow, "id" | "finishedAt" | "attemptId"> | null;
}>;

export interface AttemptStore {
  findByClaim(claimId: string, generation: number): Promise<ExistingAttempt[]>;
  /**
   * Resolves "DUPLICATE" when (claimId, generation, attemptNumber) already exists (23505), and
   * "CLAIM_LOST" when the database claim fence (0183, P0001 COMM_ATTEMPT_FENCE) refused the row
   * because the claim is no longer the message's current lease. Neither wrote a row.
   */
  insertAttempt(row: AttemptRow, scope: ProviderScope): Promise<"INSERTED" | "DUPLICATE" | "CLAIM_LOST">;
  /** Resolves "DUPLICATE" when the attempt already has a result. */
  insertResult(row: AttemptResultRow): Promise<"INSERTED" | "DUPLICATE">;
  /** Results recorded since `since` (for the restart re-report sweep), oldest first. */
  recentResults(since: Date, limit: number): Promise<OutcomeReportBody[]>;
}

/** Latency observations for health and the performance harness. */
export interface DispatchMetrics {
  observe(name: "queue_wait" | "processing" | "provider_call" | "job_total" | "limiter_wait", workload: CommClaimableWorkload, ms: number): void;
  count(name: string, workload: CommClaimableWorkload): void;
}

export const noopMetrics: DispatchMetrics = { observe() {}, count() {} };
