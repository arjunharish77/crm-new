import { z } from "zod";
import { TENANT_CONFIGURATION_SET_NAME, TENANT_CONFIGURATION_SET_PROFILES } from "./configuration-sets";
import { COMM_CONTRACT_VERSION } from "./version";

// Communications P2 domain-setup slice (P2_PLAN §6; p2-1 tasks 1.3, 1.4 and 1.6): the two signed
// private operations between the provisioner role and the CRM.
//
//   POST /api/internal/communications/provisioning/claim   ProvisioningClaimRequest  -> ProvisioningClaimResponse
//   POST /api/internal/communications/provisioning/report  ProvisioningReportRequest -> ProvisioningReportResponse
//
// Both are signed with x-comm-signature (signature.ts) and mounted behind the WP-3 wrapper and the
// COMM_INTERNAL_API_ENABLED flag. Every schema is strict: the provisioner never names a tenant; the
// CRM decides the tenant from the claimed job row. The claim returns only what one step needs (opaque
// SES tenant name, domain, MAIL FROM name). The report carries a redacted observation (statuses,
// DKIM tokens, ARNs; never credentials, never provider error text).
//
// Pure helpers at the end (SES tenant naming, platform refusals, drift detection) are shared by the
// CRM and the provisioner so both apply the same rule.
//
// P2 WP-F (p2-1 task 1.5) adds, all optional so a report from before WP-F still parses:
//   claim   ensureConfigurationSets  the CRM asks for the FIRST creation of the workspace's two
//                                    configuration sets (never a re-creation after they were READY)
//   report  observation.configurationSets  what the provisioner saw (or created) for the two sets:
//                                    existence, our tags, sending and reputation metrics, the
//                                    `crm-email-events` destination (topic + the seven types) and the
//                                    tenant association. Null: the provisioner did not look (its
//                                    COMM_TENANT_CONFIGURATION_SETS_ENABLED is off), so nothing changes.
//
// DKIM verification restart (owner approval 14 Dec 2026, G-W6; A2 gains
// ses:PutEmailIdentityDkimAttributes), optional so an older provisioner/CRM still parses:
//   claim   dkimRestart  on a CHECK job for a VERIFICATION_TIMED_OUT domain only:
//                        REQUESTED              the Tenant Admin asked ("Check again"): restart when SES
//                                               shows DKIM FAILED or TEMPORARY_FAILURE;
//                        IF_DKIM_RECORDS_FOUND  a scheduled check: restart only if, in addition, every
//                                               DKIM CNAME now resolves to the value SES gave (advisory DNS).
//                        The CRM sends it at most once per DKIM_RESTART_MIN_INTERVAL_MS per domain.
//   report  steps[] RESTART_DKIM  UPDATED when PutEmailIdentityDkimAttributes (SigningEnabled=true) was
//                        called; SKIPPED with a code otherwise. Nothing is ever deleted.

const contractVersion = z.literal(COMM_CONTRACT_VERSION);
const opaqueId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_:.-]+$/);
const generation = z.number().int().min(1).max(2_147_483_647);
const timestamp = z.iso.datetime({ offset: true });
const stableCode = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const domainName = z.string().min(3).max(253).regex(/^[a-z0-9.-]+$/);
const arn = z.string().min(20).max(512).regex(/^arn:aws:ses:[a-z0-9-]+:[0-9]{12}:[A-Za-z0-9/_.:@+=-]+$/);

/** Exactly the SES tenant names the provisioner may create or read (p2-1 §1, E2). */
export const SES_TENANT_NAME_PREFIX = "unnatify-prod-tenant-";
export const SES_TENANT_OPAQUE_ID = /^[a-z0-9]{12}$/;
export const SES_TENANT_NAME = /^unnatify-prod-tenant-[a-z0-9]{12}$/;
/** The only region the provisioner works in (spec §7, P0-35). */
export const PROVISIONING_REGION = "ap-south-1";
/** Platform resources the application never creates, reads for adoption, changes or associates. */
export const PLATFORM_SES_NAME_PATTERNS: readonly RegExp[] = Object.freeze([/^unnatify-platform/i, /^unnatify-prod-platform-/i]);
export const PLATFORM_DOMAINS: readonly string[] = Object.freeze(["unnatify.com"]);

