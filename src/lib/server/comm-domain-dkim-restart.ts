import { queryOne, type Queryable } from "@/lib/db/query";
import { DKIM_RESTART_JOB_KEY_PREFIX } from "@/lib/communication-domains/schedule";

// DKIM verification restart (owner approval 14 Dec 2026, G-W6): the record of restarts lives in the
// append-only "CommunicationDomainCheck" history, as `observed.dkimRestart`:
//
//   { trigger: "TENANT" | "SCHEDULED", outcome: "REQUESTED" | "NOT_REQUESTED" | "RESTARTED" | "SKIPPED",
//     code?: <stable code>, at: <ISO time>, jobId?: <job id> }
//
//   REQUESTED      a Tenant Admin's "Check again" queued a restart job (comm-domains.ts)
//   NOT_REQUESTED  "Check again" on a timed-out domain that could not restart now (too soon, check running)
//   RESTARTED      the provisioner called PutEmailIdentityDkimAttributes (comm-domain-provisioning.ts)
//   SKIPPED        the provisioner was asked but did not restart (DKIM not failed, records not in DNS...)
//
// The 6-hour bound (schedule.ts DKIM_RESTART_MIN_INTERVAL_MS) counts REQUESTED and RESTARTED only.
// Because the history is append-only, the bound can't be reset by changing a job or domain row.
//
// No migration: a Tenant Admin's restart request travels on the job row as an idempotency-key prefix
// (DKIM_RESTART_JOB_KEY_PREFIX, "dkim-restart:<domainId>:<ms>"); a scheduled check on a timed-out
// domain carries IF_DKIM_RECORDS_FOUND, decided at claim time. A dedicated job column would be the
// cleaner home if a later migration touches "CommunicationProvisioningJob".

export type DkimRestartTrigger = "TENANT" | "SCHEDULED";
export type DkimRestartOutcome = "REQUESTED" | "NOT_REQUESTED" | "RESTARTED" | "SKIPPED";
export type DkimRestartHistory = { trigger: DkimRestartTrigger; outcome: DkimRestartOutcome; code?: string; at: string; jobId?: string };

export function isTenantRestartJobKey(idempotencyKey: string | null | undefined): boolean {
  return typeof idempotencyKey === "string" && idempotencyKey.startsWith(DKIM_RESTART_JOB_KEY_PREFIX);
}

export function tenantRestartJobKey(domainId: string, now: Date): string {
  return `${DKIM_RESTART_JOB_KEY_PREFIX}${domainId}:${now.getTime()}`;
}

/** The latest REQUESTED or RESTARTED restart for a domain (null: never). Pass `client` inside a transaction; without it this is a tenant read (explicit tenant predicate, RLS-compatible). */
export async function lastDkimRestartAt(tenantId: string, domainId: string, client?: Queryable): Promise<Date | null> {
  const row = await queryOne<{ at: Date | string | null }>(
    `select max(("observed"->'dkimRestart'->>'at')::timestamptz) as at from "CommunicationDomainCheck"
      where "tenantId" = $1 and "domainId" = $2 and "observed"->'dkimRestart'->>'outcome' in ('REQUESTED', 'RESTARTED')`,
    [tenantId, domainId], client);
  return row?.at ? new Date(row.at) : null;
}
