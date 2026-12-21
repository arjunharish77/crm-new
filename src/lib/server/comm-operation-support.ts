// Communications P1 WP-5 (p1-2 Tasks P1-2.3 to P1-2.6): shared pieces of the CRM operations the
// communications service calls (claim, eligibility, payload, outcome) and the CRM jobs (expiry,
// reconcile). Routes come later (WP-3's signed wrapper, src/lib/server/comm-internal-route.ts); this
// file only holds settings, error codes, claim ids, the owner and tenant transactions, the attempt
// evidence reader and the pure helpers (fair interleaving, backoff).
//
// Two row scopes, never mixed:
//   PLATFORM  public."PlatformMessageIntent" (auth/system mail, platform scope; no tenant). Row
//             security is enabled with no policy, so it is used only through the CRM owner path
//             (getPool(), the DATABASE_URL login) in short, fixed-purpose transactions, like the A03
//             bridge in platform-alert-outbox.ts. Never through the restricted tenant pool.
//   TENANT    public."CommunicationOutbox" rows with dispatcher = 'COMM_SERVICE'. DARK IN P1: every
//             tenant path is behind COMM_TENANT_DISPATCH_ENABLED (default off). Nothing in WP-5 writes
//             a COMM_SERVICE row; the B10 `dispatcher = 'LEGACY'` filter must land (after the owner's
//             P0 commit) and P2 must add the remaining tenant eligibility (entitlements, approval,
//             sender ownership, credits, tenant SES configuration sets) before that flag may be set.
//
// Settings are read from an explicit env record (readCommOperationSettings) so tests can pass their
// own. They are NOT yet in deploy/vps/.env.example (that file is outside this slice): the
// coordinator adds COMM_TENANT_DISPATCH_ENABLED, COMM_TENANT_CONFIGURATION_SET,
// COMM_UNKNOWN_MANUAL_AFTER, COMM_PLATFORM_FROM_AUTH, COMM_PLATFORM_FROM_SYSTEM,
// COMM_PLATFORM_CONFIGURATION_SET_AUTH, COMM_PLATFORM_CONFIGURATION_SET_SYSTEM,
// COMM_PLATFORM_CONFIGURATION_SET_TEST and COMM_PLATFORM_REPLY_TO there (see the WP-5 report).
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { COMM_CONTRACT_VERSION } from "@comm/contracts/version";
import { OutcomeResponse, type CommReleaseReason, type OutcomeResponse as OutcomeResponseType } from "@comm/contracts/envelopes";
import type { CommErrorCode } from "@comm/contracts/errors";
import type { CommClaimableWorkload } from "@comm/contracts/workloads";
import { getPool } from "@/lib/db/pool";
import type { Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { assertCommitted } from "@/lib/db/transaction-safety";
import type { CommAttemptOutcome } from "@/lib/server/comm-message-state";

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------
/** Lease per claimed row, taken from the database clock when the row is claimed (B10 pattern). */
export const COMM_LEASE_SECONDS = 300;
/** Provider attempts per message (p1-2 P1-2.5: "Maximum attempts 5"). Lease-expiry reclaims count. */
export const COMM_MAX_ATTEMPTS = 5;
/** Recurring job batch cap (p1-2 P1-2.6: "bounded 200"). */
export const COMM_JOB_BATCH_MAX = 200;
export const COMM_UNKNOWN_MANUAL_AFTER_DEFAULT_SECONDS = 24 * 3600;
/**
 * Review I-1: an UNKNOWN_ACCEPTANCE row is flagged for a manual decision when it has waited
 * COMM_UNKNOWN_MANUAL_AFTER **or** its expiry is this close, whichever comes first. Authentication
 * intents live only as long as their token (about 1 h for a reset) and SYSTEM intents at most 24 h,
 * so the 24 h ageing alone never fired before expiry. The expiry job also flags any row that still
 * reaches expiry unflagged (it entered UNKNOWN_ACCEPTANCE inside this margin).
 */
export const COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS = 15 * 60;
/** Transient retry backoff: 5 s × 4^(n-1), capped at 15 minutes, ±20 % jitter. */
export const COMM_RETRY_BASE_MS = 5_000;
export const COMM_RETRY_CAP_MS = 15 * 60_000;
/** Candidate pool per claim: a few times the batch so skipped (locked/ineligible) rows don't starve a claim. */
export const COMM_CLAIM_CANDIDATE_FACTOR = 4;

/** Verified production values (LEDGER 2026-12-13, decisions Q4/Q5); overridable per environment. */
export const COMM_PLATFORM_SENDER_DEFAULTS = Object.freeze({
  fromAuth: "Unnatify <no-reply@auth.unnatify.com>",
  fromSystem: "Unnatify <notifications@notify.unnatify.com>",
  configurationSetAuth: "unnatify-prod-platform-auth",
  configurationSetSystem: "unnatify-prod-platform-system",
  configurationSetTest: "unnatify-prod-platform-test",
});

// ---------------------------------------------------------------------------------------------
// Error codes and results
// ---------------------------------------------------------------------------------------------
/**
 * Codes the operations add beyond the contracts' COMM_ERROR_CODES (packages/communication-contracts
 * is read-only in this slice; the WP-5 report proposes adding them there):
 *   OUTCOME_EVIDENCE_MISSING   the comm.attempt / comm.attempt_result rows for attemptId don't exist
 *   OUTCOME_EVIDENCE_MISMATCH  they exist but disagree with the report (claim, generation, outcome, ids)
 *   OUTCOME_CONFLICT           the message is already SENT (e.g. a provider event got there first) and the
 *                              report is not an ACCEPTED with the same provider message id: refused, no change
 *   PAYLOAD_NOT_AVAILABLE      no sealed payload for this claim (tenant claim, or it can't be opened)
 *   TENANT_DISPATCH_DISABLED   a tenant claim id while COMM_TENANT_DISPATCH_ENABLED is off
 */
export const COMM_WP5_EXTRA_ERROR_CODES = ["OUTCOME_EVIDENCE_MISSING", "OUTCOME_EVIDENCE_MISMATCH", "OUTCOME_CONFLICT", "PAYLOAD_NOT_AVAILABLE", "TENANT_DISPATCH_DISABLED"] as const;
export type CommWp5ExtraErrorCode = (typeof COMM_WP5_EXTRA_ERROR_CODES)[number];
// The WP-5 codes are part of the contracts' COMM_ERROR_CODES since 2026-12-13 (asserted below).
export type CommOperationErrorCode = CommErrorCode;
const _wp5CodesInContract: readonly CommErrorCode[] = COMM_WP5_EXTRA_ERROR_CODES;
void _wp5CodesInContract;

export type CommOperationFailure = { ok: false; code: CommOperationErrorCode; httpStatus: number };
export type CommOperationResult<T> = { ok: true; value: T } | CommOperationFailure;

const HTTP_STATUS: Record<CommOperationErrorCode, number> = {
  CLAIM_NOT_FOUND: 409,
  CLAIM_SUPERSEDED: 409,
  CLAIM_EXPIRED: 409,
  EXPIRED: 409,
  PAYLOAD_CONSUMED: 409,
  UNKNOWN_ACCEPTANCE_OPEN: 409,
  OUTCOME_EVIDENCE_MISSING: 422,
  OUTCOME_EVIDENCE_MISMATCH: 422,
  OUTCOME_CONFLICT: 409,
  PAYLOAD_NOT_AVAILABLE: 409,
  TENANT_DISPATCH_DISABLED: 409,
  ATTEMPT_RECORDED: 409,
  FORBIDDEN: 409,
  FEATURE_DISABLED: 409,
  DOMAIN_UNVERIFIED: 409,
  CONSENT_REQUIRED: 409,
  SUPPRESSED: 409,
  QUOTA_EXCEEDED: 409,
  INSUFFICIENT_CREDITS: 409,
  APPROVAL_REQUIRED: 409,
  CONNECTOR_UNHEALTHY: 409,
  PROVIDER_UNSUPPORTED: 409,
};

export function commFailure(code: CommOperationErrorCode): CommOperationFailure {
  return { ok: false, code, httpStatus: HTTP_STATUS[code] };
}

export function commOk<T>(value: T): CommOperationResult<T> {
  return { ok: true, value };
}

/**
 * What a route handler returns to commInternalRoute (WP-3): the value on success, otherwise a JSON
 * Response `{ "error": <code> }` with the mapped status (the wrapper adds no-store and x-request-id).
 * Codes only; never row data.
 */
export function commOperationReply<T extends Record<string, unknown>>(result: CommOperationResult<T>): T | Response {
  if (result.ok) return result.value;
  return Response.json({ error: result.code }, { status: result.httpStatus, headers: { "Cache-Control": "no-store" } });
}

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------
export type CommOperationSettings = Readonly<{
  /** Tenant COMM_SERVICE rows may be claimed. Default false; must stay false in P1. */
  tenantDispatchEnabled: boolean;
  /**
   * P1 placeholder (COMM_TENANT_CONFIGURATION_SET). Since P2 WP-J the claim uses each workspace's own
   * READY configuration set ("CommunicationConfigurationSet"); this value is parsed for compatibility
   * and never sent.
   */
  tenantConfigurationSet: string | null;
  unknownManualAfterSeconds: number;
  platform: Readonly<{
    fromAuth: string;
    fromSystem: string;
    configurationSetAuth: string;
    configurationSetSystem: string;
    configurationSetTest: string;
    replyTo: string | null;
  }>;
}>;

type Env = Record<string, string | undefined>;
const CONFIGURATION_SET = /^[A-Za-z0-9_-]{1,64}$/;
const SENDER = /^([A-Za-z0-9 .,'&()_-]{1,64} <)?[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+>?$/;

export class CommOperationSettingsError extends Error {
  constructor(readonly setting: string) {
    super(`COMM_OPERATION_SETTING_INVALID:${setting}`);
    this.name = "CommOperationSettingsError";
  }
}

function flag(env: Env, name: string): boolean {
  const value = (env[name] ?? "").trim().toLowerCase();
  if (!value || value === "false" || value === "0" || value === "off") return false;
  if (value === "true" || value === "1" || value === "on") return true;
  throw new CommOperationSettingsError(name);
}

function text(env: Env, name: string, fallback: string, pattern: RegExp): string {
  const value = (env[name] ?? "").trim();
  if (!value) return fallback;
  if (!pattern.test(value)) throw new CommOperationSettingsError(name);
  return value;
}

/** `30s`, `90m`, `24h`, `2d` or plain seconds. Bounded to 1 minute .. 30 days. */
export function parseCommDuration(value: string | undefined, fallbackSeconds: number, name = "duration"): number {
  const raw = (value ?? "").trim().toLowerCase();
  if (!raw) return fallbackSeconds;
  const match = /^(\d{1,7})([smhd]?)$/.exec(raw);
  if (!match) throw new CommOperationSettingsError(name);
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2] as "" | "s" | "m" | "h" | "d"];
  const seconds = Number(match[1]) * unit;
  if (seconds < 60 || seconds > 30 * 86400) throw new CommOperationSettingsError(name);
  return seconds;
}

export function readCommOperationSettings(env: Env = process.env): CommOperationSettings {
  const tenantSet = (env.COMM_TENANT_CONFIGURATION_SET ?? "").trim();
  if (tenantSet && !CONFIGURATION_SET.test(tenantSet)) throw new CommOperationSettingsError("COMM_TENANT_CONFIGURATION_SET");
  const replyTo = (env.COMM_PLATFORM_REPLY_TO ?? "").trim().toLowerCase();
  if (replyTo && !SENDER.test(replyTo)) throw new CommOperationSettingsError("COMM_PLATFORM_REPLY_TO");
  return Object.freeze({
    tenantDispatchEnabled: flag(env, "COMM_TENANT_DISPATCH_ENABLED"),
    tenantConfigurationSet: tenantSet || null,
    unknownManualAfterSeconds: parseCommDuration(env.COMM_UNKNOWN_MANUAL_AFTER, COMM_UNKNOWN_MANUAL_AFTER_DEFAULT_SECONDS, "COMM_UNKNOWN_MANUAL_AFTER"),
    platform: Object.freeze({
      fromAuth: text(env, "COMM_PLATFORM_FROM_AUTH", COMM_PLATFORM_SENDER_DEFAULTS.fromAuth, SENDER),
      fromSystem: text(env, "COMM_PLATFORM_FROM_SYSTEM", COMM_PLATFORM_SENDER_DEFAULTS.fromSystem, SENDER),
      configurationSetAuth: text(env, "COMM_PLATFORM_CONFIGURATION_SET_AUTH", COMM_PLATFORM_SENDER_DEFAULTS.configurationSetAuth, CONFIGURATION_SET),
      configurationSetSystem: text(env, "COMM_PLATFORM_CONFIGURATION_SET_SYSTEM", COMM_PLATFORM_SENDER_DEFAULTS.configurationSetSystem, CONFIGURATION_SET),
      configurationSetTest: text(env, "COMM_PLATFORM_CONFIGURATION_SET_TEST", COMM_PLATFORM_SENDER_DEFAULTS.configurationSetTest, CONFIGURATION_SET),
      replyTo: replyTo || null,
    }),
  });
}

// ---------------------------------------------------------------------------------------------
// Claim ids, intent references, workloads
// ---------------------------------------------------------------------------------------------
export type CommScope = "PLATFORM" | "TENANT";

/** `pc_` (platform) or `tc_` (tenant) + 24 base64url characters: matches the 0171 claimId check. */
export function newCommClaimId(scope: CommScope): string {
  return `${scope === "PLATFORM" ? "pc" : "tc"}_${randomBytes(18).toString("base64url")}`;
}

export function scopeOfClaimId(claimId: string): CommScope | null {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(claimId)) return null;
  if (claimId.startsWith("pc_")) return "PLATFORM";
  if (claimId.startsWith("tc_")) return "TENANT";
  return null;
}

