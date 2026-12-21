// Communications P1 WP-5, p1-2 Tasks P1-2.4 and P1-2.5 (payload half): the CRM `claim`,
// `eligibility` and `payload` operations the communications service calls through WP-3's signed
// wrapper (G2 §4.2, §5 claim fence; P0 invariants 1, 3, 4).
//
// claim(workload, batchSize)
//   1. Discovery (ids only, owner pool): due platform intents of the workload's category, ranked per
//      subject user, and (only with COMM_TENANT_DISPATCH_ENABLED and a sender that asks for tenant
//      rows, P2 WP-J) due tenant COMM_SERVICE rows, bounded per tenant. The platform is one bucket;
//      buckets are interleaved by rank (interleaveFairly), so one busy tenant (or one user) can't
//      starve the rest. LEGACY rows are never read.
//   2. Per candidate, one short transaction (platform: CRM owner transaction; tenant: the exact-tenant
//      worker transaction): lock `for no key update skip locked` with the exact due predicate ->
//      open-attempt rule (-> UNKNOWN_ACCEPTANCE, not claimed; a recorded UNKNOWN_ACCEPTANCE result from
//      any generation counts as open, review RELEASE-1) -> a lease-expired row whose current
//      claim already has a recorded result gets that result applied (not claimed) -> eligibility
//      (terminal codes close it, tenant transient codes hold it) -> attempt budget -> claim: new
//      random claim id, generation + 1, SENDING, lease = database now + 5 min, attempts + 1.
//   Review P2-P3 I-1 (G-W1): a TENANT row is locked, checked and written in its exact-tenant
//   transaction (the restricted runtime login under ENFORCE_TENANT_RLS=true), but its comm.attempt
//   evidence is read AFTER the row lock on the CRM owner pool (attemptEvidenceForRow ->
//   tenantEvidenceReader): the restricted login never reads comm.*. The 0183 fence's FOR SHARE on
//   the message row makes that later read consistent with the lock (see tenantEvidenceReader).
//   Platform claims never carry content (`hasSealedPayload: true`). P2 WP-J: tenant claims don't
//   either: their payload is the sealed WP-K snapshot (payload operation). A tenant claim names its
//   workspace (`tenant`: CRM tenant id, SES tenant, verified From domain), its own READY
//   configuration set and the re-resolved sender, all read from the CRM's rows, never a caller.
//
// eligibility(claimId, generation): the fence (CLAIM_NOT_FOUND / CLAIM_SUPERSEDED / CLAIM_EXPIRED),
//   then an earlier generation's open attempt or recorded UNKNOWN_ACCEPTANCE (-> UNKNOWN_ACCEPTANCE_OPEN),
//   then the same eligibility
//   under the row lock. Answers { ok, errorCode? }.
//
// payload(claimId, generation): platform: valid fence, SENDING, not expired, no attempt recorded
//   yet for this message by an earlier generation that is still open, none at all for this claim,
//   and handed out ONCE per claim (payloadConsumedAt marks it; a new claim resets the marker; the
//   acceptance overwrites it with the acceptance time and clears the payload). Tenant (P2 WP-J): the
//   stored snapshot, refused once an attempt exists for the claim. The plaintext is returned to the
//   caller only: never logged, never stored elsewhere.
//
// release(claimId, generation, reason): the sender hands a claim back when it stopped BEFORE writing
//   any comm.attempt row (limiter denial, quota pause, draining). Valid fence (database clock), then
//   an earlier generation's open attempt (-> UNKNOWN_ACCEPTANCE_OPEN, as for every fenced operation),
//   then: any attempt for THIS claim generation refuses the release and changes nothing (open ->
//   UNKNOWN_ACCEPTANCE_OPEN, recorded -> ATTEMPT_RECORDED): a message that may have been sent is never
//   re-queued. A claim whose sealed payload was already handed out is refused too
//   (PAYLOAD_CONSUMED, lease kept; review M-10 for platform, P2-P3 review M-1 for tenant claims). Otherwise an expired message is closed (EXPIRED,
//   released: false); a live one goes back to QUEUED with the claim id and lease cleared, the
//   attempt the claim counted given back (the budget is not spent) and nextAttemptAt = database
//   now + a short per-reason delay (<= 2 s for authentication mail). Tenant claims only with COMM_TENANT_DISPATCH_ENABLED.
import {
  ClaimRequest,
  EligibilityRequest,
  PayloadRequest,
  PayloadResponse,
  ReleaseRequest,
  type ClaimedMessage,
  type ClaimResponse,
  type EligibilityResponse,
  type ReleaseResponse,
} from "@comm/contracts/envelopes";
import { checkCommClaimFence } from "@comm/contracts/signature";
import { COMM_CONTRACT_VERSION } from "@comm/contracts/version";
import type { CommClaimableWorkload } from "@comm/contracts/workloads";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { isSimulatorAddress } from "@/lib/server/comm-message-state";
import { PLATFORM_PAYLOAD_PURPOSE } from "@/lib/server/comm-intents";
import {
  COMM_CLAIM_CANDIDATE_FACTOR,
  COMM_MAX_ATTEMPTS,
  attemptEvidenceForRow,
  commFailure,
  commIntentRef,
  commOk,
  commReleaseDelayMs,
  interleaveFairly,
  isOpenAttempt,
  isUnresolvedAttempt,
  newCommClaimId,
  platformCategoryForWorkload,
  readCommOperationSettings,
  scopeOfClaimId,
  tenantCategoriesForWorkload,
  withPlatformOwnerTransaction,
  withTenantWorkerTransaction,
  type CommAttemptEvidence,
  type CommOperationResult,
  type CommOperationSettings,
  type FairCandidate,
} from "@/lib/server/comm-operation-support";
import {
  COMM_DUE_PREDICATE,
  applyEvidence,
  lockDuePlatformRow,
  lockDueTenantRow,
  lockPlatformRowByClaim,
  lockTenantRowByClaim,
  platformEligibility,
  tenantEligibility,
  writeIneligible,
  writeRow,
  writeUnknownAcceptance,
  type CommRow,
  type PlatformRow,
  type TenantRow,
} from "@/lib/server/comm-rows";
import { credentialRef } from "@/lib/server/secret-locations";
import { decryptSecretAtRest, isSecretDecryptError } from "@/lib/server/secret-encryption";
import { readSentSnapshotForDispatch } from "@/lib/server/comm-sent-snapshots";
import { SnapshotError } from "@/lib/communication-snapshots/format";

