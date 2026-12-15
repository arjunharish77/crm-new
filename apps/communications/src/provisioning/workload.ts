import { COMM_CONTRACT_VERSION } from "../../../../packages/communication-contracts/src/version";
import {
  detectDrift,
  PROVISIONING_MAX_STEPS,
  type ConfigurationSetObservation,
  type ProvisioningClaimedJob,
  type ProvisioningClaimRequest,
  type ProvisioningClaimResponse,
  type ProvisioningObservation,
  type ProvisioningReportRequest,
  type ProvisioningReportResponse,
} from "../../../../packages/communication-contracts/src/provisioning";
import type { Logger } from "../log";
import type { ProvisioningAdapter, StepRecord } from "./adapter";
import { ProvisioningStepError } from "./errors";
import type { SesIdentityView, SesTenantView } from "./ses-client";

// P2 domain-setup slice: the provisioning workload (p2-1 tasks 1.4 and 1.6). One cycle claims due
// jobs from the CRM, runs each job's steps through the create/read-only adapter, and reports a
// redacted observation. The CRM decides states, schedules and repairs; this side only acts in SES
// and describes what it saw.
//
//   PROVISION  ensure tenant -> ensure identity (Easy DKIM 2048) -> ensure MAIL FROM -> ensure association -> read
//   CHECK      read only: tenant, identity, association list; drift report when the CRM expects "verified"
//   REPAIR     only the repairs the CRM listed (REASSOCIATE, REPUT_MAIL_FROM), then read. Never creates a
//              tenant or identity, never deletes.
//
// P2 WP-F: after the domain's steps, every job also reads the workspace's two configuration sets
// (when this provisioner has them enabled) and, only when the CRM set `ensureConfigurationSets`,
// creates what is missing (set, destination, association). Their result is reported per set in
// observation.configurationSets and never changes the job's outcome.
//
// DKIM verification restart (owner approval 14 Dec 2026, G-W6): a CHECK job whose claim carries
// `dkimRestart` first runs the adapter's restartDkimIfNeeded (read; restart only on DKIM FAILED /
// TEMPORARY_FAILURE of our own identity; scheduled restarts also need the DKIM CNAMEs in DNS), then
// reads as usual, so the report shows the status SES gives right after the restart. Other job kinds
// ignore the field.

export interface ProvisioningCrmClient {
  claim(request: ProvisioningClaimRequest): Promise<ProvisioningClaimResponse>;
  report(request: ProvisioningReportRequest): Promise<ProvisioningReportResponse>;
}

/** A refusal from the CRM (stale claim, invalid body...): the job is dropped, never retried here. */
export class CrmOperationError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "CrmOperationError";
  }
}

function tenantObservation(tenant: SesTenantView | null, name: string): ProvisioningObservation["sesTenant"] {
  if (!tenant) return { name, arn: null, sendingStatus: null };
  return { name, arn: tenant.arn, sendingStatus: tenant.sendingStatus && /^[A-Z_]{1,32}$/.test(tenant.sendingStatus) ? tenant.sendingStatus : null };
}

const DKIM = new Set(["PENDING", "SUCCESS", "FAILED", "TEMPORARY_FAILURE", "NOT_STARTED"]);
const MAIL_FROM = new Set(["PENDING", "SUCCESS", "FAILED", "TEMPORARY_FAILURE"]);
const upperOrNull = (value: string | null) => (value && /^[A-Z0-9_]{1,32}$/.test(value) ? value : null);

function identityObservation(identity: SesIdentityView | null, arn: string, tagsOk: boolean): ProvisioningObservation["identity"] {
  if (!identity) {
    return { exists: false, arn: null, verifiedForSending: false, dkimStatus: null, dkimTokens: [], signingHostedZone: null, signingKeyLength: null, mailFromDomain: null, mailFromStatus: null, behaviorOnMxFailure: null, tagsOk: false };
  }
  return {
    exists: true,
    arn,
    verifiedForSending: identity.verifiedForSending,
    dkimStatus: identity.dkimStatus && DKIM.has(identity.dkimStatus) ? (identity.dkimStatus as NonNullable<ProvisioningObservation["identity"]>["dkimStatus"]) : null,
    dkimTokens: identity.dkimTokens.filter(token => /^[a-z0-9]{16,64}$/.test(token)).slice(0, 5),
    signingHostedZone: identity.signingHostedZone && /^[a-z0-9.-]{1,253}$/.test(identity.signingHostedZone) ? identity.signingHostedZone : null,
    signingKeyLength: upperOrNull(identity.signingKeyLength),
    mailFromDomain: identity.mailFromDomain && /^[a-z0-9.-]{3,253}$/.test(identity.mailFromDomain) ? identity.mailFromDomain : null,
    mailFromStatus: identity.mailFromStatus && MAIL_FROM.has(identity.mailFromStatus) ? (identity.mailFromStatus as NonNullable<ProvisioningObservation["identity"]>["mailFromStatus"]) : null,
    behaviorOnMxFailure: upperOrNull(identity.behaviorOnMxFailure),
    tagsOk,
  };
}

