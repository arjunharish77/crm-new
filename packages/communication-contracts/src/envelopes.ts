import { z } from "zod";
import { CommErrorCodeSchema } from "./errors";
import { COMM_CONTRACT_VERSION } from "./version";
import { COMM_CLAIMABLE_WORKLOADS } from "./workloads";

// Request/response envelopes of the signed private operations (G2 §4.2; shapes from p1-2 Tasks
// P1-2.4/P1-2.5). Every schema is strict: an unknown field (for example a `tenantId` override) is
// rejected, because tenant and actor always come from the claimed CRM row, never from the caller.
// Contract version 1 is a draft until WP-5 implements the operations; change it there, not ad hoc.

const contractVersion = z.literal(COMM_CONTRACT_VERSION);
const opaqueId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_:.-]+$/);
const generation = z.number().int().min(1).max(2_147_483_647);
const timestamp = z.iso.datetime({ offset: true });
const workload = z.enum(COMM_CLAIMABLE_WORKLOADS);
const address = z.string().min(3).max(320);
const stableCode = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);

export const ClaimRequest = z.strictObject({
  contractVersion,
  workload,
  batchSize: z.number().int().min(1).max(25),
  // P2 WP-J: the sender asks for tenant rows only while its tenant adapter is usable
  // (COMM_TENANT_SEND_ENABLED=true and the tenant credential file readable). Absent = false, so an
  // older sender never receives a tenant claim. The CRM also needs COMM_TENANT_DISPATCH_ENABLED.
  includeTenant: z.boolean().optional(),
});

export const ClaimedContent = z.strictObject({
  subject: z.string().max(998),
  html: z.string(),
  text: z.string(),
});

// P2 WP-J: what a TENANT claim states about its workspace, taken from the claimed CRM row and the
// workspace's own registry rows (never from a caller): the CRM tenant id (comm.attempt needs it: the
// attempt's composite foreign key to the outbox row), the workspace's SES tenant (opaque id and name)
// and the verified From domain(s) the tenant adapter may send from. Requests still never carry a
// tenant id (every request schema is strict).
export const TENANT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const ClaimedTenant = z.strictObject({
  tenantId: z.string().regex(TENANT_ID_PATTERN),
  sesTenantRef: z.string().regex(/^[a-z0-9]{12}$/),
  sesTenantName: z.string().regex(/^unnatify-prod-tenant-[a-z0-9]{12}$/),
  verifiedDomains: z.array(z.string().min(3).max(253).regex(/^[a-z0-9.-]+$/)).min(1).max(10),
});

export const ClaimedMessage = z.strictObject({
  claimId: opaqueId,
  generation,
  leaseExpiresAt: timestamp,
  scope: z.enum(["PLATFORM", "TENANT"]),
  intentRef: opaqueId,
  workload,
  channel: z.literal("EMAIL"),
  recipient: address,
  sender: z.strictObject({ from: address, replyTo: address.optional() }),
  configurationSet: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  correlation: z.strictObject({ intentRef: opaqueId, attemptHint: z.number().int().min(0).max(1000) }),
  expiresAt: timestamp,
  hasSealedPayload: z.boolean(),
  // Platform intents never carry content (the service fetches the sealed payload once). P2 WP-J:
  // tenant claims don't either; their payload is the sealed WP-K snapshot, fetched once per claim.
  content: ClaimedContent.optional(),
  // P2 WP-J: required for TENANT claims, absent for PLATFORM claims.
  tenant: ClaimedTenant.optional(),
}).superRefine((value, ctx) => {
  if ((value.scope === "TENANT") !== (value.tenant !== undefined)) {
    ctx.addIssue({ code: "custom", message: "tenant binding iff TENANT scope", path: ["tenant"] });
  }
});

export const ClaimResponse = z.strictObject({
  contractVersion,
  claims: z.array(ClaimedMessage).max(25),
});

export const EligibilityRequest = z.strictObject({ contractVersion, claimId: opaqueId, generation });
export const EligibilityResponse = z.strictObject({
  contractVersion,
  ok: z.boolean(),
  errorCode: CommErrorCodeSchema.optional(),
});

export const PayloadRequest = z.strictObject({ contractVersion, claimId: opaqueId, generation });
// P2 WP-J: a tenant payload is the stored snapshot (WP-K), so it also carries the exact header values
// that were snapshotted: the From display form, Reply-To and the RFC 8058 List-Unsubscribe pair. Platform
// payloads never have it (their From / Reply-To come from the service's own settings).
export const ONE_CLICK_POST_VALUE = "List-Unsubscribe=One-Click";
export const PayloadHeaders = z.strictObject({
  from: z.string().min(3).max(420).regex(/^[^\r\n\0]+$/),
  replyTo: z.string().min(3).max(320).regex(/^[^\r\n\0\s,]+$/).optional(),
  listUnsubscribe: z.string().regex(/^<https:\/\/[^\s<>]{1,1990}>$/).optional(),
  listUnsubscribePost: z.literal(ONE_CLICK_POST_VALUE).optional(),
});
export const PayloadResponse = z.strictObject({ contractVersion, ...ClaimedContent.shape, headers: PayloadHeaders.optional() });