export type CommOperationOptions = { settings?: CommOperationSettings };

type Candidate = { scope: "PLATFORM"; id: string } | { scope: "TENANT"; id: string; tenantId: string };

// ---------------------------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------------------------
async function platformCandidates(category: string, limit: number): Promise<FairCandidate<Candidate>[]> {
  // Owner-pool discovery of ids only. Bounded pool first (oldest due), then ranked per subject.
  const rows = await queryAsSystem<{ id: string }>(
    `with due as (
       select id, "subjectUserId", "nextAttemptAt" from "PlatformMessageIntent"
       where route = 'SES' and category = $1 and ${COMM_DUE_PREDICATE}
       order by "nextAttemptAt", id limit $2
     )
     select id from due
     order by row_number() over (partition by "subjectUserId" order by "nextAttemptAt", id), "nextAttemptAt", id`,
    [category, limit],
  );
  // The platform is ONE fairness bucket among tenants; its internal order is already per-subject fair.
  return rows.map((row, index) => ({ bucket: "platform", rank: index + 1, item: { scope: "PLATFORM", id: row.id } }));
}

/** P2 WP-J (WP-5 open question 6): at most this many due rows are read per tenant per claim. */
export const COMM_TENANT_DISCOVERY_PER_TENANT = 25;
/** ... and at most this many tenants (oldest due first). */
export const COMM_TENANT_DISCOVERY_TENANTS = 200;

const TENANT_DUE_SQL = `o.dispatcher = 'COMM_SERVICE' and o.status in ('QUEUED', 'SENDING')
  and o.channel = 'EMAIL' and o.category = any($1::text[])
  and ((o.status = 'QUEUED' and o."nextAttemptAt" <= clock_timestamp())
    or (o.status = 'SENDING' and o."leaseExpiresAt" is not null and o."leaseExpiresAt" <= clock_timestamp()))`;