/** SES tag value rule (WP-7): intentRef and attemptId become message tags. No `:` or `.`. */
export const COMM_TAG_SAFE_REF = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The reference handed to the service and used as the `crm_intent` SES tag: the row id itself
 * (PlatformMessageIntent.id for platform intents; the CommunicationOutbox id for the dark tenant
 * path; the scope travels separately as `scope` / the crm_scope tag). Random UUIDs, never a tenant id.
 */
export function commIntentRef(_scope: CommScope, id: string): string {
  if (!COMM_TAG_SAFE_REF.test(id)) throw new Error("COMM_INTENT_REF_INVALID");
  return id;
}

/**
 * TRANSIENT results that mean "our side is paused or misconfigured" (WP-7 CONFIGURATION / pause
 * classes). They HOLD the message: re-queued with backoff WITHOUT spending the attempt budget, until
 * the sender recovers or the intent expires. Never rejected, never resent through SMTP.
 */
export const COMM_HOLD_ERROR_CODES: ReadonlySet<string> = new Set([
  "SES_ACCOUNT_NOT_CONFIGURED", "SES_ACCOUNT_MISMATCH", "SES_REGION_MISMATCH", "SES_TENANT_CONFIGURATION", "SES_ACCESS_DENIED",
  "SES_AUTH_FAILED", "SES_CREDENTIALS_UNAVAILABLE", "SES_RESOURCE_NOT_FOUND", "SES_MAIL_FROM_NOT_VERIFIED", "SES_SENDING_PAUSED",
  "SES_ACCOUNT_SUSPENDED", "SES_SEND_MODE_OFF", "SES_SENDER_PAUSED", "SENDER_PAUSED",
  // Review fix (22 Dec 2026, finding 2): ONE workspace's SES tenant is paused (its own configuration problem);
  // its messages wait without spending the budget while every other workspace keeps sending.
  "SES_TENANT_PAUSED",
  // WP-3P F11 (coordinator ruling 2026-12-14): SES throttling is a rate signal, not the message's
  // fault — it must not use up the attempt budget; still bounded by the intent's expiry.
  "SES_THROTTLED",
  // Review M-4: the CRM's claim and the service's settings disagree (From, Reply-To, configuration
  // set) or the service's send-mode guard refuses a recipient the CRM routed to SES (allowlist /
  // simulator mode, live mode not confirmed or blocked). Our misconfiguration, not the message's
  // fault: held (alert on the service side) until fixed or the intent expires, never FAILED.
  "SES_FROM_NOT_APPROVED", "SES_REPLY_TO_NOT_APPROVED", "SES_CONFIGURATION_SET_MISMATCH",
  "SES_RECIPIENT_NOT_ALLOWED", "SES_LIVE_NOT_CONFIRMED", "SES_LIVE_BLOCKED",
  // P2 WP-F/WP-J: the service's tenant switch (COMM_TENANT_SEND_ENABLED) is off, or its tenant
  // credential is not usable: the tenant message waits (no budget spent) until it is, or expires.
  "TENANT_SEND_DISABLED",
]);

