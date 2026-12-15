import { randomBytes, randomUUID } from "crypto";
import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { checkCommClaimFence } from "@comm/contracts/signature";
import { COMM_CONTRACT_VERSION } from "@comm/contracts/version";
import {
  ProvisioningClaimRequest,
  ProvisioningReportRequest,
  safeRepairsFor,
  type DkimRestartMode,
  type ProvisioningClaimResponse,
  type ProvisioningClaimedJob,
  type ProvisioningReportResponse,
} from "@comm/contracts/provisioning";
import {
  desiredConfigurationSets,
  needsConfigurationSetCreation,
  projectConfigurationSet,
  type ConfigurationSetPatch,
  type ConfigurationSetSnapshot,
  type ConfigurationSetState,
} from "@/lib/communication-domains/configuration-sets";
import { projectReport, type DomainSnapshot } from "@/lib/communication-domains/projection";
import { decideDkimRestart, retryDelayMs } from "@/lib/communication-domains/schedule";
import type { DomainState } from "@/lib/communication-domains/records";
import { isTenantRestartJobKey, lastDkimRestartAt, type DkimRestartHistory } from "@/lib/server/comm-domain-dkim-restart";
import { writePlatformAuditRow } from "@/lib/server/platform-audit";

// P2 domain-setup slice (p2-1 task 1.3): the CRM operations the provisioner role calls. The service
// never reads or writes CRM tables (G2); it claims a job, acts in SES, and reports a redacted
// observation. The CRM checks the claim fence, projects the observation monotonically, records the
// append-only history row and schedules the next step, all in one transaction under the job lock.
//
// Pool: owner path. Claiming is genuinely cross-workspace (round-robin over every workspace's due
// jobs); the tenant always comes from the job row, never from the caller.
//
// Routes (behind WP-3's signed wrapper, dark unless COMM_INTERNAL_API_ENABLED=true):
//   src/app/api/internal/communications/provisioning/claim/route.ts
//   src/app/api/internal/communications/provisioning/report/route.ts
// Refusals after the signature is proven use WP-5's reply shape: { "error": <stable code> }.
//
// P2 WP-F: the claim also makes sure the workspace's two configuration-set rows exist (migration
// 0184, state PENDING) and sets `ensureConfigurationSets` while one was never READY, so the
// provisioner creates the sets, their event destination and association the first time. The report
// projects observation.configurationSets onto those rows (configuration-sets.ts) in the same
// transaction; the observation itself is kept in the append-only check history.
//
// Clock (P2/P3 review M-8): every lease, due-time and fence comparison uses the DATABASE clock, read
// once per transaction with clock_timestamp() (as the P1/WP-5 fences do), never the app clock, so app-
// to-database clock skew can't expire a live claim or keep a dead one. The scheduling times written
// in the same transaction use that value too.
//
// DKIM verification restart (owner approval 14 Dec 2026, G-W6): a CHECK on a VERIFICATION_TIMED_OUT
// domain carries `dkimRestart` in its claim: REQUESTED for a Tenant Admin's restart job (key prefix
// "dkim-restart:", already bounded when it was requested), otherwise IF_DKIM_RECORDS_FOUND when no
// restart was requested or performed in the last 6 hours (nothing when one was). The report projects
// a performed restart (RESTART_DKIM step UPDATED) back to AWAITING_DNS with a fresh window, records
// observed.dkimRestart in the append-only history, and writes a SYSTEM PlatformAuditLog row
// COMMUNICATION_DOMAIN_DKIM_RESTARTED.

export const PROVISIONING_LEASE_MS = 5 * 60_000;
export const DKIM_RESTART_AUDIT_JOB = "communications-provisioner";

/** The database clock for this transaction (review M-8). */
async function databaseNow(client: PoolClient): Promise<Date> {
  const result = await client.query<{ now: Date | string }>("select clock_timestamp() as now");
  return new Date(result.rows[0].now);
}

export class ProvisioningRefusal extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super(code);
    this.name = "ProvisioningRefusal";
  }
}