async function tenantCandidates(categories: string[], limit: number): Promise<FairCandidate<Candidate>[]> {
  // Bounded per tenant (P2 WP-J): the due ACTIVE tenants first (each one's oldest due row, through
  // the per-tenant index of migration 0188), then a LATERAL read of at most `perTenant` rows each,
  // instead of ranking every due row of every tenant.
  const perTenant = Math.min(limit, COMM_TENANT_DISCOVERY_PER_TENANT);
  const rows = await queryAsSystem<{ id: string; tenantId: string; rank: string }>(
    `with tenants as (
       select t.id as "tenantId",
              (select min(o."nextAttemptAt") from "CommunicationOutbox" o where o."tenantId" = t.id and ${TENANT_DUE_SQL}) as oldest
       from "Tenant" t where t.status = 'ACTIVE'
     ), due_tenants as (
       select "tenantId", oldest from tenants where oldest is not null order by oldest, "tenantId" limit $4
     )
     select r.id, d."tenantId", r.rank from due_tenants d
     cross join lateral (
       select o.id, row_number() over (order by o."nextAttemptAt", o.id) as rank
       from "CommunicationOutbox" o
       where o."tenantId" = d."tenantId" and ${TENANT_DUE_SQL}
       order by o."nextAttemptAt", o.id limit $2
     ) r
     order by r.rank, d.oldest, d."tenantId" limit $3`,
    [categories, perTenant, limit * 4, COMM_TENANT_DISCOVERY_TENANTS],
  );
  return rows.map(row => ({ bucket: `t:${row.tenantId}`, rank: Number(row.rank), item: { scope: "TENANT", id: row.id, tenantId: row.tenantId } }));
}

// ---------------------------------------------------------------------------------------------
// Claim
// ---------------------------------------------------------------------------------------------
/** Settles a locked row that may not be claimed again: open attempt, or a recorded result. Returns true when handled. */
async function settleBeforeClaim(tx: Queryable, row: CommRow, attempts: CommAttemptEvidence[]): Promise<boolean> {
  if (attempts.some(isOpenAttempt)) {
    await writeUnknownAcceptance(tx, row);
    return true;
  }
  if (row.status === "SENDING") {
    const current = attempts.find(item => item.claimId === row.claimId && item.claimGeneration === row.generation && item.outcome !== null);
    if (current) {
      await applyEvidence(tx, row, current, attempts);
      return true;
    }
  }
  // Acceptance evidence from any earlier attempt (e.g. an earlier claim's report never arrived).
  const accepted = attempts.find(item => item.outcome === "ACCEPTED");
  if (accepted) {
    await applyEvidence(tx, row, accepted, attempts);
    return true;
  }
  // Review RELEASE-1: a RECORDED UNKNOWN_ACCEPTANCE from any generation (e.g. a stalled earlier worker
  // that recorded it after a reclaim; its report was refused as superseded) is treated exactly like an
  // open attempt: UNKNOWN_ACCEPTANCE, never claimed again. Acceptance evidence above still wins (SENT).
  if (attempts.some(isUnresolvedAttempt)) {
    await writeUnknownAcceptance(tx, row);
    return true;
  }
  return false;
}

function platformSender(row: PlatformRow, settings: CommOperationSettings) {
  const auth = row.category === "AUTHENTICATION";
  // Simulator recipients (tests) always use the test configuration set; real recipients the category set.
  const configurationSet = isSimulatorAddress(row.recipient)
    ? settings.platform.configurationSetTest
    : auth ? settings.platform.configurationSetAuth : settings.platform.configurationSetSystem;
  return {
    sender: { from: auth ? settings.platform.fromAuth : settings.platform.fromSystem, ...(settings.platform.replyTo ? { replyTo: settings.platform.replyTo } : {}) },
    configurationSet,
  };
}

function iso(value: Date | string | null): string {
  return new Date(value ?? 0).toISOString();
}

