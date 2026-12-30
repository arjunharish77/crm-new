// Communications P1 WP-5: row access for the CRM operations (claim, eligibility, payload, outcome)
// and the jobs. Locks, the compare-and-swap writer, eligibility (spec §4 order) and the pure
// "what does this attempt evidence mean for this message" decision.
//
// Locks are always `for no key update` (WP-4 note): the service's comm.attempt insert takes FOR KEY
// SHARE on the referenced intent/outbox row through its foreign key, which plain FOR UPDATE would
// block. Claims add `skip locked`; the fenced operations wait (their transactions are short).
//
// The open-attempt rule (P0 invariants 4-5): a comm.attempt row with no comm.attempt_result means the
// provider may have received the request. Such a message becomes UNKNOWN_ACCEPTANCE: never re-queued,
// never claimed again, never sent through another route (no SMTP fallback anywhere in this code).
import { applyAttemptOutcome, type CommMessageStatus } from "@/lib/server/comm-message-state";
import {
  COMM_LEASE_SECONDS,
  COMM_HOLD_ERROR_CODES,
  COMM_MAX_ATTEMPTS,
  commTransientRetryDelayMs,
  isUnresolvedAttempt,
  type CommAttemptEvidence,
  type CommOperationErrorCode,
  type CommOperationSettings,
  type CommScope,
} from "@/lib/server/comm-operation-support";
import { isPlatformCanarySubject, isPlatformRecipientSuppressed } from "@/lib/server/comm-intents";
import type { Queryable } from "@/lib/db/query";
import type { TransactionClient } from "@/lib/db/transaction";
import { logCommOutcomeSignal } from "@/lib/server/comm-outcome-signal";
import { COMMUNICATION_ENTRY_POINTS, type CommunicationEntryPoint } from "@/lib/communication-gates/registry";
import { checkTenantCommunicationGate } from "@/lib/server/comm-gates";
import { resolveSenderForSendNow } from "@/lib/server/comm-senders";
import { evaluateRecipientEligibility } from "@/lib/server/comm-preferences";
import { portalCodeSql } from "@/lib/server/merged-fields";
import { captureCredits, holdCredits, releaseCredits, resolveHold } from "@/lib/server/comm-credits";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// ---------------------------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------------------------
type RowBase = {
  id: string;
  status: CommMessageStatus;
  attempts: number;
  claimId: string | null;
  generation: number;
  leaseExpiresAt: Date | null;
  expiresAt: Date | null;
  recipient: string;
  category: string | null;
  acceptedAt: Date | null;
  providerMessageId: string | null;
  /** The database clock when the row was read (fences and expiry use it, never the app clock). */
  dbNow: Date;
};

export type PlatformRow = RowBase & {
  scope: "PLATFORM";
  tenantId: null;
  purpose: string;
  subjectUserId: string;
  route: "SMTP" | "SES";
  hasPayload: boolean;
  payloadConsumedAt: Date | null;
  needsManualDecision: boolean;
  errorCode: string | null;
};

export type TenantRow = RowBase & {
  scope: "TENANT";
  tenantId: string;
  channel: string;
  subject: string | null;
  body: string;
  payload: Record<string, unknown> | null;
  senderIdentityId: string | null;
  entityType: string | null;
  entityId: string | null;
  // P2 WP-J links (migration 0188); null on rows the intent policy did not write.
  entryPoint: string | null;
  actorKind: string | null;
  createdBy: string | null;
  snapshotId: string | null;
  contentSha256: string | null;
  sendingDomainId: string | null;
  consentPurposeKey: string | null;
  creditReservationId: string | null;
  templateId: string | null;
  needsManualDecision: boolean;
  error: string | null;
  /** A portal's sign-in code (portalCodeSql). */
  signInCode: boolean;
  /** Review M-1 (migration 0205): the snapshot was handed to the current claim (release refused). */
  payloadHandedOutAt: Date | null;
};

export type CommRow = PlatformRow | TenantRow;

const PLATFORM_COLUMNS = `id, status, attempts, "claimId", "claimGeneration" as generation, "leaseExpiresAt", "expiresAt", recipient,
  category, purpose, "subjectUserId", route, ("sealedPayload" is not null) as "hasPayload", "payloadConsumedAt", "acceptedAt",
  "providerMessageId", "needsManualDecision", "errorCode", clock_timestamp() as "dbNow"`;

const TENANT_COLUMNS = `id, "tenantId", status, attempts, "claimId", "claimGeneration" as generation, "leaseExpiresAt", "expiresAt", recipient,
  category, channel, subject, body, payload, "senderIdentityId", "entityType", "entityId", "acceptedAt", "providerMessageId",
  "entryPoint", "actorKind", "createdBy", "snapshotId", "contentSha256", "sendingDomainId", "consentPurposeKey", "creditReservationId",
  "templateId", "needsManualDecision", error, "payloadHandedOutAt", ${portalCodeSql('"CommunicationOutbox"')} as "signInCode", clock_timestamp() as "dbNow"`;