export function platformCategoryForWorkload(workload: CommClaimableWorkload): "AUTHENTICATION" | "SYSTEM" | null {
  if (workload === "auth") return "AUTHENTICATION";
  if (workload === "transactional") return "SYSTEM";
  return null;
}

/** Spec §9 categories of tenant COMM_SERVICE rows per workload (P2 may refine). Auth is platform-only. */
export function tenantCategoriesForWorkload(workload: CommClaimableWorkload): string[] {
  switch (workload) {
    case "transactional":
      return ["TRANSACTIONAL"];
    case "interactive":
      return ["BUSINESS_COMMUNICATION"];
    case "campaign":
      return ["MARKETING"];
    case "auth":
      return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Fairness and backoff (pure)
// ---------------------------------------------------------------------------------------------
export type FairCandidate<T> = { bucket: string; rank: number; item: T };

/**
 * Round-robin by rank across buckets (tenants; the platform is one bucket of its own): every
 * bucket's first item, then every bucket's second, ... Buckets keep the order in which they first
 * appear (the caller sorts them oldest-due first). A tenant with 10 000 due rows and a tenant with 1
 * are both served in the same claim.
 */
export function interleaveFairly<T>(candidates: readonly FairCandidate<T>[]): T[] {
  const order = new Map<string, number>();
  for (const candidate of candidates) if (!order.has(candidate.bucket)) order.set(candidate.bucket, order.size);
  return [...candidates]
    .sort((a, b) => a.rank - b.rank || order.get(a.bucket)! - order.get(b.bucket)!)
    .map(candidate => candidate.item);
}

/**
 * Delay before a released claim is due again (WP-5 release). Short: the message never reached the
 * provider and its budget is untouched; the sender's claim loop stops claiming while its class is not
 * admissible, so a long pause does not turn into a claim/release loop. Authentication mail is never
 * held back more than COMM_RELEASE_AUTH_MAX_MS (sign-in mail reaches SES within 5 s, 10 s when busy).
 */
export const COMM_RELEASE_AUTH_MAX_MS = 2_000;
const RELEASE_DELAY_MS: Readonly<Record<CommReleaseReason, { auth: number; other: number }>> = {
  DRAINING: { auth: 0, other: 0 },
  RATE_LIMITED: { auth: 1_000, other: 5_000 },
  NOT_READY: { auth: 1_000, other: 5_000 },
  SENDER_PAUSED: { auth: 2_000, other: 30_000 },
  QUOTA_PAUSED: { auth: 2_000, other: 60_000 },
};

export function commReleaseDelayMs(reason: CommReleaseReason, category: string | null): number {
  const delay = RELEASE_DELAY_MS[reason];
  return category === "AUTHENTICATION" ? Math.min(delay.auth, COMM_RELEASE_AUTH_MAX_MS) : delay.other;
}

/** Delay before a transient retry, honouring the provider's retry-after. `random` in [0, 1). */
export function commTransientRetryDelayMs(attempts: number, retryAfterSeconds: number | null, random: number = Math.random()): number {
  const exponent = Math.max(0, Math.min(10, attempts - 1));
  const base = Math.min(COMM_RETRY_CAP_MS, COMM_RETRY_BASE_MS * 4 ** exponent);
  const jittered = Math.round(base * (0.8 + 0.4 * Math.min(Math.max(random, 0), 1)));
  return Math.max(jittered, (retryAfterSeconds ?? 0) * 1000);
}

// ---------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------
/**
 * One short CRM owner transaction (getPool(), the DATABASE_URL login) for the platform intent table,
 * which has row security with no policy. Fixed-purpose callers in this slice only.
 */
export async function withPlatformOwnerTransaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    const result = await work(client);
    assertCommitted(await client.query("commit"));
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Exact-tenant worker transaction (the B10 communicationWorkerTransaction pattern): no user, no role. */
export async function withTenantWorkerTransaction<T>(tenantId: string, work: (tx: Queryable) => Promise<T>): Promise<T> {
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  return withTransaction({ id: "", tenantId, roleId: null }, async tx => {
    await tx.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)", [tenantId]);
    return work(tx);
  });
}

// ---------------------------------------------------------------------------------------------
// Attempt evidence (the service's own durable records in schema comm)
// ---------------------------------------------------------------------------------------------
export type CommAttemptEvidence = {
  attemptId: string;
  scope: CommScope;
  tenantId: string | null;
  outboxId: string | null;
  platformIntentId: string | null;
  claimId: string;
  claimGeneration: number;
  attemptNumber: number;
  /** Null: an OPEN attempt (no comm.attempt_result): the provider may have received the request. */
  outcome: CommAttemptOutcome | null;
  providerMessageId: string | null;
  errorCode: string | null;
  retryAfterSeconds: number | null;
  finishedAt: Date | null;
};

const EVIDENCE_COLUMNS = `a.id as "attemptId", a.scope, a."tenantId", a."outboxId", a."platformIntentId", a."claimId",
  a."claimGeneration", a."attemptNumber", r.outcome, r."providerMessageId", r."errorCode", r."retryAfterSeconds", r."finishedAt"`;

export async function attemptEvidenceById(tx: Queryable, attemptId: string): Promise<CommAttemptEvidence | null> {
  const result = await tx.query<CommAttemptEvidence>(
    `select ${EVIDENCE_COLUMNS} from comm.attempt a left join comm.attempt_result r on r."attemptId" = a.id where a.id = $1`,
    [attemptId],
  );
  return result.rows[0] ?? null;
}

/**
 * Review P2-P3 I-1 (G-W1 ruling, P2 LEDGER WP-O): the connection that reads `comm.*` for a TENANT
 * row. The restricted tenant runtime login (TENANT_DATABASE_URL, used by withTenantWorkerTransaction
 * when ENFORCE_TENANT_RLS=true) never gets the comm reader grant, so the evidence is read on the CRM
 * owner pool (getPool(), the DATABASE_URL login that holds comm_admin_grant_crm_reader), exactly as
 * the platform path and the projection do. When the tenant transaction itself already runs on the
 * owner login (ENFORCE_TENANT_RLS unset/false: withTransaction uses getPool()), it reads on that
 * same transaction instead of taking a second connection from the same pool (no pool self-deadlock).
 *
 * Ordering with the row lock (why a read on another connection is still consistent): the caller
 * first locks the message row `for no key update` in its tenant transaction, and only then reads
 * the evidence. The service inserts comm.attempt through the 0183 fence, which takes FOR SHARE on
 * that message row and holds it until the attempt's transaction commits; FOR SHARE conflicts with
 * FOR NO KEY UPDATE. So (a) every attempt that passed the fence before our lock was granted has
 * committed by then (a claim's `skip locked` skips a row whose attempt is still in flight; the fenced
 * operations wait for it), and (b) no new attempt can be inserted while we hold the lock. A READ
 * COMMITTED owner-pool statement issued after the lock therefore sees exactly the attempts the row
 * has for the rest of the transaction. comm.attempt_result rows are not row-fenced: a result
 * committed after the read is missed exactly as it would be by a statement on the tenant
 * transaction (statement-level snapshots either way); the outcome operation / reconcile apply it.
 */
export function tenantEvidenceReader(tx: Queryable): Queryable {
  return process.env.ENFORCE_TENANT_RLS === "true" ? getPool() : tx;
}

export async function attemptEvidenceForRow(tx: Queryable, scope: CommScope, id: string, tenantId: string | null): Promise<CommAttemptEvidence[]> {
  const result = scope === "PLATFORM"
    ? await tx.query<CommAttemptEvidence>(
      `select ${EVIDENCE_COLUMNS} from comm.attempt a left join comm.attempt_result r on r."attemptId" = a.id
       where a."platformIntentId" = $1 order by a."claimGeneration", a."attemptNumber", a.id`, [id])
    // TENANT: never on the restricted login (review I-1); see tenantEvidenceReader. Call only after the row lock.
    : await tenantEvidenceReader(tx).query<CommAttemptEvidence>(
      `select ${EVIDENCE_COLUMNS} from comm.attempt a left join comm.attempt_result r on r."attemptId" = a.id
       where a."tenantId" = $1 and a."outboxId" = $2 order by a."claimGeneration", a."attemptNumber", a.id`, [tenantId, id]);
  return result.rows;
}

export function isOpenAttempt(evidence: CommAttemptEvidence): boolean {
  return evidence.outcome === null;
}

/**
 * Review RELEASE-1: an attempt the provider may have accepted that nothing has settled. An OPEN
 * attempt (no result yet) and a RECORDED UNKNOWN_ACCEPTANCE result mean the same thing for the
 * message: it may have been sent, so it becomes UNKNOWN_ACCEPTANCE and is never claimed or sent again.
 * (A stalled earlier-generation worker can record UNKNOWN_ACCEPTANCE after a reclaim, so checking only
 * for open attempts would let the newer claim send a second copy.)
 */
export function isUnresolvedAttempt(evidence: CommAttemptEvidence): boolean {
  return evidence.outcome === null || evidence.outcome === "UNKNOWN_ACCEPTANCE";
}

// ---------------------------------------------------------------------------------------------
// Envelopes WP-5 adds (the contracts package has none for these yet; see the WP-5 report)
// ---------------------------------------------------------------------------------------------
// Now in the contracts package (OutcomeResponse); kept under this name for WP-5's callers.
export const CommOutcomeResponse = OutcomeResponse;
export type CommOutcomeResponse = OutcomeResponseType;