async function claimPlatform(id: string, workload: CommClaimableWorkload, category: string, settings: CommOperationSettings): Promise<ClaimedMessage | null> {
  return withPlatformOwnerTransaction(async tx => {
    const row = await lockDuePlatformRow(tx, id, category);
    if (!row) return null;
    const attempts = await attemptEvidenceForRow(tx, "PLATFORM", row.id, null);
    if (await settleBeforeClaim(tx, row, attempts)) return null;
    const eligible = await platformEligibility(tx, row);
    if (!eligible.ok) {
      await writeIneligible(tx, row, eligible);
      return null;
    }
    if (row.attempts >= COMM_MAX_ATTEMPTS) {
      await writeRow(tx, row, { status: "FAILED", clearLease: true, clearPayload: true, errorCode: "ATTEMPTS_EXHAUSTED" });
      return null;
    }
    if (!row.hasPayload) {
      // A QUEUED SES intent always holds its sealed payload; without it there is nothing to send.
      await writeRow(tx, row, { status: "FAILED", clearLease: true, errorCode: "PAYLOAD_MISSING" });
      return null;
    }
    const claimId = newCommClaimId("PLATFORM");
    const claimed = await writeRow(tx, row, { status: "SENDING", claim: { claimId }, errorCode: null });
    if (!claimed) return null;
    const intentRef = commIntentRef("PLATFORM", row.id);
    const { sender, configurationSet } = platformSender(row, settings);
    return {
      claimId, generation: claimed.generation, leaseExpiresAt: iso(claimed.leaseExpiresAt), scope: "PLATFORM", intentRef, workload,
      channel: "EMAIL", recipient: row.recipient, sender, configurationSet,
      correlation: { intentRef, attemptHint: Math.min(claimed.attempts, 1000) },
      expiresAt: iso(row.expiresAt), hasSealedPayload: true,
    } satisfies ClaimedMessage;
  });
}

async function claimTenant(candidate: { id: string; tenantId: string }, workload: CommClaimableWorkload, categories: string[], settings: CommOperationSettings): Promise<ClaimedMessage | null> {
  return withTenantWorkerTransaction(candidate.tenantId, async tx => {
    const row = await lockDueTenantRow(tx, candidate.id, candidate.tenantId, categories);
    if (!row) return null;
    const attempts = await attemptEvidenceForRow(tx, "TENANT", row.id, row.tenantId);
    if (await settleBeforeClaim(tx, row, attempts)) return null;
    const eligible = await tenantEligibility(tx, row, settings);
    if (!eligible.ok) {
      // Terminal: close it (its credits are released). HOLD: a QUEUED row waits a minute (P2 WP-J).
      await writeIneligible(tx, row, eligible);
      return null;
    }
    const binding = eligible.binding!;
    if (row.attempts >= COMM_MAX_ATTEMPTS) {
      await writeRow(tx, row, { status: "FAILED", clearLease: true, errorCode: "ATTEMPTS_EXHAUSTED" });
      return null;
    }
    const claimId = newCommClaimId("TENANT");
    const claimed = await writeRow(tx, row, { status: "SENDING", claim: { claimId }, errorCode: null });
    if (!claimed) return null;
    const intentRef = commIntentRef("TENANT", row.id);
    // P2 WP-J: the workspace's own READY configuration set and verified From domain, its SES tenant
    // and the CRM tenant id (comm.attempt's composite key) ride on the claim; the content does not:
    // the payload operation hands out the sealed snapshot, never a re-render.
    return {
      claimId, generation: claimed.generation, leaseExpiresAt: iso(claimed.leaseExpiresAt), scope: "TENANT", intentRef, workload,
      channel: "EMAIL", recipient: row.recipient,
      sender: { from: binding.fromAddress, ...(binding.replyTo ? { replyTo: binding.replyTo } : {}) },
      configurationSet: binding.configurationSet,
      correlation: { intentRef, attemptHint: Math.min(claimed.attempts, 1000) },
      expiresAt: iso(row.expiresAt ?? new Date(new Date(row.dbNow).getTime() + 7 * 86400_000)), hasSealedPayload: true,
      tenant: { tenantId: row.tenantId, sesTenantRef: binding.sesTenantRef, sesTenantName: binding.sesTenantName, verifiedDomains: [binding.domain] },
    } satisfies ClaimedMessage;
  });
}