export const PROVISIONING_JOB_KINDS = ["PROVISION", "CHECK", "REPAIR"] as const;
export type ProvisioningJobKind = (typeof PROVISIONING_JOB_KINDS)[number];

/** Repairs a REPAIR job may perform. Nothing else; in particular never a delete. */
export const PROVISIONING_REPAIRS = ["REASSOCIATE", "REPUT_MAIL_FROM"] as const;
export type ProvisioningRepair = (typeof PROVISIONING_REPAIRS)[number];

export const ProvisioningClaimRequest = z.strictObject({
  contractVersion,
  workload: z.literal("provisioning"),
  max: z.number().int().min(1).max(10),
});

export const ProvisioningTarget = z.strictObject({
  awsAccountId: z.string().regex(/^[0-9]{12}$/),
  region: z.literal(PROVISIONING_REGION),
  sesTenantName: z.string().regex(SES_TENANT_NAME),
  tenantOpaqueId: z.string().regex(SES_TENANT_OPAQUE_ID),
  domain: domainName,
  mailFromDomain: domainName,
  identityArn: arn.nullable(),
});

/** DKIM verification restart modes a CHECK claim may carry (see the header). */
export const DKIM_RESTART_MODES = ["REQUESTED", "IF_DKIM_RECORDS_FOUND"] as const;
export type DkimRestartMode = (typeof DKIM_RESTART_MODES)[number];
/** SES DKIM statuses after which re-enabling signing restarts verification (SES v2 semantics). */
export const DKIM_RESTARTABLE_STATUSES: readonly string[] = Object.freeze(["FAILED", "TEMPORARY_FAILURE"]);

export const ProvisioningClaimedJob = z.strictObject({
  jobId: opaqueId,
  claimId: opaqueId,
  claimGeneration: generation,
  leaseExpiresAt: timestamp,
  kind: z.enum(PROVISIONING_JOB_KINDS),
  target: ProvisioningTarget,
  /** True when the CRM last saw the domain verified: a CHECK then looks for drift. */
  expectVerified: z.boolean(),
  repairs: z.array(z.enum(PROVISIONING_REPAIRS)).max(PROVISIONING_REPAIRS.length),
  /**
   * WP-F: true while one of the workspace's configuration sets has never been READY. The provisioner
   * then creates what is missing (set, destination, association) instead of only reading. Absent or
   * false: configuration sets are only read (drift detection), never created.
   */
  ensureConfigurationSets: z.boolean().optional(),
  /**
   * DKIM restart (CHECK jobs only; absent = no restart). The provisioner reads the identity first and
   * calls PutEmailIdentityDkimAttributes only for DKIM FAILED / TEMPORARY_FAILURE on an identity with
   * our tags; IF_DKIM_RECORDS_FOUND also needs every DKIM CNAME to resolve to SES's value.
   */
  dkimRestart: z.enum(DKIM_RESTART_MODES).optional(),
});

export const ProvisioningClaimResponse = z.strictObject({
  contractVersion,
  jobs: z.array(ProvisioningClaimedJob).max(10),
});

export const DKIM_STATUSES = ["PENDING", "SUCCESS", "FAILED", "TEMPORARY_FAILURE", "NOT_STARTED"] as const;
export const MAIL_FROM_STATUSES = ["PENDING", "SUCCESS", "FAILED", "TEMPORARY_FAILURE"] as const;
export const STEP_RESULTS = ["CREATED", "REUSED", "UPDATED", "SKIPPED", "FAILED"] as const;
export const PROVISIONING_STEPS = [
  "ENSURE_TENANT",
  "ENSURE_IDENTITY",
  "ENSURE_MAIL_FROM",
  "ENSURE_ASSOCIATION",
  "READ_IDENTITY",
  "REPAIR",
  // WP-F, once per configuration set.
  "ENSURE_CONFIGURATION_SET",
  "ENSURE_EVENT_DESTINATION",
  "ENSURE_CONFIGURATION_SET_ASSOCIATION",
  "READ_CONFIGURATION_SET",
  // DKIM verification restart (CHECK jobs carrying dkimRestart).
  "RESTART_DKIM",
] as const;
/** Steps per report: the domain's six plus four for each of the two configuration sets, with headroom. */
export const PROVISIONING_MAX_STEPS = 20;