/** Due for a claim: queued and due, or SENDING with an expired lease (the holder is gone). */
export const COMM_DUE_PREDICATE = `((status = 'QUEUED' and "nextAttemptAt" <= clock_timestamp())
  or (status = 'SENDING' and "leaseExpiresAt" is not null and "leaseExpiresAt" <= clock_timestamp()))`;

function asPlatform(row: Record<string, unknown> | undefined): PlatformRow | null {
  return row ? ({ ...row, scope: "PLATFORM", tenantId: null } as PlatformRow) : null;
}

function asTenant(row: Record<string, unknown> | undefined): TenantRow | null {
  return row ? ({ ...row, scope: "TENANT" } as TenantRow) : null;
}

// ---------------------------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------------------------
export async function lockDuePlatformRow(tx: Queryable, id: string, category: string): Promise<PlatformRow | null> {
  const result = await tx.query(
    `select ${PLATFORM_COLUMNS} from "PlatformMessageIntent"
     where id = $1 and route = 'SES' and category = $2 and ${COMM_DUE_PREDICATE}
     for no key update skip locked`, [id, category]);
  return asPlatform(result.rows[0]);
}

export async function lockPlatformRow(tx: Queryable, id: string, options: { skipLocked: boolean }): Promise<PlatformRow | null> {
  const result = await tx.query(
    `select ${PLATFORM_COLUMNS} from "PlatformMessageIntent" where id = $1 for no key update${options.skipLocked ? " skip locked" : ""}`, [id]);
  return asPlatform(result.rows[0]);
}

export async function lockPlatformRowByClaim(tx: Queryable, claimId: string): Promise<PlatformRow | null> {
  const result = await tx.query(
    `select ${PLATFORM_COLUMNS} from "PlatformMessageIntent" where "claimId" = $1 and status = 'SENDING' for no key update`, [claimId]);
  return asPlatform(result.rows[0]);
}

export async function lockDueTenantRow(tx: Queryable, id: string, tenantId: string, categories: string[]): Promise<TenantRow | null> {
  const result = await tx.query(
    `select ${TENANT_COLUMNS} from "CommunicationOutbox"
     where id = $1 and "tenantId" = $2 and dispatcher = 'COMM_SERVICE' and category = any($3::text[]) and ${COMM_DUE_PREDICATE}
     for no key update skip locked`, [id, tenantId, categories]);
  return asTenant(result.rows[0]);
}

export async function lockTenantRow(tx: Queryable, id: string, tenantId: string, options: { skipLocked: boolean }): Promise<TenantRow | null> {
  const result = await tx.query(
    `select ${TENANT_COLUMNS} from "CommunicationOutbox" where id = $1 and "tenantId" = $2 and dispatcher = 'COMM_SERVICE'
     for no key update${options.skipLocked ? " skip locked" : ""}`, [id, tenantId]);
  return asTenant(result.rows[0]);
}

export async function lockTenantRowByClaim(tx: Queryable, id: string, tenantId: string, claimId: string): Promise<TenantRow | null> {
  const result = await tx.query(
    `select ${TENANT_COLUMNS} from "CommunicationOutbox"
     where id = $1 and "tenantId" = $2 and dispatcher = 'COMM_SERVICE' and "claimId" = $3 and status = 'SENDING'
     for no key update`, [id, tenantId, claimId]);
  return asTenant(result.rows[0]);
}