/**
 * The `claim` operation. Input is the contracts' ClaimRequest (validated again here for direct
 * callers); output the contracts' ClaimResponse. Never throws for "nothing due": an empty list.
 */
export async function claimCommWork(input: ClaimRequest, options: CommOperationOptions = {}): Promise<CommOperationResult<ClaimResponse>> {
  const request = ClaimRequest.parse(input);
  const settings = options.settings ?? readCommOperationSettings();
  const pool = request.batchSize * COMM_CLAIM_CANDIDATE_FACTOR;
  const category = platformCategoryForWorkload(request.workload);
  // P2 WP-J: tenant rows only when the CRM switch is on AND the sender says its tenant adapter is
  // usable (includeTenant). Each workspace's own configuration set replaces COMM_TENANT_CONFIGURATION_SET.
  const tenantCategories = settings.tenantDispatchEnabled && request.includeTenant === true ? tenantCategoriesForWorkload(request.workload) : [];
  const candidates: FairCandidate<Candidate>[] = [];
  if (category) candidates.push(...await platformCandidates(category, pool));
  if (tenantCategories.length) candidates.push(...await tenantCandidates(tenantCategories, pool));
  const claims: ClaimedMessage[] = [];
  for (const candidate of interleaveFairly(candidates)) {
    if (claims.length >= request.batchSize) break;
    const claimed = candidate.scope === "PLATFORM"
      ? await claimPlatform(candidate.id, request.workload, category!, settings)
      : await claimTenant(candidate, request.workload, tenantCategories, settings);
    if (claimed) claims.push(claimed);
  }
  return commOk({ contractVersion: COMM_CONTRACT_VERSION, claims });
}

// ---------------------------------------------------------------------------------------------
// Fenced lookups shared by eligibility and payload
// ---------------------------------------------------------------------------------------------
type FencedWork<T> = (tx: Queryable, row: CommRow, attempts: CommAttemptEvidence[]) => Promise<CommOperationResult<T>>;

/**
 * Locks the row the claim names, checks the fence against the database clock and runs `work` in the
 * same transaction. An earlier generation's open attempt is handled here for every fenced operation.
 */
async function withFencedRow<T>(
  claimId: string,
  generation: number,
  settings: CommOperationSettings,
  work: FencedWork<T>,
  onUnknown: () => CommOperationResult<T>,
): Promise<CommOperationResult<T>> {
  const scope = scopeOfClaimId(claimId);
  if (!scope) return commFailure("CLAIM_NOT_FOUND");
  const run = async (tx: Queryable, row: CommRow | null): Promise<CommOperationResult<T>> => {
    const fence = checkCommClaimFence(row ? { claimId: row.claimId, generation: row.generation, leaseExpiresAt: row.leaseExpiresAt } : null, { claimId, generation }, row ? new Date(row.dbNow) : new Date());
    if (fence || !row) return commFailure(fence ?? "CLAIM_NOT_FOUND");
    const attempts = await attemptEvidenceForRow(tx, row.scope, row.id, row.tenantId);
    // An earlier generation's attempt that may have been accepted: open, or recorded UNKNOWN_ACCEPTANCE
    // (review RELEASE-1). Either way this claim must not send.
    const earlierUnresolved = attempts.some(item => isUnresolvedAttempt(item) && !(item.claimId === row.claimId && item.claimGeneration === row.generation));
    if (earlierUnresolved) {
      await writeUnknownAcceptance(tx, row);
      return onUnknown();
    }
    return work(tx, row, attempts);
  };
  if (scope === "PLATFORM") return withPlatformOwnerTransaction(async tx => run(tx, await lockPlatformRowByClaim(tx, claimId)));
  if (!settings.tenantDispatchEnabled) return commFailure("TENANT_DISPATCH_DISABLED");
  const found = await queryAsSystem<{ id: string; tenantId: string }>(
    `select id, "tenantId" from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and status = 'SENDING' and "claimId" = $1 limit 1`, [claimId]);
  if (!found[0]) return commFailure("CLAIM_NOT_FOUND");
  return withTenantWorkerTransaction(found[0].tenantId, async tx => run(tx, await lockTenantRowByClaim(tx, found[0].id, found[0].tenantId, claimId)));
}

