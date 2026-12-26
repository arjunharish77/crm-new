import { randomUUID } from "crypto";
import { queryAsSystem, type Queryable } from "@/lib/db/query";

// A suspended workspace's queued work is held. On reactivation:
//  - always: queued messages more than 7 days past their send time are cancelled instead of
//    going out late (measured from each message's nextAttemptAt, so "how late it would arrive"
//    decides);
//  - suspended 7 days or less: the campaigns the suspension paused resume by themselves;
//  - suspended more than 7 days (or since before suspendedAt was recorded): those campaigns stay
//    PAUSED until an admin resumes each one, and delayed automation steps (AutomationQueue) and
//    webhook deliveries (WebhookOutbox, which also carries background webhook steps) more than
//    7 days overdue are cancelled, each delayed step with a CANCELLED entry in its automation's
//    run history; overflow automation events (AutomationEventBacklog) more than 7 days old are
//    closed the same way, their QUEUED runs marked CANCELLED.
export const SUSPENSION_HOLD_LIMIT_DAYS = 7;
export const HELD_TOO_LONG_REASON = "held over 7 days while suspended";
const DAY_MS = 86_400_000;

export type SuspensionRelease = {
  suspendedDays: number | null;
  longSuspension: boolean;
  cancelledMessageCount: number;
  resumedCampaignIds: string[];
  keptPausedCampaignIds: string[];
  cancelledAutomationStepCount: number;
  cancelledWebhookCount: number;
  cancelledBacklogEventCount: number;
};

// Suspending stops running and scheduled campaigns and remembers which status each had, so
// reactivation can put it back. Campaigns an admin had already paused aren't touched. In an UPDATE
// every expression reads the old row, so `status` in jsonb_build_object is the status before it.
export async function pauseCampaignsForSuspension(tenantId: string, client?: Queryable): Promise<string[]> {
  const rows = await queryAsSystem<{ id: string }>(
    `update "MarketingCampaign"
     set "launchState" = coalesce("launchState", '{}'::jsonb) || jsonb_build_object('pausedBySuspension', true, 'statusBeforeSuspension', status),
         status = 'PAUSED',
         "updatedAt" = now()
     where "tenantId" = $1 and status in ('RUNNING', 'SCHEDULED')
     returning id`,
    [tenantId],
    ...(client ? [client] as const : []),
  );
  return rows.map((row) => row.id);
}