/** WP-F: what the provisioner saw for one tenant configuration set (no provider text, no credentials). */
export const ConfigurationSetObservation = z.strictObject({
  name: z.string().regex(TENANT_CONFIGURATION_SET_NAME),
  profile: z.enum(TENANT_CONFIGURATION_SET_PROFILES),
  exists: z.boolean(),
  /** Our four tags for THIS workspace's opaque id. False: never adopted, never changed. */
  tagsOk: z.boolean(),
  sendingEnabled: z.boolean().nullable(),
  reputationMetricsEnabled: z.boolean().nullable(),
  /** The `crm-email-events` destination; null when the set does not exist or was not read. */
  eventDestination: z
    .strictObject({
      present: z.boolean(),
      enabled: z.boolean(),
      /** SNS destination = the configured topic ARN. */
      topicMatches: z.boolean(),
      /** Exactly the seven published types (no OPEN/CLICK/SUBSCRIPTION). */
      eventTypesMatch: z.boolean(),
      /** Destinations on the set other than ours (could copy events elsewhere). */
      otherDestinations: z.number().int().min(0).max(20),
    })
    .nullable(),
  /** Confirmed by ListTenantResources; null when not read (no SES tenant yet). */
  associationPresent: z.boolean().nullable(),
  /** Why this set's steps stopped (a stable code), or null. Never fails the domain's job. */
  errorCode: stableCode.nullable(),
  /** REVIEW_REQUIRED when the set exists without our tags; FAILED/TRANSIENT when a call failed. */
  outcome: z.enum(["OK", "REVIEW_REQUIRED", "FAILED", "TRANSIENT", "SKIPPED"]),
});
export type ConfigurationSetObservation = z.infer<typeof ConfigurationSetObservation>;

export const ProvisioningObservation = z.strictObject({
  sesTenant: z
    .strictObject({ name: z.string().regex(SES_TENANT_NAME), arn: arn.nullable(), sendingStatus: z.string().max(32).regex(/^[A-Z_]*$/).nullable() })
    .nullable(),
  identity: z
    .strictObject({
      exists: z.boolean(),
      arn: arn.nullable(),
      verifiedForSending: z.boolean(),
      dkimStatus: z.enum(DKIM_STATUSES).nullable(),
      dkimTokens: z.array(z.string().regex(/^[a-z0-9]{16,64}$/)).max(5),
      signingHostedZone: z.string().max(253).regex(/^[a-z0-9.-]*$/).nullable(),
      signingKeyLength: z.string().max(32).regex(/^[A-Z0-9_]*$/).nullable(),
      mailFromDomain: domainName.nullable(),
      mailFromStatus: z.enum(MAIL_FROM_STATUSES).nullable(),
      behaviorOnMxFailure: z.string().max(32).regex(/^[A-Z_]*$/).nullable(),
      tagsOk: z.boolean(),
    })
    .nullable(),
  association: z.strictObject({ present: z.boolean() }).nullable(),
  steps: z.array(z.strictObject({ step: z.enum(PROVISIONING_STEPS), result: z.enum(STEP_RESULTS), code: stableCode.optional() })).max(PROVISIONING_MAX_STEPS),
  driftCodes: z.array(stableCode).max(12),
  /** WP-F: one entry per tenant configuration set (TX, MKT); null or absent = not read. */
  configurationSets: z.array(ConfigurationSetObservation).max(TENANT_CONFIGURATION_SET_PROFILES.length).nullable().optional(),
});