// ---------------------------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------------------------
/**
 * The `eligibility` operation: the service rechecks immediately before sending. Fence failures and
 * ineligibility are answers (`ok: false` with a stable code), not errors, so the service just drops
 * the job. Terminal codes close the message; a tenant transient code gives the claim back.
 */
export async function checkCommEligibility(input: EligibilityRequest, options: CommOperationOptions = {}): Promise<CommOperationResult<EligibilityResponse>> {
  const request = EligibilityRequest.parse(input);
  const settings = options.settings ?? readCommOperationSettings();
  const answer = (ok: boolean, errorCode?: EligibilityResponse["errorCode"]): EligibilityResponse =>
    ({ contractVersion: COMM_CONTRACT_VERSION, ok, ...(errorCode ? { errorCode } : {}) });
  const result = await withFencedRow<EligibilityResponse>(request.claimId, request.generation, settings, async (tx, row) => {
    const eligible = row.scope === "PLATFORM" ? await platformEligibility(tx, row) : await tenantEligibility(tx, row, settings);
    if (eligible.ok) return commOk(answer(true));
    await writeIneligible(tx, row, eligible);
    return commOk(answer(false, eligible.code as EligibilityResponse["errorCode"]));
  }, () => commOk(answer(false, "UNKNOWN_ACCEPTANCE_OPEN")));
  if (result.ok) return result;
  // Fence failures are answers for this operation.
  if (result.code === "CLAIM_NOT_FOUND" || result.code === "CLAIM_SUPERSEDED" || result.code === "CLAIM_EXPIRED") return commOk(answer(false, result.code));
  return result;
}

// ---------------------------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------------------------
type SealedJson = { v: number; intent: string; subject: string; html: string; text: string };

function openPayload(sealed: string, intentId: string): PayloadResponse | null {
  let parsed: SealedJson;
  try {
    parsed = JSON.parse(decryptSecretAtRest(sealed, { purpose: PLATFORM_PAYLOAD_PURPOSE, tenantId: null, ref: credentialRef(PLATFORM_PAYLOAD_PURPOSE, intentId) })) as SealedJson;
  } catch (error) {
    // The failure is recorded by the crypto module (SecretAccess + alert); never the value.
    if (isSecretDecryptError(error) || error instanceof SyntaxError) return null;
    throw error;
  }
  if (!parsed || parsed.v !== 1 || parsed.intent !== intentId || typeof parsed.subject !== "string" || typeof parsed.html !== "string" || typeof parsed.text !== "string") return null;
  return { contractVersion: COMM_CONTRACT_VERSION, subject: parsed.subject, html: parsed.html, text: parsed.text };
}

/** P2 WP-J: "Name <address>" or a bare address -> the address, lower case. Null when it doesn't parse. */
export function addressOfFrom(value: string): string | null {
  const match = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value) ?? /^\s*([^<>\s]+@[^<>\s]+)\s*$/.exec(value);
  return match ? match[1].toLowerCase() : null;
}

/**
 * P2 WP-J: the tenant payload is the sealed WP-K snapshot of THIS message, read through
 * readSentSnapshotForDispatch (hash-verified, decrypted with the row's own tenant + message binding),
 * never a re-render. It must be the snapshot the intent linked (id and SHA-256), addressed to this
 * row's recipient, and its From must be the stored sender's address. Refused once an attempt exists
 * for this claim (a send already started).
 */