// Runs while the workspace is still SUSPENDED (the caller releases before the status change), so
// no sweep can pick anything up in between.
export async function releaseWorkspaceAfterSuspension(
  tenantId: string,
  input: { suspendedAt: Date | string | null; now?: Date },
): Promise<SuspensionRelease> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const started = input.suspendedAt ? new Date(input.suspendedAt) : null;
  const suspendedDays = started ? Math.floor((now.getTime() - started.getTime()) / DAY_MS) : null;
  const longSuspension = !started || now.getTime() - started.getTime() > SUSPENSION_HOLD_LIMIT_DAYS * DAY_MS;
  const cutoff = new Date(now.getTime() - SUSPENSION_HOLD_LIMIT_DAYS * DAY_MS).toISOString();

  // 1. Messages (always).
  const cancelled = await queryAsSystem<{ id: string }>(
    `update "CommunicationOutbox"
     set status = 'CANCELLED', error = $3, "leaseExpiresAt" = null, "updatedAt" = $4
     where "tenantId" = $1 and status = 'QUEUED' and "nextAttemptAt" < $2
     returning id`,
    [tenantId, cutoff, HELD_TOO_LONG_REASON, nowIso],
  );
  const cancelledIds = cancelled.map((row) => row.id);
  if (cancelledIds.length) {
    await queryAsSystem(
      `update "MarketingCampaignRecipient" set status = 'CANCELLED', "updatedAt" = $3
       where "tenantId" = $1 and "outboxId" = any($2::text[]) and status = 'QUEUED'`,
      [tenantId, cancelledIds, nowIso],
    );
  }

  const release: SuspensionRelease = {
    suspendedDays, longSuspension, cancelledMessageCount: cancelledIds.length, resumedCampaignIds: [],
    keptPausedCampaignIds: [], cancelledAutomationStepCount: 0, cancelledWebhookCount: 0, cancelledBacklogEventCount: 0,
  };

  if (!longSuspension) {
    // Short suspension: campaigns the suspension paused go back to what they were; a running
    // launch carries on (processDueCampaignLaunches picks it up once the workspace is ACTIVE).
    const resumed = await queryAsSystem<{ id: string }>(
      `update "MarketingCampaign"
       set status = case when "launchState"->>'statusBeforeSuspension' = 'SCHEDULED' then 'SCHEDULED' else 'RUNNING' end,
           "launchState" = nullif("launchState" - 'pausedBySuspension' - 'statusBeforeSuspension', '{}'::jsonb),
           "updatedAt" = now()
       where "tenantId" = $1 and status = 'PAUSED' and ("launchState"->>'pausedBySuspension') = 'true'
       returning id`,
      [tenantId],
    );
    release.resumedCampaignIds = resumed.map((row) => row.id);
    return release;
  }

  // Long suspension: campaigns stay PAUSED; the marker lets the campaign screen say why, and
  // Resume (updateMarketingCampaignStatusForTenant) removes it.
  const kept = await queryAsSystem<{ id: string }>(
    `update "MarketingCampaign"
     set "launchState" = "launchState" || jsonb_build_object('keptPausedAfterSuspension', true, 'suspendedDays', $2::int),
         "updatedAt" = now()
     where "tenantId" = $1 and status = 'PAUSED' and ("launchState"->>'pausedBySuspension') = 'true'
     returning id`,
    [tenantId, suspendedDays],
  );
  release.keptPausedCampaignIds = kept.map((row) => row.id);

  // Delayed automation steps more than 7 days overdue: the waiting ones, and the ones a worker had
  // started and left (still RUNNING, its claim run out). Nothing is working on those either: workers
  // skip a suspended workspace. Without them here, a step abandoned before the suspension ran after it,
  // however old.
  const steps = await queryAsSystem<{ id: string; automationId: string; entityType: string; entityId: string }>(
    `update "AutomationQueue" set status = 'CANCELLED', "lastError" = $3, "leaseExpiresAt" = null, "updatedAt" = $4
     where "tenantId" = $1 and "runAt" < $2
       and (status = 'PENDING' or (status = 'RUNNING' and ("leaseExpiresAt" is null or "leaseExpiresAt" < $4::timestamptz)))
     returning id, "automationId", "entityType", "entityId"`,
    [tenantId, cutoff, HELD_TOO_LONG_REASON, nowIso],
  );
  release.cancelledAutomationStepCount = steps.length;
  if (steps.length) {
    // One CANCELLED run per step, so the automation's run history says what happened and why.
    await queryAsSystem(
      `insert into "AutomationExecution"
         (id, "tenantId", "automationId", status, "entityType", "entityId", context, "startedAt", "completedAt", error)
       select v.id, $1, v."automationId", 'CANCELLED', v."entityType", v."entityId",
              jsonb_build_object('queueId', v."queueId", 'reason', 'TENANT_SUSPENDED_OVER_7_DAYS'), $7::timestamptz, $7::timestamptz, $8
       from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) as v(id, "automationId", "entityType", "entityId", "queueId")`,
      [
        tenantId,
        steps.map(() => randomUUID()),
        steps.map((step) => step.automationId),
        steps.map((step) => step.entityType),
        steps.map((step) => step.entityId),
        steps.map((step) => step.id),
        nowIso,
        HELD_TOO_LONG_REASON,
      ],
    );
  }

  // Webhook deliveries more than 7 days overdue (due = next retry, or creation if never tried); one
  // left part-way (SENDING, its claim run out) counts the same way as an abandoned step above.
  const hooks = await queryAsSystem<{ id: string }>(
    `update "WebhookOutbox" set status = 'CANCELLED', error = $3, "leaseExpiresAt" = null, "updatedAt" = $4
     where "tenantId" = $1 and coalesce("nextRetryAt", "createdAt") < $2
       and (status = 'PENDING' or (status = 'SENDING' and ("leaseExpiresAt" is null or "leaseExpiresAt" < $4::timestamptz)))
     returning id`,
    [tenantId, cutoff, HELD_TOO_LONG_REASON, nowIso],
  );
  release.cancelledWebhookCount = hooks.length;

  // Overflow events (AutomationEventBacklog) more than 7 days old, with the QUEUED run-history rows
  // made for them; PROCESSING rows only once their lease has lapsed (nothing is working on them).
  const backlog = await queryAsSystem<{ events: number }>(
    `with gone as (
       update "AutomationEventBacklog"
       set status = 'DONE', "lastError" = $3, "leaseExpiresAt" = null, "processedAt" = $4::timestamptz
       where "tenantId" = $1 and "createdAt" < $2
         and (status = 'PENDING' or (status = 'PROCESSING' and ("leaseExpiresAt" is null or "leaseExpiresAt" < $4::timestamptz)))
       returning executions
     ), closed as (
       update "AutomationExecution" e
       set status = 'CANCELLED', "completedAt" = $4::timestamptz, error = $3
       where e."tenantId" = $1 and e.status = 'QUEUED'
         and e.id in (select x->>'executionId' from gone, jsonb_array_elements(gone.executions) x)
       returning e.id
     )
     select (select count(*) from gone)::int as events`,
    [tenantId, cutoff, HELD_TOO_LONG_REASON, nowIso],
  );
  release.cancelledBacklogEventCount = Number(backlog?.[0]?.events ?? 0);
  return release;
}