export const COMM_ATTEMPT_OUTCOMES = ["ACCEPTED", "REJECTED", "TRANSIENT", "UNKNOWN_ACCEPTANCE"] as const;
export const OutcomeReport = z.strictObject({
  contractVersion,
  claimId: opaqueId,
  generation,
  attemptId: opaqueId,
  outcome: z.enum(COMM_ATTEMPT_OUTCOMES),
  providerMessageId: z.string().min(1).max(256).optional(),
  errorCode: stableCode.optional(),
  retryAfterSeconds: z.number().int().min(0).max(86_400).optional(),
});

// The outcome operation's answer (WP-5): the message status after the report, whether this report
// changed it, and whether the same evidence had already been applied.
export const COMM_MESSAGE_STATUSES = ["QUEUED", "SENDING", "SENT", "FAILED", "SUPPRESSED", "CANCELLED", "UNKNOWN_ACCEPTANCE", "EXPIRED"] as const;
export const OutcomeResponse = z.strictObject({
  contractVersion,
  status: z.enum(COMM_MESSAGE_STATUSES),
  applied: z.boolean(),
  duplicate: z.boolean(),
});

// Claim release (WP-5 release, 2026-12-13): the sender hands a claim back when it stops BEFORE any
// comm.attempt row exists for it (limiter denial, quota pause, draining), so the message is re-queued
// promptly instead of waiting out its 5-minute lease. The attempt budget is not spent. The CRM refuses
// a release once an attempt exists for the claim generation (it may have been sent) or once the claim
// has fetched its sealed payload (PAYLOAD_CONSUMED: no second plaintext copy for a later claim).
//   RATE_LIMITED    the limiter's wait would run past the lease
//   QUOTA_PAUSED    the daily quota is exhausted for this class
//   SENDER_PAUSED   no safe capacity (quota unknown, sending disabled, zero rate)
//   NOT_READY       the limiter is not ready (Redis unavailable, usage rebuild pending)
//   DRAINING        this sender is shutting down
export const COMM_RELEASE_REASONS = ["RATE_LIMITED", "QUOTA_PAUSED", "SENDER_PAUSED", "NOT_READY", "DRAINING"] as const;
export const ReleaseRequest = z.strictObject({ contractVersion, claimId: opaqueId, generation, reason: z.enum(COMM_RELEASE_REASONS) });
// `released`: the row went back to QUEUED. false with a status: the claim was valid but the message was
// closed instead (EXPIRED). Fence failures and an existing attempt are refusals (409), not answers.
export const ReleaseResponse = z.strictObject({ contractVersion, released: z.boolean(), status: z.enum(COMM_MESSAGE_STATUSES) });

export const PingRequest = z.strictObject({ contractVersion });
// `version` is the CRM build (CRM_VERSION, or "unknown"); `serverTime` lets the service see clock skew.
export const PingResponse = z.strictObject({
  ok: z.literal(true),
  version: z.string().min(1).max(64).regex(/^[A-Za-z0-9._:+-]+$/),
  contractVersion,
  serverTime: timestamp,
});

export type ClaimRequest = z.infer<typeof ClaimRequest>;
export type ClaimedMessage = z.infer<typeof ClaimedMessage>;
export type ClaimedTenant = z.infer<typeof ClaimedTenant>;
export type PayloadHeaders = z.infer<typeof PayloadHeaders>;
export type ClaimResponse = z.infer<typeof ClaimResponse>;
export type EligibilityRequest = z.infer<typeof EligibilityRequest>;
export type EligibilityResponse = z.infer<typeof EligibilityResponse>;
export type PayloadRequest = z.infer<typeof PayloadRequest>;
export type PayloadResponse = z.infer<typeof PayloadResponse>;
export type OutcomeReport = z.infer<typeof OutcomeReport>;
export type OutcomeResponse = z.infer<typeof OutcomeResponse>;
export type CommAttemptOutcome = (typeof COMM_ATTEMPT_OUTCOMES)[number];
export type CommReleaseReason = (typeof COMM_RELEASE_REASONS)[number];
export type ReleaseRequest = z.infer<typeof ReleaseRequest>;
export type ReleaseResponse = z.infer<typeof ReleaseResponse>;
export type PingRequest = z.infer<typeof PingRequest>;
export type PingResponse = z.infer<typeof PingResponse>;