export async function tenantIsActive(tx: Queryable, tenantId: string): Promise<boolean> {
  const result = await tx.query(`select id from "Tenant" where id = $1 and status = 'ACTIVE' for share`, [tenantId]);
  return (result.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------------------------
// Compare-and-swap writer
// ---------------------------------------------------------------------------------------------
export type RowPatch = {
  status: CommMessageStatus;
  /** undefined: unchanged. */
  errorCode?: string | null;
  clearLease?: boolean;
  /** PLATFORM: sealedPayload = null. Required by the 0171 check for every status but QUEUED/SENDING/UNKNOWN. */
  clearPayload?: boolean;
  /**
   * PLATFORM: payloadConsumedAt = now (payload handed to the current claim, or acceptance).
   * TENANT (review M-1, 0205): payloadHandedOutAt = now (the snapshot handed to the current claim, or acceptance).
   */
  markPayloadConsumed?: boolean;
  nextAttemptAt?: Date;
  /** Provider acceptance: acceptedAt and providerMessageId captured once (never moved). */
  accept?: { providerMessageId: string | null };
  /** Fill a missing provider message id on an already SENT row (early event, then the report). */
  fillProviderMessageId?: string | null;
  /** New claim: claimId, generation + 1, attempts + 1, lease from the database clock. */
  claim?: { claimId: string };
  /** TENANT hold: give back the attempt a claim counted. */
  releaseAttempt?: boolean;
  /** Claim release: the row no longer names a claim (the generation is kept; the next claim adds 1). */
  clearClaim?: boolean;
  /** The p1-4.7 "needs manual decision" flag (PLATFORM; TENANT since P2 WP-J, migration 0188). */
  needsManualDecision?: boolean;
};

export type RowWriteResult = { status: CommMessageStatus; claimId: string | null; generation: number; leaseExpiresAt: Date | null; attempts: number };

const TERMINAL_CLEARS: ReadonlySet<CommMessageStatus> = new Set(["SENT", "FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"]);

/**
 * One guarded UPDATE: it changes the row only if it still has the status, claim id and generation the
 * caller read under its lock. Returns null when nothing matched (the caller treats it as a race).
 */
export async function writeRow(
  tx: Queryable,
  row: CommRow,
  patch: RowPatch,
): Promise<RowWriteResult | null> {
  const platform = row.scope === "PLATFORM";
  const sets: string[] = [`status = $1`, `"updatedAt" = clock_timestamp()`];
  const args: unknown[] = [patch.status];
  const arg = (value: unknown) => { args.push(value); return `$${args.length}`; };
  if (patch.errorCode !== undefined) sets.push(platform ? `"errorCode" = ${arg(patch.errorCode)}` : `error = ${arg(patch.errorCode)}`);
  if (patch.clearLease) sets.push(`"leaseExpiresAt" = null`);
  if (platform && (patch.clearPayload || TERMINAL_CLEARS.has(patch.status))) sets.push(`"sealedPayload" = null`);
  if (patch.markPayloadConsumed) sets.push(platform ? `"payloadConsumedAt" = clock_timestamp()` : `"payloadHandedOutAt" = coalesce("payloadHandedOutAt", clock_timestamp())`);
  if (patch.nextAttemptAt) sets.push(`"nextAttemptAt" = ${arg(patch.nextAttemptAt.toISOString())}::timestamptz`);
  if (patch.accept) {
    sets.push(`"acceptedAt" = coalesce("acceptedAt", clock_timestamp())`);
    sets.push(`"providerMessageId" = coalesce("providerMessageId", ${arg(patch.accept.providerMessageId)})`);
    if (!platform) sets.push(`"sentAt" = coalesce("sentAt", clock_timestamp())`);
  }
  if (patch.fillProviderMessageId) sets.push(`"providerMessageId" = coalesce("providerMessageId", ${arg(patch.fillProviderMessageId)})`);
  if (patch.claim) {
    sets.push(`"claimId" = ${arg(patch.claim.claimId)}`, `"claimGeneration" = "claimGeneration" + 1`, `attempts = attempts + 1`,
      `"leaseExpiresAt" = clock_timestamp() + make_interval(secs => ${COMM_LEASE_SECONDS})`);
    if (platform) sets.push(`"payloadConsumedAt" = null`);
    else sets.push(`"lastAttemptAt" = clock_timestamp()`, `"payloadHandedOutAt" = null`);
  }
  if (patch.releaseAttempt) sets.push(`attempts = greatest(0, attempts - 1)`);
  if (patch.clearClaim && !patch.claim) sets.push(`"claimId" = null`);
  if (patch.needsManualDecision !== undefined) sets.push(`"needsManualDecision" = ${arg(patch.needsManualDecision)}`);

  const where = [`id = ${arg(row.id)}`, `status = ${arg(row.status)}`, `"claimId" is not distinct from ${arg(row.claimId)}`, `"claimGeneration" = ${arg(row.generation)}`];
  if (!platform) where.push(`"tenantId" = ${arg(row.tenantId)}`, `dispatcher = 'COMM_SERVICE'`);
  const result = await tx.query<RowWriteResult>(
    `update ${platform ? `"PlatformMessageIntent"` : `"CommunicationOutbox"`} set ${sets.join(", ")}
     where ${where.join(" and ")}
     returning status, "claimId", "claimGeneration" as generation, "leaseExpiresAt", attempts`, args);
  const written = result.rows[0] ?? null;
  // P2 WP-J: the credit reservation follows the tenant message's status in the SAME transaction
  // (WP-I: capture at acceptance, release on a known failure before acceptance, hold on unknown).
  if (written && !platform && row.status !== written.status) {
    await settleTenantCredits(tx, { tenantId: row.tenantId, outboxId: row.id, creditReservationId: row.creditReservationId }, row.status, written.status, patch.errorCode ?? null);
  }
  return written;
}

// ---------------------------------------------------------------------------------------------
// P2 WP-J: credits follow the message (WP-I contract; intentRef = the outbox id)
// ---------------------------------------------------------------------------------------------
const PRE_ACCEPTANCE_FAILURES: ReadonlySet<CommMessageStatus> = new Set(["FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"]);

/**
 * Moves the WP-I reservation of a tenant message when its status changes. Rows without a reservation
 * (legacy fixtures, rows not written by the intent policy) are left alone. Called inside the caller's
 * transaction (the ledger lock is taken after the message row lock, everywhere: one lock order).
 *   -> SENT                 capture 1 recipient (a HELD reservation: resolveHold accepted)
 *   -> UNKNOWN_ACCEPTANCE   hold (never released blindly)
 *   -> FAILED / SUPPRESSED / CANCELLED / EXPIRED, before acceptance: release
 *   UNKNOWN_ACCEPTANCE -> EXPIRED stays HELD (needsManualDecision); a manual TREAT_AS_FAILED resolves
 *   the hold as failed. A late acceptance after a release is left to the daily reconciliation
 *   (RELEASED_BUT_ACCEPTED): the ledger is never rewritten here.
 */
export async function settleTenantCredits(
  tx: Queryable,
  ref: { tenantId: string; outboxId: string; creditReservationId: string | null },
  from: CommMessageStatus,
  to: CommMessageStatus,
  errorCode: string | null = null,
): Promise<void> {
  if (!ref.creditReservationId || from === to) return;
  const reservation = (await tx.query<{ state: string }>(
    `select state from "CommunicationCreditReservation" where "tenantId" = $1 and "intentRef" = $2`, [ref.tenantId, ref.outboxId])).rows[0];
  if (!reservation) throw new Error("COMM_CREDIT_RESERVATION_MISSING");
  const key = { tenantId: ref.tenantId, intentRef: ref.outboxId };
  if (to === "SENT") {
    if (reservation.state === "HELD") await resolveHold(tx, { ...key, outcome: "accepted", acceptedCount: 1 });
    else if (reservation.state === "RESERVED") await captureCredits(tx, { ...key, acceptedCount: 1 });
    return;
  }
  if (to === "UNKNOWN_ACCEPTANCE") {
    if (reservation.state === "RESERVED") await holdCredits(tx, key);
    return;
  }
  if (!PRE_ACCEPTANCE_FAILURES.has(to)) return;
  if (reservation.state === "HELD") {
    if (to === "FAILED" && errorCode === "MANUAL_TREATED_AS_FAILED") await resolveHold(tx, { ...key, outcome: "failed" });
    return;
  }
  if (reservation.state === "RESERVED") await releaseCredits(tx, key);
}

// ---------------------------------------------------------------------------------------------
// Eligibility (spec §4 order), rechecked under the row lock
// ---------------------------------------------------------------------------------------------
export type Ineligible = {
  code: CommOperationErrorCode;
  /** Terminal status to write, or HOLD (tenant transient: back to QUEUED later, nothing written at claim time). */
  action: "EXPIRED" | "SUPPRESSED" | "CANCELLED" | "HOLD";
};

export type Eligibility = { ok: true } | ({ ok: false } & Ineligible);

/**
 * Platform intents (D23: never a tenant entitlement, module flag, trial or suspension):
 * platform safety (the route setting, chosen once, is still SES for this subject) -> the subject user
 * still exists -> platform suppression -> expiry.
 * A route rolled back to SMTP (or a subject removed from the canary) CANCELS the SES intent: it is
 * never re-sent through SMTP (no dual send); the person can ask again and gets the SMTP path.
 */
export async function platformEligibility(tx: Queryable, row: PlatformRow): Promise<Eligibility> {
  const settings = (await tx.query<{ systemEmailRoute: string; canaryUserIds: string[] }>(
    `select "systemEmailRoute", "canaryUserIds" from "PlatformCommunicationSettings" where id = 'singleton'`)).rows[0]
    ?? { systemEmailRoute: "SMTP", canaryUserIds: [] };
  if (row.route !== "SES") return { ok: false, code: "FEATURE_DISABLED", action: "CANCELLED" };
  if (settings.systemEmailRoute === "SMTP") return { ok: false, code: "FEATURE_DISABLED", action: "CANCELLED" };
  if (settings.systemEmailRoute === "SES_CANARY"
    && !await isPlatformCanarySubject(tx, { systemEmailRoute: "SES_CANARY", canaryUserIds: settings.canaryUserIds }, row.subjectUserId)) {
    return { ok: false, code: "FEATURE_DISABLED", action: "CANCELLED" };
  }
  const subject = await tx.query(`select 1 from "User" where id = $1 and "deletedAt" is null`, [row.subjectUserId]);
  if (!subject.rowCount) return { ok: false, code: "FORBIDDEN", action: "CANCELLED" };
  if (await isPlatformRecipientSuppressed(tx, row.recipient)) return { ok: false, code: "SUPPRESSED", action: "SUPPRESSED" };
  if (!row.expiresAt || new Date(row.expiresAt).getTime() <= new Date(row.dbNow).getTime()) return { ok: false, code: "EXPIRED", action: "EXPIRED" };
  return { ok: true };
}

/** P2 WP-J: what a TENANT claim states (comm-claims.ts puts it on the ClaimedMessage). */
export type TenantClaimBinding = {
  senderId: string;
  fromAddress: string;
  replyTo: string | null;
  domain: string;
  configurationSet: string;
  sesTenantRef: string;
  sesTenantName: string;
};

/**
 * P2 WP-J: the row's entry point, or null when it is missing or unknown. An unknown entry point
 * fails closed at claim (WP-A report §4): it is never treated as INDIVIDUAL.
 */
export function entryPointOf(row: Pick<TenantRow, "entryPoint">): CommunicationEntryPoint | null {
  const value = row.entryPoint;
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(COMMUNICATION_ENTRY_POINTS, value) ? (value as CommunicationEntryPoint) : null;
}

/** Which tenant configuration-set profile a category uses (WP-F E3): marketing -> MKT, else TX. */
export function tenantProfileForCategory(category: string | null): "TX" | "MKT" | null {
  if (category === "MARKETING") return "MKT";
  if (category === "TRANSACTIONAL" || category === "BUSINESS_COMMUNICATION") return "TX";
  return null;
}

/** The sender actor re-read now (role / admin status from the database, never from the intent). */
async function claimActor(tx: Queryable, row: TenantRow) {
  if (row.actorKind === "WORKFLOW" || row.actorKind === "API") return { kind: "AUTOMATION" as const, source: row.actorKind as "WORKFLOW" | "API" };
  if (row.actorKind !== "USER" || !row.createdBy) return null;
  const facts = (await tx.query<{ isTenantAdmin: boolean; isPartner: boolean }>(
    `select coalesce(${TENANT_ADMIN_ROLE_SQL}, false) as "isTenantAdmin", coalesce(r.permissions ->> 'isPartnerRole', 'false') = 'true' as "isPartner"
       from "User" u left join "Role" r on r.id = u."roleId"
      where u.id = $1 and u."tenantId" = $2 and u."deletedAt" is null`, [row.createdBy, row.tenantId])).rows[0];
  if (!facts) return null;
  return { kind: "USER" as const, userId: row.createdBy, isTenantAdmin: facts.isTenantAdmin, isPartner: facts.isPartner };
}

/**
 * Tenant COMM_SERVICE rows, re-checked under the row lock at claim AND in the service's recheck just
 * before each send (both call this). Spec §4 order (P2 WP-J):
 *   1. WP-A gate first (emergency stop -> tenant active -> the entry point's features), on the
 *      database clock. An unknown entry point fails closed.
 *   2. EMAIL, and the links the intent policy writes (snapshot, sender, purpose, reservation).
 *   3. Template approval still holds (existing approval policy enforced at claim, D12).
 *   4. WP-G sender re-resolved for the same actor: it must still be the stored sender, usable now on
 *      a verified domain (drift/removal/SES pause -> held, DOMAIN_UNVERIFIED).
 *   5. WP-F: the workspace's own configuration set for the profile is READY (else held).
 *   6. WP-H recipient eligibility (owner decision 14 Dec 2026): an active suppression or the Do not
 *      Email flag (record flag, address flag, the person's unsubscribe) -> SUPPRESSED; an older stored
 *      code that is neither -> CANCELLED CONSENT_REQUIRED.
 *   7. Expiry.
 * HOLD leaves the message queued (it continues once the cause is gone, or expires); every terminal
 * refusal releases the message's credits (writeRow -> settleTenantCredits).
 */
export async function tenantEligibility(tx: Queryable, row: TenantRow, _settings: CommOperationSettings): Promise<Eligibility & { binding?: TenantClaimBinding }> {
  void _settings;
  const entryPoint = entryPointOf(row);
  if (!entryPoint) return { ok: false, code: "FORBIDDEN", action: "CANCELLED" };
  // P3 WP-3K contract §4.2: the category and the row's sending domain, so a RESTRICTED workspace still
  // lets transactional/business mail through and domain reputation states are exact.
  const gate = await checkTenantCommunicationGate(tx, row.tenantId, entryPoint, new Date(row.dbNow), { category: row.category, domainId: row.sendingDomainId });
  if (!gate.ok) return { ok: false, code: gate.contractCode, action: gate.action };
  if (row.channel !== "EMAIL") return { ok: false, code: "PROVIDER_UNSUPPORTED", action: "CANCELLED" };
  const profile = tenantProfileForCategory(row.category);
  if (!profile || !row.snapshotId || !row.contentSha256 || !row.senderIdentityId || !row.consentPurposeKey || !row.creditReservationId) {
    return { ok: false, code: "FORBIDDEN", action: "CANCELLED" };
  }
  if (row.templateId) {
    const template = (await tx.query<{ approvalStatus: string | null; isActive: boolean | null; required: boolean }>(
      `select t."approvalStatus", t."isActive", coalesce((select m."requireTemplateApproval" from "MessagingSettings" m where m."tenantId" = t."tenantId"), false) as required
         from "CommunicationTemplate" t where t."tenantId" = $1 and t.id = $2`, [row.tenantId, row.templateId])).rows[0];
    if (!template || template.isActive === false || template.approvalStatus === "REJECTED" || (template.required && template.approvalStatus !== "APPROVED")) {
      return { ok: false, code: "APPROVAL_REQUIRED", action: "CANCELLED" };
    }
  }
  const actor = await claimActor(tx, row);
  if (!actor) return { ok: false, code: "FORBIDDEN", action: "CANCELLED" };
  const sender = await resolveSenderForSendNow(tx as TransactionClient, {
    tenantId: row.tenantId, channel: "EMAIL", category: row.category!, requestedSenderId: row.senderIdentityId, actor,
  });
  if (!sender.ok) {
    if (sender.code === "DOMAIN_UNVERIFIED") return { ok: false, code: "DOMAIN_UNVERIFIED", action: "HOLD" };
    if (sender.code === "REPLY_TO_UNVERIFIED") return { ok: false, code: "FORBIDDEN", action: "HOLD" };
    return { ok: false, code: "FORBIDDEN", action: "CANCELLED" };
  }
  if (sender.sender.senderId !== row.senderIdentityId) return { ok: false, code: "FORBIDDEN", action: "CANCELLED" };
  const set = (await tx.query<{ name: string | null; state: string | null; opaqueId: string; sesTenantName: string }>(
    `select cs.name, cs.state, st."opaqueId", st."sesTenantName"
       from "CommunicationDomain" d
       join "CommunicationSesTenant" st on st."tenantId" = d."tenantId" and st.id = d."sesTenantId"
       left join "CommunicationConfigurationSet" cs on cs."tenantId" = d."tenantId" and cs."sesTenantId" = st.id and cs.profile = $3
      where d."tenantId" = $1 and d.id = $2`, [row.tenantId, sender.sender.domainId, profile])).rows[0];
  if (!set || set.state !== "READY" || !set.name) return { ok: false, code: "CONNECTOR_UNHEALTHY", action: "HOLD" };
  const recipient = await evaluateRecipientEligibility({
    scope: "TENANT", tenantId: row.tenantId, channel: "EMAIL", address: row.recipient, purposeKey: row.consentPurposeKey,
    entity: row.entityType && row.entityId ? { entityType: row.entityType, entityId: row.entityId } : null, signInCode: row.signInCode,
  }, tx, new Date(row.dbNow));
  if (!recipient.allowed) {
    if (recipient.code === "SUPPRESSED" || recipient.code === "DO_NOT_EMAIL") return { ok: false, code: "SUPPRESSED", action: "SUPPRESSED" };
    if (recipient.code === "RECIPIENT_INVALID") return { ok: false, code: "FORBIDDEN", action: "CANCELLED" };
    return { ok: false, code: "CONSENT_REQUIRED", action: "CANCELLED" };
  }
  if (row.expiresAt && new Date(row.expiresAt).getTime() <= new Date(row.dbNow).getTime()) return { ok: false, code: "EXPIRED", action: "EXPIRED" };
  return {
    ok: true,
    binding: {
      senderId: sender.sender.senderId,
      fromAddress: sender.sender.fromAddress,
      replyTo: sender.sender.replyTo,
      domain: sender.sender.domain,
      configurationSet: set.name,
      sesTenantRef: set.opaqueId,
      sesTenantName: set.sesTenantName,
    },
  };
}

/** Writes the result of a failed eligibility check. HOLD on a claimed tenant row gives the claim back. */
export async function writeIneligible(tx: Queryable, row: CommRow, failure: Ineligible): Promise<RowWriteResult | null> {
  if (failure.action === "HOLD") {
    // P2 WP-J: a held QUEUED tenant row is pushed back a minute (it stays QUEUED), so the claim does
    // not lock and re-check it on every tick while the cause lasts (stop, drift, set not READY ...).
    if (row.status === "QUEUED" && row.scope === "TENANT") {
      return writeRow(tx, row, { status: "QUEUED", errorCode: failure.code, nextAttemptAt: new Date(new Date(row.dbNow).getTime() + 60_000) });
    }
    if (row.status !== "SENDING") return null;
    return writeRow(tx, row, { status: "QUEUED", clearLease: true, releaseAttempt: true, errorCode: failure.code, nextAttemptAt: new Date(new Date(row.dbNow).getTime() + 60_000) });
  }
  return writeRow(tx, row, { status: failure.action, clearLease: true, clearPayload: true, errorCode: failure.code });
}

/** The open-attempt rule: the row becomes UNKNOWN_ACCEPTANCE (payload kept sealed only until expiry). */
export async function writeUnknownAcceptance(tx: Queryable, row: CommRow, errorCode = "UNKNOWN_ACCEPTANCE_OPEN"): Promise<RowWriteResult | null> {
  return writeRow(tx, row, { status: "UNKNOWN_ACCEPTANCE", clearLease: true, errorCode });
}

// ---------------------------------------------------------------------------------------------
// Evidence -> transition (pure), and its writer
// ---------------------------------------------------------------------------------------------
export type EvidenceDecision =
  /** Change the message. `stale`: acceptance evidence from an earlier claim (always captured). */
  | { kind: "APPLY"; status: CommMessageStatus; accepted: boolean; retryAt: Date | null; errorCode: string | null; stale: boolean; hold?: boolean }
  /** Already applied (repeat report), or an early provider event already made it SENT. */
  | { kind: "DUPLICATE"; status: CommMessageStatus; fillProviderMessageId: string | null }
  /** Non-acceptance evidence from a superseded claim: refused, nothing changes. */
  | { kind: "STALE"; status: CommMessageStatus }
  /** The message is UNKNOWN_ACCEPTANCE and this evidence doesn't prove acceptance: it stays held. */
  | { kind: "HOLD"; status: CommMessageStatus }
  /** Acceptance evidence for a message already closed otherwise (FAILED/EXPIRED/...): no change. */
  | { kind: "SETTLED"; status: CommMessageStatus }
  /** The message is SENT and this evidence contradicts it (non-acceptance, or another provider id): refused, no change. */
  | { kind: "CONFLICT"; status: CommMessageStatus };

type DecisionRow = Pick<RowBase, "status" | "claimId" | "generation" | "attempts" | "expiresAt" | "providerMessageId" | "dbNow"> & {
  /** PLATFORM rows: the route chosen at creation. A SENT SMTP-routed intent was sent through SMTP. */
  route?: string;
};

export function decideFromEvidence(
  row: DecisionRow,
  evidence: CommAttemptEvidence,
  allAttempts: readonly CommAttemptEvidence[],
  options: { maxAttempts?: number; random?: number } = {},
): EvidenceDecision {
  if (evidence.outcome === null) throw new Error("COMM_EVIDENCE_OPEN");
  const sameClaim = row.claimId === evidence.claimId && row.generation === evidence.claimGeneration;
  if (evidence.outcome === "ACCEPTED") {
    if (row.status === "SENT") {
      // Review M-6: a SENT SMTP-routed intent went out through SMTP; SES acceptance for it is a second copy.
      if (row.route === "SMTP") return { kind: "CONFLICT", status: "SENT" };
      // WP-9: an event may have made it SENT first. Same provider message id (or none recorded yet): a no-op.
      if (row.providerMessageId && row.providerMessageId !== evidence.providerMessageId) return { kind: "CONFLICT", status: "SENT" };
      return { kind: "DUPLICATE", status: "SENT", fillProviderMessageId: row.providerMessageId ? null : evidence.providerMessageId };
    }
    if (row.status === "SENDING" || row.status === "QUEUED" || row.status === "UNKNOWN_ACCEPTANCE") {
      return { kind: "APPLY", status: "SENT", accepted: true, retryAt: null, errorCode: null, stale: !sameClaim };
    }
    return { kind: "SETTLED", status: row.status };
  }
  // A SENT message never takes a later UNKNOWN_ACCEPTANCE / TRANSIENT / REJECTED report (WP-9 rule).
  if (row.status === "SENT") return { kind: "CONFLICT", status: row.status };
  if (row.status === "UNKNOWN_ACCEPTANCE") return { kind: "HOLD", status: row.status };
  if (!sameClaim) return { kind: "STALE", status: row.status };
  if (row.status !== "SENDING") return { kind: "DUPLICATE", status: row.status, fillProviderMessageId: null };
  // Another attempt of this message is still open: whatever this one says, that one may have been
  // accepted. Never retry, never fail it: hold it as UNKNOWN_ACCEPTANCE.
  // Open, or a recorded UNKNOWN_ACCEPTANCE (review RELEASE-1): the other attempt may have been accepted.
  const otherOpen = allAttempts.some(item => item.attemptId !== evidence.attemptId && isUnresolvedAttempt(item));
  if (otherOpen) return { kind: "APPLY", status: "UNKNOWN_ACCEPTANCE", accepted: false, retryAt: null, errorCode: "UNKNOWN_ACCEPTANCE_OPEN", stale: false };
  const now = new Date(row.dbNow).getTime();
  // Our side paused/misconfigured: hold (backoff, no budget spent) until recovery or expiry.
  const hold = evidence.outcome === "TRANSIENT" && !!evidence.errorCode && COMM_HOLD_ERROR_CODES.has(evidence.errorCode);
  const retryAt = new Date(now + commTransientRetryDelayMs(hold ? Math.min(row.attempts, 4) : row.attempts, evidence.retryAfterSeconds, options.random));
  const applied = applyAttemptOutcome({
    status: "SENDING", outcome: evidence.outcome, attempts: row.attempts,
    maxAttempts: hold ? Number.MAX_SAFE_INTEGER : options.maxAttempts ?? COMM_MAX_ATTEMPTS,
    retryAt, expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
  });
  if (applied.kind === "REFUSED") return { kind: "DUPLICATE", status: row.status, fillProviderMessageId: null };
  let errorCode = evidence.errorCode;
  if (evidence.outcome === "TRANSIENT" && applied.status === "EXPIRED") errorCode = "EXPIRED";
  else if (evidence.outcome === "TRANSIENT" && applied.status === "FAILED") errorCode = "ATTEMPTS_EXHAUSTED";
  return { kind: "APPLY", status: applied.status, accepted: applied.accepted, retryAt: applied.retryAt, errorCode, stale: false, hold: hold && applied.status === "QUEUED" };
}

/** Review M-2: a tenant message that reached expiry while UNKNOWN_ACCEPTANCE (its credits stay HELD). */
export function isExpiredUnknownTenantRow(row: CommRow): row is TenantRow {
  return row.scope === "TENANT" && row.status === "EXPIRED" && row.error === "UNKNOWN_ACCEPTANCE_EXPIRED";
}

export type EvidenceApplication = { decision: EvidenceDecision; status: CommMessageStatus; applied: boolean };

/** Applies a decision to the locked row. Never inserts, never sends, never touches another row. */
export async function applyEvidence(
  tx: Queryable,
  row: CommRow,
  evidence: CommAttemptEvidence,
  allAttempts: readonly CommAttemptEvidence[],
  options: { maxAttempts?: number; random?: number } = {},
): Promise<EvidenceApplication> {
  const decision = decideFromEvidence(row, evidence, allAttempts, options);
  if (decision.kind === "CONFLICT" || (decision.kind === "SETTLED" && evidence.outcome === "ACCEPTED")) {
    await signalContradictingEvidence(tx, row, evidence, allAttempts, decision.kind);
  }
  // Review M-2: an ACCEPTED result for a tenant message that expired while UNKNOWN_ACCEPTANCE (credits
  // HELD) resolves the hold as accepted (capture). The status stays EXPIRED (never reopened) and the
  // manual-decision flag stays for a person to see; the ledger follows the provider's evidence.
  if (decision.kind === "SETTLED" && evidence.outcome === "ACCEPTED" && isExpiredUnknownTenantRow(row)) {
    await settleTenantCredits(tx, { tenantId: row.tenantId, outboxId: row.id, creditReservationId: row.creditReservationId }, row.status, "SENT");
  }
  if (decision.kind === "DUPLICATE") {
    if (decision.fillProviderMessageId) await writeRow(tx, row, { status: row.status, fillProviderMessageId: decision.fillProviderMessageId, clearPayload: true });
    return { decision, status: row.status, applied: false };
  }
  if (decision.kind !== "APPLY") return { decision, status: row.status, applied: false };
  const patch: RowPatch = { status: decision.status, clearLease: true, errorCode: decision.errorCode };
  if (decision.accepted) {
    patch.accept = { providerMessageId: evidence.providerMessageId };
    patch.markPayloadConsumed = true;
    patch.clearPayload = true;
    patch.errorCode = null;
    patch.needsManualDecision = false;
  }
  if (decision.status === "QUEUED" && decision.retryAt) patch.nextAttemptAt = decision.retryAt;
  // A held message gives back the attempt its claim counted, so a pause never exhausts the budget.
  if (decision.hold) patch.releaseAttempt = true;
  const written = await writeRow(tx, row, patch);
  if (!written) throw new Error("COMM_ROW_CHANGED_UNDER_LOCK");
  return { decision, status: written.status, applied: true };
}

/**
 * Review M-5: evidence the CRM refuses (OUTCOME_CONFLICT) or cannot apply (acceptance for a closed
 * message) never changes the message's status, but it must not vanish either. A warn log (ids and
 * codes only) always; when it shows a possible DOUBLE SEND, a platform intent is also flagged
 * needsManualDecision (surfaced by the p1-4.7 console); tenant rows too since P2 WP-J (migration 0188).
 */
export function isPossibleDoubleSend(row: Pick<CommRow, "status" | "providerMessageId"> & { route?: string }, evidence: CommAttemptEvidence, allAttempts: readonly CommAttemptEvidence[]): boolean {
  if (row.status !== "SENT") return false;
  // A second acceptance with another provider message id, or an SES acceptance of an SMTP-sent intent.
  if (evidence.outcome === "ACCEPTED") return row.route === "SMTP" || (!!row.providerMessageId && row.providerMessageId !== evidence.providerMessageId);
  // Another attempt of an already sent message that may itself have been accepted.
  if (evidence.outcome === "UNKNOWN_ACCEPTANCE") return allAttempts.some(item => item.attemptId !== evidence.attemptId);
  return false;
}

async function signalContradictingEvidence(tx: Queryable, row: CommRow, evidence: CommAttemptEvidence, allAttempts: readonly CommAttemptEvidence[], kind: "CONFLICT" | "SETTLED") {
  const route = row.scope === "PLATFORM" ? row.route : undefined;
  const possibleDoubleSend = isPossibleDoubleSend({ status: row.status, providerMessageId: row.providerMessageId, route }, evidence, allAttempts);
  // P1-4.7 follow-up (done with WP-J): an ACCEPTED result arriving for a row a person already
  // treated as failed contradicts that decision (the message went out): flag it again for review.
  const contradictsManualFailure = evidence.outcome === "ACCEPTED" && row.status === "FAILED"
    && (row.scope === "PLATFORM" ? row.errorCode : row.error) === "MANUAL_TREATED_AS_FAILED";
  let flagged = false;
  // Tenant rows have the flag since P2 WP-J (migration 0188).
  if ((possibleDoubleSend || contradictsManualFailure) && !row.needsManualDecision) {
    flagged = !!await writeRow(tx, row, { status: row.status, needsManualDecision: true });
  }
  logCommOutcomeSignal({
    kind,
    scope: row.scope,
    messageId: row.id,
    attemptId: evidence.attemptId,
    claimGeneration: evidence.claimGeneration,
    rowStatus: row.status,
    outcome: evidence.outcome,
    errorCode: evidence.errorCode,
    possibleDoubleSend,
    flaggedForManualDecision: flagged,
  });
}

export function evidenceMatchesScope(evidence: CommAttemptEvidence, scope: CommScope): boolean {
  return scope === "PLATFORM"
    ? evidence.scope === "PLATFORM" && !!evidence.platformIntentId
    : evidence.scope === "TENANT" && !!evidence.tenantId && !!evidence.outboxId;
}