async function ownerTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    try {
      // No workspace scope: claim and report are cross-workspace system operations.
      await client.query("select set_config('app.tenant_id', '', true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)");
      const result = await work(client);
      assertCommitted(await client.query("commit"));
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

type ClaimRow = {
  id: string;
  tenantId: string;
  domainId: string;
  kind: "PROVISION" | "CHECK" | "REPAIR";
  attempt: number;
  maxAttempts: number;
  claimGeneration: number;
  repairs: string[];
  sesTenantId: string;
  domain: string;
  mailFromDomain: string;
  identityArn: string | null;
  domainState: string;
  awsAccountId: string;
  region: string;
  sesTenantName: string;
  opaqueId: string;
  enabled: boolean | null;
  idempotencyKey: string;
};

const DUE = `((j.state = 'PENDING' and j."nextRunAt" <= $1) or (j.state = 'CLAIMED' and j."leaseExpiresAt" <= $1))`;

function newClaimId() {
  return randomBytes(18).toString("base64url");
}

/** Claims up to `max` due jobs, round-robin by workspace (p2-1 §7.2 fairness). Due and lease times use the database clock. */
export async function claimProvisioningJobs(request: ProvisioningClaimRequest): Promise<ProvisioningClaimResponse> {
  return ownerTransaction(async client => {
    const now = await databaseNow(client);
    const nowIso = now.toISOString();
    const candidates = await client.query<{ id: string }>(
      `select id from (
         select j.id, j."nextRunAt", row_number() over (partition by j."tenantId" order by j."nextRunAt", j.id) as rn
           from "CommunicationProvisioningJob" j where ${DUE}
       ) ranked order by rn, "nextRunAt", id limit $2`,
      [nowIso, request.max * 4]);
    if (!candidates.rowCount) return { contractVersion: COMM_CONTRACT_VERSION, jobs: [] };
    const order = candidates.rows.map(row => row.id);
    const locked = await client.query<ClaimRow>(
      `select j.id, j."tenantId", j."domainId", j.kind, j.attempt, j."maxAttempts", j."claimGeneration", j.repairs, j."idempotencyKey",
              d."sesTenantId", d.domain, d."mailFromDomain", d."identityArn", d.state as "domainState",
              st."awsAccountId", st.region, st."sesTenantName", st."opaqueId", s.enabled
         from "CommunicationProvisioningJob" j
         join "CommunicationDomain" d on d."tenantId" = j."tenantId" and d.id = j."domainId"
         join "CommunicationSesTenant" st on st."tenantId" = d."tenantId" and st.id = d."sesTenantId"
         left join "CommunicationDomainSettings" s on s."tenantId" = j."tenantId"
        where j.id = any($2::text[]) and ${DUE}
        for update of j skip locked`,
      [nowIso, order]);
    const byId = new Map(locked.rows.map(row => [row.id, row]));
    const jobs: ProvisioningClaimedJob[] = [];
    const leaseExpiresAt = new Date(now.getTime() + PROVISIONING_LEASE_MS).toISOString();
    for (const id of order) {
      if (jobs.length >= request.max) break;
      const row = byId.get(id);
      if (!row) continue;
      // A workspace that lost the feature, or a domain whose removal was requested, gets no more AWS calls.
      if (row.enabled !== true || row.domainState === "REMOVAL_REQUESTED" || row.domainState === "REMOVED") {
        await client.query(
          `update "CommunicationProvisioningJob" set state = 'CANCELLED', "lastErrorCode" = $2, "finishedAt" = $3, "updatedAt" = $3, "leaseExpiresAt" = null where id = $1`,
          [row.id, row.enabled !== true ? "FEATURE_DISABLED" : "DOMAIN_REMOVAL_REQUESTED", nowIso]);
        continue;
      }
      if (row.attempt >= row.maxAttempts) {
        await client.query(
          `update "CommunicationProvisioningJob" set state = 'FAILED', "lastErrorCode" = 'ATTEMPTS_EXHAUSTED', "finishedAt" = $2, "updatedAt" = $2, "leaseExpiresAt" = null where id = $1`,
          [row.id, nowIso]);
        if (row.kind === "PROVISION") {
          await client.query(`update "CommunicationDomain" set state = 'FAILED', "lastErrorCode" = 'ATTEMPTS_EXHAUSTED', "updatedAt" = $3 where "tenantId" = $1 and id = $2`, [row.tenantId, row.domainId, nowIso]);
        }
        await client.query(
          `insert into "CommunicationDomainCheck" (id, "tenantId", "domainId", "jobId", kind, outcome, "errorCode", "fromState", "toState", observed)
           values ($1, $2, $3, $4, $5, 'FAILED', 'ATTEMPTS_EXHAUSTED', $6, $7, '{}'::jsonb)`,
          [randomUUID(), row.tenantId, row.domainId, row.id, row.kind, row.domainState, row.kind === "PROVISION" ? "FAILED" : row.domainState]);
        continue;
      }
      const claimId = newClaimId();
      const generation = row.claimGeneration + 1;
      await client.query(
        `update "CommunicationProvisioningJob" set state = 'CLAIMED', "claimId" = $2, "claimGeneration" = $3, "leaseExpiresAt" = $4, attempt = attempt + 1, "updatedAt" = $5 where id = $1`,
        [row.id, claimId, generation, leaseExpiresAt, nowIso]);
      if (row.kind === "PROVISION" && row.domainState === "REQUESTED") {
        await client.query(`update "CommunicationDomain" set state = 'PROVISIONING', "updatedAt" = $3 where "tenantId" = $1 and id = $2`, [row.tenantId, row.domainId, nowIso]);
      }
      const ensureConfigurationSets = await ensureConfigurationSetRows(client, row);
      const dkimRestart = await dkimRestartForClaim(client, row, now);
      jobs.push({
        jobId: row.id,
        claimId,
        claimGeneration: generation,
        leaseExpiresAt,
        kind: row.kind,
        target: {
          awsAccountId: row.awsAccountId,
          region: "ap-south-1",
          sesTenantName: row.sesTenantName,
          tenantOpaqueId: row.opaqueId,
          domain: row.domain,
          mailFromDomain: row.mailFromDomain,
          identityArn: row.identityArn,
        },
        expectVerified: row.domainState === "VERIFIED" || row.domainState === "DRIFTED",
        repairs: (row.repairs ?? []).filter((repair): repair is "REASSOCIATE" | "REPUT_MAIL_FROM" => repair === "REASSOCIATE" || repair === "REPUT_MAIL_FROM"),
        // Only sent when true, so a provisioner without WP-F (strict schema) is unaffected until then.
        ...(ensureConfigurationSets ? { ensureConfigurationSets: true } : {}),
        // Only sent when set, for the same reason.
        ...(dkimRestart ? { dkimRestart } : {}),
      });
    }
    return { contractVersion: COMM_CONTRACT_VERSION, jobs };
  });
}

/**
 * DKIM restart mode for a claimed job: only CHECK jobs on a VERIFICATION_TIMED_OUT domain. A Tenant
 * Admin's request job is REQUESTED (bounded when requested); a scheduled check may restart only if no
 * restart was requested or performed within DKIM_RESTART_MIN_INTERVAL_MS, and only if DNS is found.
 */
async function dkimRestartForClaim(client: PoolClient, row: Pick<ClaimRow, "kind" | "domainState" | "idempotencyKey" | "tenantId" | "domainId">, now: Date): Promise<DkimRestartMode | null> {
  if (row.kind !== "CHECK" || row.domainState !== "VERIFICATION_TIMED_OUT") return null;
  if (isTenantRestartJobKey(row.idempotencyKey)) return "REQUESTED";
  const decision = decideDkimRestart({ lastRestartAt: await lastDkimRestartAt(row.tenantId, row.domainId, client), now });
  return decision.allowed ? "IF_DKIM_RECORDS_FOUND" : null;
}

/**
 * WP-F: the workspace's TX and MKT rows exist (PENDING when new); true while one was never READY.
 * Runs inside the claim transaction (owner path); names come from the SES tenant's opaque id only.
 */
async function ensureConfigurationSetRows(client: PoolClient, row: Pick<ClaimRow, "tenantId" | "sesTenantId" | "opaqueId" | "awsAccountId" | "region">): Promise<boolean> {
  const desired = desiredConfigurationSets(row.opaqueId);
  for (const set of desired) {
    await client.query(
      `insert into "CommunicationConfigurationSet" (id, "tenantId", "sesTenantId", "opaqueId", "awsAccountId", region, name, profile)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict do nothing`,
      [randomUUID(), row.tenantId, row.sesTenantId, row.opaqueId, row.awsAccountId, row.region, set.name, set.profile]);
  }
  const states = await client.query<{ state: ConfigurationSetState }>(
    `select state from "CommunicationConfigurationSet" where "tenantId" = $1 and "sesTenantId" = $2`,
    [row.tenantId, row.sesTenantId]);
  return needsConfigurationSetCreation(states.rows.map(entry => entry.state));
}

const SET_PATCH_COLUMNS: Record<keyof ConfigurationSetPatch, string> = {
  state: "state", observedExists: '"observedExists"', tagsOk: '"tagsOk"', sendingEnabled: '"sendingEnabled"',
  reputationMetricsEnabled: '"reputationMetricsEnabled"', eventDestinationState: '"eventDestinationState"',
  associationPresent: '"associationPresent"', driftCodes: '"driftCodes"', lastErrorCode: '"lastErrorCode"',
  lastObservedAt: '"lastObservedAt"', readyAt: '"readyAt"',
};

/** WP-F: projects each observed configuration set onto its row (monotonic, under the row lock). */
async function applyConfigurationSetObservations(
  client: PoolClient,
  row: { tenantId: string; sesTenantId: string },
  observations: NonNullable<ProvisioningReportRequest["observation"]["configurationSets"]>,
  observedAt: Date,
  now: Date,
): Promise<Array<{ profile: string; from: string; to: string }>> {
  const changes: Array<{ profile: string; from: string; to: string }> = [];
  for (const observation of observations) {
    const found = await client.query<{ id: string; profile: ConfigurationSetSnapshot["profile"]; name: string; state: ConfigurationSetState; lastObservedAt: Date | null; readyAt: Date | null }>(
      `select id, profile, name, state, "lastObservedAt", "readyAt" from "CommunicationConfigurationSet"
        where "tenantId" = $1 and "sesTenantId" = $2 and profile = $3 for update`,
      [row.tenantId, row.sesTenantId, observation.profile]);
    const current = found.rows[0];
    if (!current) continue; // the claim creates the rows; an unknown profile/name is ignored
    const projection = projectConfigurationSet({
      row: { profile: current.profile, name: current.name, state: current.state, lastObservedAt: current.lastObservedAt ? new Date(current.lastObservedAt) : null, readyAt: current.readyAt ? new Date(current.readyAt) : null },
      observation,
      observedAt,
      now,
    });
    if (projection.stale) continue;
    const assignments: string[] = [];
    const values: unknown[] = [row.tenantId, current.id];
    for (const [key, value] of Object.entries(projection.patch) as Array<[keyof ConfigurationSetPatch, unknown]>) {
      if (value === undefined) continue;
      values.push(value instanceof Date ? value.toISOString() : value);
      assignments.push(`${SET_PATCH_COLUMNS[key]} = $${values.length}${key === "driftCodes" ? "::text[]" : ""}`);
    }
    values.push(now.toISOString());
    assignments.push(`"updatedAt" = $${values.length}`);
    await client.query(`update "CommunicationConfigurationSet" set ${assignments.join(", ")} where "tenantId" = $1 and id = $2`, values);
    if (projection.patch.state !== current.state) changes.push({ profile: current.profile, from: current.state, to: projection.patch.state });
  }
  return changes;
}

type ReportRow = {
  id: string;
  tenantId: string;
  domainId: string;
  kind: "PROVISION" | "CHECK" | "REPAIR";
  state: string;
  attempt: number;
  maxAttempts: number;
  claimId: string | null;
  claimGeneration: number;
  leaseExpiresAt: Date | string | null;
  idempotencyKey: string;
  sesTenantId: string;
  domain: string;
  dkimStatus: string | null;
  domainState: DomainState;
  mailFromDomain: string;
  verificationStartedAt: Date | null;
  verifiedAt: Date | null;
  lastObservedAt: Date | null;
  checkCount: number;
};

const PATCH_COLUMNS: Record<string, string> = {
  state: "state", identityArn: '"identityArn"', dkimStatus: '"dkimStatus"', dkimTokens: '"dkimTokens"',
  dkimSigningHostedZone: '"dkimSigningHostedZone"', dkimSigningKeyLength: '"dkimSigningKeyLength"', mailFromStatus: '"mailFromStatus"',
  mailFromBehavior: '"mailFromBehavior"', associationPresent: '"associationPresent"', verifiedForSending: '"verifiedForSending"',
  driftCodes: '"driftCodes"', lastErrorCode: '"lastErrorCode"', lastObservedAt: '"lastObservedAt"', lastCheckedAt: '"lastCheckedAt"',
  verificationStartedAt: '"verificationStartedAt"', verifiedAt: '"verifiedAt"', checkCount: '"checkCount"', nextCheckAt: '"nextCheckAt"',
};

/** Applies one provisioner report. Repeating the same report is a no-op (NOOP). The fence uses the database clock. */
export async function reportProvisioningResult(request: ProvisioningReportRequest, options: { random?: () => number } = {}): Promise<ProvisioningReportResponse> {
  const random = options.random ?? Math.random;
  return ownerTransaction(async client => {
    const now = await databaseNow(client);
    const nowIso = now.toISOString();
    const found = await client.query<ReportRow>(
      `select j.id, j."tenantId", j."domainId", j.kind, j.state, j.attempt, j."maxAttempts", j."claimId", j."claimGeneration", j."leaseExpiresAt",
              j."idempotencyKey", d."sesTenantId", d.domain, d."dkimStatus", d.state as "domainState", d."mailFromDomain", d."verificationStartedAt", d."verifiedAt", d."lastObservedAt", d."checkCount"
         from "CommunicationProvisioningJob" j
         join "CommunicationDomain" d on d."tenantId" = j."tenantId" and d.id = j."domainId"
        where j.id = $1 for update of j, d`,
      [request.jobId]);
    const row = found.rows[0];
    if (!row) throw new ProvisioningRefusal("CLAIM_NOT_FOUND", 409);
    const sameClaim = row.claimId === request.claimId && row.claimGeneration === request.claimGeneration;
    if ((row.state === "SUCCEEDED" || row.state === "FAILED") && sameClaim) {
      return { contractVersion: COMM_CONTRACT_VERSION, accepted: true, result: "NOOP", domainState: row.domainState };
    }
    if (row.state !== "CLAIMED") throw new ProvisioningRefusal(sameClaim ? "JOB_NOT_CLAIMED" : "CLAIM_NOT_FOUND", 409);
    const fence = checkCommClaimFence({ claimId: row.claimId, generation: row.claimGeneration, leaseExpiresAt: row.leaseExpiresAt }, { claimId: request.claimId, generation: request.claimGeneration }, now);
    if (fence) throw new ProvisioningRefusal(fence, 409);

    const snapshot: DomainSnapshot = {
      state: row.domainState,
      mailFromDomain: row.mailFromDomain,
      verificationStartedAt: row.verificationStartedAt ? new Date(row.verificationStartedAt) : null,
      verifiedAt: row.verifiedAt ? new Date(row.verifiedAt) : null,
      lastObservedAt: row.lastObservedAt ? new Date(row.lastObservedAt) : null,
      checkCount: row.checkCount,
    };
    // DKIM restart: what the provisioner did (RESTART_DKIM step) and whether a Tenant Admin asked for it.
    const restartStep = row.kind === "CHECK" ? request.observation.steps.find(step => step.step === "RESTART_DKIM") : undefined;
    const restartPerformed = restartStep?.result === "UPDATED";
    const tenantRequested = row.kind === "CHECK" && isTenantRestartJobKey(row.idempotencyKey);
    const projection = projectReport({
      domain: snapshot,
      kind: row.kind,
      outcome: request.outcome,
      errorCode: request.errorCode ?? null,
      observedAt: new Date(request.observedAt),
      observation: request.observation,
      now,
      dkimRestart: restartStep || tenantRequested ? { performed: restartPerformed, tenantRequested } : null,
    });

    // 1. The job.
    let retrying = false;
    if (request.outcome === "TRANSIENT" && row.attempt < row.maxAttempts) {
      retrying = true;
      const delay = retryDelayMs(row.attempt, random, request.retryAfterSeconds);
      await client.query(
        `update "CommunicationProvisioningJob" set state = 'PENDING', "nextRunAt" = $2, "leaseExpiresAt" = null, "lastErrorCode" = $3, "updatedAt" = $4 where id = $1`,
        [row.id, new Date(now.getTime() + delay).toISOString(), request.errorCode ?? "TRANSIENT", nowIso]);
    } else {
      const jobState = request.outcome === "SUCCEEDED" ? "SUCCEEDED" : "FAILED";
      await client.query(
        `update "CommunicationProvisioningJob" set state = $2, "lastErrorCode" = $3, "finishedAt" = $4, "updatedAt" = $4, "leaseExpiresAt" = null where id = $1`,
        [row.id, jobState, request.outcome === "SUCCEEDED" ? null : (request.errorCode ?? (request.outcome === "TRANSIENT" ? "ATTEMPTS_EXHAUSTED" : request.outcome)), nowIso]);
    }

    // 2. The domain (monotonic; a stale report only keeps the schedule going).
    const patch = { ...projection.patch } as Record<string, unknown>;
    if (request.outcome === "TRANSIENT" && !retrying) {
      if (row.kind === "PROVISION") {
        patch.state = "FAILED";
        patch.lastErrorCode = "ATTEMPTS_EXHAUSTED";
      }
    }
    if (retrying) delete patch.nextCheckAt;
    const assignments: string[] = [];
    const values: unknown[] = [row.tenantId, row.domainId];
    for (const [key, value] of Object.entries(patch)) {
      const column = PATCH_COLUMNS[key];
      if (!column || value === undefined) continue;
      values.push(key === "dkimTokens" ? JSON.stringify(value) : value instanceof Date ? value.toISOString() : value);
      assignments.push(`${column} = $${values.length}${key === "dkimTokens" ? "::jsonb" : key === "driftCodes" ? "::text[]" : ""}`);
    }
    values.push(nowIso);
    assignments.push(`"updatedAt" = $${values.length}`);
    await client.query(`update "CommunicationDomain" set ${assignments.join(", ")} where "tenantId" = $1 and id = $2`, values);

    // 3. The SES tenant row (observed ARN and sending status).
    const sesTenant = request.observation.sesTenant;
    if (sesTenant && !projection.stale) {
      const sesState = request.outcome === "REVIEW_REQUIRED" && request.errorCode === "SES_TENANT_NOT_OURS" ? "REVIEW_REQUIRED" : sesTenant.arn ? "ACTIVE" : null;
      await client.query(
        `update "CommunicationSesTenant" set "sesTenantArn" = coalesce($3, "sesTenantArn"), "sendingStatus" = coalesce($4, "sendingStatus"),
                state = coalesce($5, state), "lastReconciledAt" = $6, "updatedAt" = $6
          where "tenantId" = $1 and id = $2 and "sesTenantName" = $7`,
        [row.tenantId, row.sesTenantId, sesTenant.arn, sesTenant.sendingStatus, sesState, nowIso, sesTenant.name]);
    }

    // 3b. WP-F: the workspace's configuration sets (their own monotonic projection; null = not read).
    const setObservations = request.observation.configurationSets;
    if (Array.isArray(setObservations) && setObservations.length) {
      await applyConfigurationSetObservations(client, { tenantId: row.tenantId, sesTenantId: row.sesTenantId }, setObservations, new Date(request.observedAt), now);
    }

    // 4. History (append-only; the observed JSON includes configurationSets and, for a restart, dkimRestart).
    const toState = String(patch.state ?? row.domainState);
    const dkimRestart: DkimRestartHistory | null = restartStep
      ? { trigger: tenantRequested ? "TENANT" : "SCHEDULED", outcome: restartPerformed ? "RESTARTED" : "SKIPPED", ...(restartStep.code ? { code: restartStep.code } : {}), at: nowIso, jobId: row.id }
      : null;
    await client.query(
      `insert into "CommunicationDomainCheck" (id, "tenantId", "domainId", "jobId", kind, outcome, "errorCode", "fromState", "toState", observed, "observedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
      [randomUUID(), row.tenantId, row.domainId, row.id, row.kind, projection.stale ? "IGNORED_STALE" : request.outcome, request.errorCode ?? null,
        row.domainState, toState, JSON.stringify(dkimRestart ? { ...request.observation, dkimRestart } : request.observation), request.observedAt]);

    // 4b. DKIM restart audit: the SES change happened, so it is audited even if the projection was stale.
    if (restartPerformed && dkimRestart) {
      await writePlatformAuditRow(client, {
        actor: { kind: "SYSTEM", job: DKIM_RESTART_AUDIT_JOB },
        action: "COMMUNICATION_DOMAIN_DKIM_RESTARTED",
        target: { type: "COMMUNICATION_DOMAIN", id: row.domainId, tenantId: row.tenantId },
        before: { state: row.domainState, dkimStatus: row.dkimStatus },
        after: { state: toState, dkimStatus: request.observation.identity?.dkimStatus ?? null },
        channel: "JOB",
        metadata: { domain: row.domain, trigger: dkimRestart.trigger, jobId: row.id },
      });
    }

    // 5. The next step: a safe repair once per drift episode, otherwise the next scheduled check.
    if (!retrying && projection.scheduleCheckAt) {
      const drift = Array.isArray(patch.driftCodes) ? (patch.driftCodes as string[]) : [];
      // Only on the transition into DRIFTED: a repair that didn't help is not retried in a loop.
      const repairs = toState === "DRIFTED" && row.domainState !== "DRIFTED" && row.kind !== "REPAIR" ? safeRepairsFor(drift) : [];
      const kind = repairs.length ? "REPAIR" : "CHECK";
      const runAt = repairs.length ? nowIso : projection.scheduleCheckAt.toISOString();
      await client.query(
        `insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, repairs, "nextRunAt", "idempotencyKey", "createdBy")
         values ($1, $2, $3, $4, $5::text[], $6, $7, 'comm-provisioner')
         on conflict do nothing`,
        [randomUUID(), row.tenantId, row.domainId, kind, repairs, runAt, `next:${row.id}`]);
    }
    return { contractVersion: COMM_CONTRACT_VERSION, accepted: true, result: "APPLIED", domainState: toState };
  });
}

/**
 * The route adapter (status + JSON body). Signature and nonce checks happen before this, in the
 * WP-3 wrapper; this validates the body strictly and maps refusals to stable codes.
 */
export async function handleProvisioningOperation(operation: "claim" | "report", body: unknown): Promise<{ status: number; body: unknown }> {
  try {
    if (operation === "claim") {
      const parsed = ProvisioningClaimRequest.safeParse(body);
      if (!parsed.success) return { status: 400, body: { error: "INVALID_REQUEST" } };
      return { status: 200, body: await claimProvisioningJobs(parsed.data) };
    }
    const parsed = ProvisioningReportRequest.safeParse(body);
    if (!parsed.success) return { status: 400, body: { error: "INVALID_REQUEST" } };
    return { status: 200, body: await reportProvisioningResult(parsed.data) };
  } catch (error) {
    if (error instanceof ProvisioningRefusal) return { status: error.status, body: { error: error.code } };
    throw error;
  }
}

/** The handler result for commInternalRoute: the JSON body on 200, otherwise a Response with the status. */
export function provisioningRouteReply(result: { status: number; body: unknown }): Record<string, unknown> | Response {
  if (result.status === 200) return result.body as Record<string, unknown>;
  return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
}