async function tenantPayload(tx: Queryable, row: TenantRow, attempts: CommAttemptEvidence[]): Promise<CommOperationResult<PayloadResponse>> {
  if (!row.expiresAt || new Date(row.expiresAt).getTime() <= new Date(row.dbNow).getTime()) {
    await writeRow(tx, row, { status: "EXPIRED", clearLease: true, errorCode: "EXPIRED" });
    return commFailure("EXPIRED");
  }
  if (attempts.some(item => item.claimId === row.claimId && item.claimGeneration === row.generation)) return commFailure("PAYLOAD_CONSUMED");
  if (!row.snapshotId || !row.contentSha256 || !row.senderIdentityId) return commFailure("PAYLOAD_NOT_AVAILABLE");
  let snapshot: Awaited<ReturnType<typeof readSentSnapshotForDispatch>>;
  try {
    snapshot = await readSentSnapshotForDispatch({ tenantId: row.tenantId, messageRef: row.id });
  } catch (error) {
    // Review fix (22 Dec 2026, finding 3): S3 (or its credentials) briefly unavailable is temporary: let it fail as
    // a server error, so the sender hands the claim back without spending an attempt. A missing, tampered or
    // undecryptable snapshot stays PAYLOAD_NOT_AVAILABLE (it won't get better by waiting).
    if (error instanceof SnapshotError && error.code !== "SNAPSHOT_STORAGE_FAILED") return commFailure("PAYLOAD_NOT_AVAILABLE");
    throw error;
  }
  if (snapshot.snapshotId !== row.snapshotId || snapshot.sha256 !== row.contentSha256) return commFailure("PAYLOAD_NOT_AVAILABLE");
  const document = snapshot.document;
  const sender = (await tx.query<{ address: string }>(
    `select address from "SenderIdentity" where "tenantId" = $1 and id = $2 and kind is not null`, [row.tenantId, row.senderIdentityId])).rows[0];
  if (!sender || addressOfFrom(document.headers.from) !== sender.address.toLowerCase()) return commFailure("PAYLOAD_NOT_AVAILABLE");
  if (document.headers.to.length !== 1 || document.headers.to[0].toLowerCase() !== row.recipient.toLowerCase()) return commFailure("PAYLOAD_NOT_AVAILABLE");
  const headers: NonNullable<PayloadResponse["headers"]> = { from: document.headers.from };
  if (document.headers.replyTo.length) headers.replyTo = document.headers.replyTo[0];
  if (document.headers.listUnsubscribe) headers.listUnsubscribe = document.headers.listUnsubscribe;
  if (document.headers.listUnsubscribePost) headers.listUnsubscribePost = document.headers.listUnsubscribePost as "List-Unsubscribe=One-Click";
  const parsed = PayloadResponse.safeParse({
    contractVersion: COMM_CONTRACT_VERSION, subject: document.subject, html: document.html ?? "", text: document.text ?? "", headers,
  });
  if (!parsed.success) return commFailure("PAYLOAD_NOT_AVAILABLE");
  // Review M-1 (migration 0205): the content is now with this claim. Mark it (database clock, once per
  // claim; a new claim clears it) so release refuses PAYLOAD_CONSUMED from here on, as for platform
  // claims (M-10). A repeated fetch by the same claim gets the same stored snapshot (it is not a
  // re-render, and the attempt fence still refuses a second attempt).
  if (!row.payloadHandedOutAt) {
    const marked = await writeRow(tx, row, { status: "SENDING", markPayloadConsumed: true });
    if (!marked) return commFailure("CLAIM_NOT_FOUND");
  }
  return commOk(parsed.data);
}

/**
 * The `payload` operation. Platform intents: the sealed payload, once per claim. Tenant rows (P2
 * WP-J, only with COMM_TENANT_DISPATCH_ENABLED): the stored snapshot. The reply must be sent with
 * no-store and never logged.
 */