export const PROVISIONING_OUTCOMES = ["SUCCEEDED", "TRANSIENT", "FAILED", "REVIEW_REQUIRED"] as const;
export type ProvisioningOutcome = (typeof PROVISIONING_OUTCOMES)[number];

export const ProvisioningReportRequest = z.strictObject({
  contractVersion,
  jobId: opaqueId,
  claimId: opaqueId,
  claimGeneration: generation,
  outcome: z.enum(PROVISIONING_OUTCOMES),
  errorCode: stableCode.optional(),
  retryAfterSeconds: z.number().int().min(1).max(86_400).optional(),
  observedAt: timestamp,
  observation: ProvisioningObservation,
});

export const ProvisioningReportResponse = z.strictObject({
  contractVersion,
  accepted: z.boolean(),
  /** NOOP: a repeated report for a job already finished by the same claim. */
  result: z.enum(["APPLIED", "NOOP"]),
  domainState: z.string().regex(/^[A-Z_]{2,40}$/),
});

/** Codes the CRM answers with (HTTP 409/422 bodies `{ code }`). */
export const PROVISIONING_REFUSALS = ["CLAIM_NOT_FOUND", "CLAIM_SUPERSEDED", "CLAIM_EXPIRED", "JOB_NOT_CLAIMED", "INVALID_REQUEST"] as const;

export type ProvisioningClaimRequest = z.infer<typeof ProvisioningClaimRequest>;
export type ProvisioningTarget = z.infer<typeof ProvisioningTarget>;
export type ProvisioningClaimedJob = z.infer<typeof ProvisioningClaimedJob>;
export type ProvisioningClaimResponse = z.infer<typeof ProvisioningClaimResponse>;
export type ProvisioningObservation = z.infer<typeof ProvisioningObservation>;
export type ProvisioningReportRequest = z.infer<typeof ProvisioningReportRequest>;
export type ProvisioningReportResponse = z.infer<typeof ProvisioningReportResponse>;
export type DkimStatus = (typeof DKIM_STATUSES)[number];
export type MailFromStatus = (typeof MAIL_FROM_STATUSES)[number];

// ---------------------------------------------------------------- shared pure rules

export function sesTenantNameFor(opaqueId: string): string {
  if (!SES_TENANT_OPAQUE_ID.test(opaqueId)) throw new Error("SES_TENANT_OPAQUE_ID_INVALID");
  return `${SES_TENANT_NAME_PREFIX}${opaqueId}`;
}

export function isPlatformSesName(name: string): boolean {
  return PLATFORM_SES_NAME_PATTERNS.some(pattern => pattern.test(name));
}

/** True for a platform domain or any name under one (unnatify.com, auth.unnatify.com, ...). */
export function isPlatformDomain(domain: string): boolean {
  const name = domain.trim().toLowerCase().replace(/\.$/, "");
  return PLATFORM_DOMAINS.some(platform => name === platform || name.endsWith(`.${platform}`));
}

export const DRIFT_CODES = [
  "IDENTITY_MISSING",
  "DKIM_NOT_SUCCESS",
  "MAIL_FROM_NOT_SUCCESS",
  "MAIL_FROM_CHANGED",
  "ASSOCIATION_MISSING",
  "TAGS_CHANGED",
  "NOT_VERIFIED_FOR_SENDING",
  "SES_TENANT_PAUSED",
] as const;
export type DriftCode = (typeof DRIFT_CODES)[number];

/**
 * Read-only drift report (p2-1 task 1.6): what differs between a verified domain's expected state
 * and what SES shows now. Empty means "still verified". Never decides a repair by itself.
 */