/** Runs one claimed job and returns the report to send (never throws for SES errors). */
export async function runProvisioningJob(job: ProvisioningClaimedJob, adapter: ProvisioningAdapter, now: () => Date = () => new Date()): Promise<ProvisioningReportRequest> {
  const target = job.target;
  const steps: StepRecord[] = [];
  let tenant: SesTenantView | null = null;
  let identity: SesIdentityView | null = null;
  let association: boolean | null = null;
  let configurationSets: ConfigurationSetObservation[] | null = null;
  const identityArn = adapter.identityArn(target);
  const observation = (): ProvisioningObservation => {
    const tagsOk = identity ? adapter.tagsOk(identity, target) : false;
    const base: ProvisioningObservation = {
      sesTenant: tenant || job.kind !== "PROVISION" ? tenantObservation(tenant, target.sesTenantName) : null,
      identity: identityObservation(identity, identityArn, tagsOk),
      association: association === null ? null : { present: association },
      steps: steps.slice(0, PROVISIONING_MAX_STEPS),
      driftCodes: [],
      configurationSets,
    };
    if (job.expectVerified) base.driftCodes = detectDrift({ mailFromDomain: target.mailFromDomain }, base);
    return base;
  };
  const report = (outcome: ProvisioningReportRequest["outcome"], extra: { errorCode?: string; retryAfterSeconds?: number } = {}): ProvisioningReportRequest => ({
    contractVersion: COMM_CONTRACT_VERSION,
    jobId: job.jobId,
    claimId: job.claimId,
    claimGeneration: job.claimGeneration,
    outcome,
    ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
    ...(extra.retryAfterSeconds ? { retryAfterSeconds: extra.retryAfterSeconds } : {}),
    observedAt: now().toISOString(),
    observation: observation(),
  });

  try {
    adapter.refuse(target);
    if (job.kind === "PROVISION") {
      const ensuredTenant = await adapter.ensureTenant(target);
      tenant = ensuredTenant.tenant;
      steps.push(ensuredTenant.step);
      const ensuredIdentity = await adapter.ensureIdentity(target);
      identity = ensuredIdentity.identity;
      steps.push(ensuredIdentity.step);
      steps.push(await adapter.ensureMailFrom(target, identity));
      steps.push(await adapter.ensureAssociation(target, identityArn));
      association = true;
    } else {
      tenant = await adapter.readTenant(target);
      if (job.kind === "REPAIR") {
        const current = await adapter.readIdentity(target);
        if (current && adapter.tagsOk(current, target)) {
          for (const repair of job.repairs) {
            if (repair === "REASSOCIATE" && tenant) steps.push({ ...(await adapter.ensureAssociation(target, identityArn)), step: "REPAIR" });
            if (repair === "REPUT_MAIL_FROM") {
              await adapter.putMailFrom(target);
              steps.push({ step: "REPAIR", result: "UPDATED" });
            }
          }
        } else {
          steps.push({ step: "REPAIR", result: "SKIPPED", code: current ? "IDENTITY_NOT_OURS" : "IDENTITY_MISSING" });
        }
      }
      if (job.kind === "CHECK" && job.dkimRestart) steps.push(await adapter.restartDkimIfNeeded(target, job.dkimRestart));
      if (tenant) association = await adapter.associationPresent(target, identityArn);
    }
    identity = await adapter.readIdentity(target);
    steps.push({ step: "READ_IDENTITY", result: identity ? "REUSED" : "FAILED", ...(identity ? {} : { code: "IDENTITY_MISSING" }) });
    // A workspace's tags must still be ours on every read; otherwise nothing is reused or changed.
    if (identity && !adapter.tagsOk(identity, target) && job.kind === "PROVISION") return report("REVIEW_REQUIRED", { errorCode: "IDENTITY_NOT_OURS" });
    // WP-F: the configuration sets (never throws for SES errors; null when disabled here).
    const sets = await adapter.observeConfigurationSets(target, { tenant, ensure: job.ensureConfigurationSets === true });
    if (sets) {
      configurationSets = sets.observations;
      steps.push(...sets.steps);
    }
    return report("SUCCEEDED");
  } catch (error) {
    if (error instanceof ProvisioningStepError) {
      return report(error.outcome, { errorCode: error.code, retryAfterSeconds: error.outcome === "TRANSIENT" ? error.retryAfterSeconds : undefined });
    }
    return report("TRANSIENT", { errorCode: "PROVISIONER_INTERNAL_ERROR", retryAfterSeconds: 60 });
  }
}

export type CycleResult = { claimed: number; reported: number; dropped: number };

/**
 * One cycle: claim, run each job in order (the call budget paces SES), report. A report the CRM
 * refuses (superseded claim, expired lease) is dropped; the job's newer claimer reports instead.
 */
export async function runProvisioningCycle(input: {
  crm: ProvisioningCrmClient;
  adapter: ProvisioningAdapter;
  batchSize: number;
  log: Logger;
  now?: () => Date;
  shouldStop?: () => boolean;
}): Promise<CycleResult> {
  const result: CycleResult = { claimed: 0, reported: 0, dropped: 0 };
  const claim = await input.crm.claim({ contractVersion: COMM_CONTRACT_VERSION, workload: "provisioning", max: input.batchSize });
  result.claimed = claim.jobs.length;
  for (const job of claim.jobs) {
    if (input.shouldStop?.()) break; // the lease expires and another cycle reclaims it
    const report = await runProvisioningJob(job, input.adapter, input.now);
    try {
      const answer = await input.crm.report(report);
      result.reported += 1;
      input.log.info("provisioning_job_reported", { jobId: job.jobId, kind: job.kind, outcome: report.outcome, errorCode: report.errorCode ?? null, domainState: answer.domainState, result: answer.result });
    } catch (error) {
      result.dropped += 1;
      const code = error instanceof CrmOperationError ? error.code : "CRM_REPORT_FAILED";
      input.log.warn("provisioning_report_not_accepted", { jobId: job.jobId, kind: job.kind, code });
    }
  }
  return result;
}