export async function fetchCommPayload(input: PayloadRequest, options: CommOperationOptions = {}): Promise<CommOperationResult<PayloadResponse>> {
  const request = PayloadRequest.parse(input);
  const settings = options.settings ?? readCommOperationSettings();
  return withFencedRow<PayloadResponse>(request.claimId, request.generation, settings, async (tx, row, attempts) => {
    if (row.scope === "TENANT") return tenantPayload(tx, row, attempts);
    if (!row.expiresAt || new Date(row.expiresAt).getTime() <= new Date(row.dbNow).getTime()) {
      await writeRow(tx, row, { status: "EXPIRED", clearLease: true, clearPayload: true, errorCode: "EXPIRED" });
      return commFailure("EXPIRED");
    }
    // Any attempt for THIS claim means a send already started with an earlier copy: never a second copy.
    if (row.payloadConsumedAt || attempts.some(item => item.claimId === row.claimId && item.claimGeneration === row.generation)) return commFailure("PAYLOAD_CONSUMED");
    if (!row.hasPayload) return commFailure("PAYLOAD_CONSUMED");
    const sealed = (await tx.query<{ sealedPayload: string | null }>(`select "sealedPayload" from "PlatformMessageIntent" where id = $1`, [row.id])).rows[0]?.sealedPayload;
    if (!sealed) return commFailure("PAYLOAD_CONSUMED");
    const opened = openPayload(sealed, row.id);
    if (!opened) return commFailure("PAYLOAD_NOT_AVAILABLE");
    const marked = await writeRow(tx, row, { status: "SENDING", markPayloadConsumed: true });
    if (!marked) return commFailure("CLAIM_NOT_FOUND");
    return commOk(opened);
  }, () => commFailure("UNKNOWN_ACCEPTANCE_OPEN"));
}

// ---------------------------------------------------------------------------------------------
// Release
// ---------------------------------------------------------------------------------------------
/**
 * The `release` operation (see the header). Refusals are CLAIM_NOT_FOUND / CLAIM_SUPERSEDED /
 * CLAIM_EXPIRED, UNKNOWN_ACCEPTANCE_OPEN, ATTEMPT_RECORDED, PAYLOAD_CONSUMED and
 * TENANT_DISPATCH_DISABLED (409); the
 * sender treats every refusal and failure as "keep the lease" (best effort).
 */
export async function releaseCommClaim(input: ReleaseRequest, options: CommOperationOptions = {}): Promise<CommOperationResult<ReleaseResponse>> {
  const request = ReleaseRequest.parse(input);
  const settings = options.settings ?? readCommOperationSettings();
  const answer = (released: boolean, status: ReleaseResponse["status"]): ReleaseResponse => ({ contractVersion: COMM_CONTRACT_VERSION, released, status });
  return withFencedRow<ReleaseResponse>(request.claimId, request.generation, settings, async (tx, row, attempts) => {
    // The fence matched, so row.claimId/generation are the presented ones.
    const own = attempts.filter(item => item.claimId === row.claimId && item.claimGeneration === row.generation);
    // Open, or recorded UNKNOWN_ACCEPTANCE (review RELEASE-1): the provider may have it. Nothing changes here;
    // the outcome operation (or reconcile) settles it as UNKNOWN_ACCEPTANCE.
    if (own.some(isUnresolvedAttempt)) return commFailure("UNKNOWN_ACCEPTANCE_OPEN");
    if (own.length) return commFailure("ATTEMPT_RECORDED");
    // The sealed payload was already handed to this claim (M-10): keep the lease, so a buggy or duplicated
    // sender can't release and let a new claim fetch a second plaintext copy before this one is settled.
    // Review M-1: tenant claims too, once their snapshot was handed out (payloadHandedOutAt, 0205).
    if (row.scope === "PLATFORM" ? row.payloadConsumedAt : row.payloadHandedOutAt) return commFailure("PAYLOAD_CONSUMED");
    const now = new Date(row.dbNow).getTime();
    if (row.expiresAt && new Date(row.expiresAt).getTime() <= now) {
      const closed = await writeRow(tx, row, { status: "EXPIRED", clearLease: true, clearPayload: true, errorCode: "EXPIRED" });
      if (!closed) throw new Error("COMM_ROW_CHANGED_UNDER_LOCK");
      return commOk(answer(false, closed.status));
    }
    const released = await writeRow(tx, row, {
      status: "QUEUED",
      clearLease: true,
      clearClaim: true,
      releaseAttempt: true,
      errorCode: `RELEASED_${request.reason}`,
      nextAttemptAt: new Date(now + commReleaseDelayMs(request.reason, row.category)),
    });
    if (!released) throw new Error("COMM_ROW_CHANGED_UNDER_LOCK");
    return commOk(answer(true, released.status));
  }, () => commFailure("UNKNOWN_ACCEPTANCE_OPEN"));
}