export function detectDrift(expected: { mailFromDomain: string }, observation: Pick<ProvisioningObservation, "identity" | "association" | "sesTenant">): DriftCode[] {
  const codes = new Set<DriftCode>();
  const identity = observation.identity;
  if (!identity || !identity.exists) return ["IDENTITY_MISSING"];
  if (identity.dkimStatus !== "SUCCESS") codes.add("DKIM_NOT_SUCCESS");
  if (identity.mailFromDomain !== expected.mailFromDomain) codes.add("MAIL_FROM_CHANGED");
  else if (identity.mailFromStatus !== "SUCCESS") codes.add("MAIL_FROM_NOT_SUCCESS");
  if (!identity.tagsOk) codes.add("TAGS_CHANGED");
  if (!identity.verifiedForSending) codes.add("NOT_VERIFIED_FOR_SENDING");
  if (observation.association && !observation.association.present) codes.add("ASSOCIATION_MISSING");
  const sending = observation.sesTenant?.sendingStatus;
  if (sending && sending !== "ENABLED") codes.add("SES_TENANT_PAUSED");
  return DRIFT_CODES.filter(code => codes.has(code));
}

/** The repairs that are safe for a drift report: re-association and re-putting the registered MAIL FROM. */
export function safeRepairsFor(drift: readonly string[]): ProvisioningRepair[] {
  const repairs: ProvisioningRepair[] = [];
  if (drift.includes("ASSOCIATION_MISSING")) repairs.push("REASSOCIATE");
  if (drift.includes("MAIL_FROM_CHANGED")) repairs.push("REPUT_MAIL_FROM");
  return repairs;
}

// ---------------------------------------------------------------- WP-F: configuration-set drift

export const CONFIGURATION_SET_DRIFT_CODES = [
  "CONFIGURATION_SET_MISSING",
  "CONFIGURATION_SET_TAGS_CHANGED",
  "CONFIGURATION_SET_SENDING_DISABLED",
  "CONFIGURATION_SET_REPUTATION_METRICS_OFF",
  "EVENT_DESTINATION_MISSING",
  "EVENT_DESTINATION_DISABLED",
  "EVENT_DESTINATION_TOPIC_CHANGED",
  "EVENT_DESTINATION_TYPES_CHANGED",
  "EVENT_DESTINATION_UNEXPECTED",
  "CONFIGURATION_SET_ASSOCIATION_MISSING",
] as const;
export type ConfigurationSetDriftCode = (typeof CONFIGURATION_SET_DRIFT_CODES)[number];

/**
 * Read-only drift report for one tenant configuration set. The expected state is: it exists, carries
 * our tags, sending on, reputation metrics on, exactly one destination (ours) to the topic with the
 * seven types and enabled, associated with the workspace's SES tenant. Empty means READY. Never decides a repair: WP-F
 * creates a set only the first time (claim `ensureConfigurationSets`), never after it was READY.
 */
export function detectConfigurationSetDrift(observation: ConfigurationSetObservation): ConfigurationSetDriftCode[] {
  if (!observation.exists) return ["CONFIGURATION_SET_MISSING"];
  const codes = new Set<ConfigurationSetDriftCode>();
  if (!observation.tagsOk) codes.add("CONFIGURATION_SET_TAGS_CHANGED");
  // SES's default for sending is enabled, so only an explicit false is drift; reputation metrics default
  // to off, so they must be explicitly on.
  if (observation.sendingEnabled === false) codes.add("CONFIGURATION_SET_SENDING_DISABLED");
  if (observation.reputationMetricsEnabled !== true) codes.add("CONFIGURATION_SET_REPUTATION_METRICS_OFF");
  const destination = observation.eventDestination;
  if (!destination || !destination.present) codes.add("EVENT_DESTINATION_MISSING");
  else {
    if (!destination.enabled) codes.add("EVENT_DESTINATION_DISABLED");
    if (!destination.topicMatches) codes.add("EVENT_DESTINATION_TOPIC_CHANGED");
    if (!destination.eventTypesMatch) codes.add("EVENT_DESTINATION_TYPES_CHANGED");
  }
  if (destination && destination.otherDestinations > 0) codes.add("EVENT_DESTINATION_UNEXPECTED");
  if (observation.associationPresent !== true) codes.add("CONFIGURATION_SET_ASSOCIATION_MISSING");
  return CONFIGURATION_SET_DRIFT_CODES.filter(code => codes.has(code));
}
