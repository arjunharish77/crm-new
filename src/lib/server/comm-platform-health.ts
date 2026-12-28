import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import type { Queryable } from "@/lib/db/query";
import { HEALTH_CONSOLE_LINKS, STUCK_UNKNOWN_MS, heartbeatStatus } from "@/lib/communication-reports/health";
import { EMERGENCY_STOP_SQL } from "@/lib/server/comm-emergency-stop";
import { getAccountSendingStatus, loadReputationSettings, reputationMode } from "@/lib/server/comm-reputation";

// Communications P2 WP-M (P2_PLAN §7.9; spec §16 Super Admin dashboard, §19): the Super Admin
// "Email health" screen. One read-only owner-pool transaction (a deliberate cross-workspace system
// read, like the credit and reputation overviews); Super Admin only (the route checks the saved
// membership). It reads and counts; it changes nothing and links the existing consoles for action.
//
// Sources: comm.service_heartbeat (workers, readiness by freshness, the service's own queue ages),
// the CRM-side queues (tenant intents, legacy B10 outbox, platform intents, provider events waiting
// for projection, domain provisioning jobs), the WP-3K account quota setting and the 24-hour accepted
// count, quarantined/failed event projections and communications dead-letter jobs, stuck
// UNKNOWN_ACCEPTANCE / manual-decision rows, the latest credit reconciliation, and per-workspace
// routing and reputation. Each part degrades to "not readable" / null when its table or privilege is
// missing (an older database or a login without the comm reader grant), never to zero.
// No address, subject, body or free-text error is read.

const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));

async function ownerRead<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin read only");
    try {
      return await work(client);
    } finally {
      await client.query("rollback").catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

// to_regclass on a schema the login can't USE raises "permission denied for schema", so `comm`
// relations are only looked up when the schema is usable; otherwise they are absent.
async function present(client: Queryable, relations: string[], commUsable: boolean): Promise<Record<string, boolean>> {
  const lookup = relations.filter(name => commUsable || !name.startsWith("comm."));
  const rows = (await client.query<{ name: string; ok: boolean }>(
    `select name, to_regclass(name) is not null and has_table_privilege(current_user, to_regclass(name), 'SELECT') as ok from unnest($1::text[]) as name`, [lookup])).rows;
  return Object.fromEntries(relations.map(name => [name, rows.find(row => row.name === name)?.ok === true]));
}

const REL = {
  heartbeat: "comm.service_heartbeat",
  inbox: "comm.provider_event_inbox",
  attemptResult: "comm.attempt_result",
  projection: 'public."CommunicationEventProjection"',
  platformIntent: 'public."PlatformMessageIntent"',
  provisioning: 'public."CommunicationProvisioningJob"',
  routing: 'public."TenantEmailRouting"',
  sendingState: 'public."CommunicationSendingState"',
  reputationSettings: 'public."CommunicationReputationSettings"',
  domain: 'public."CommunicationDomain"',
  configSet: 'public."CommunicationConfigurationSet"',
  reconciliation: 'public."CommunicationCreditReconciliationRun"',
  deadLetter: 'public."JobDeadLetter"',
  emergencyStop: 'public."CommunicationEmergencyStop"',
} as const;

// The messages of a suspended workspace are never picked up, so they aren't late.
const ACTIVE_WORKSPACE = `exists (select 1 from "Tenant" w where w.id = "CommunicationOutbox"."tenantId" and w.status = 'ACTIVE')`;

export type QueueAge = { key: string; label: string; count: number | null; oldestAgeMs: number | null };

/** `workspaces: false` leaves out the list per workspace: for the checks that run every 5 minutes and only judge the totals. */
export async function getCommunicationsPlatformHealth(options: { workspaces?: boolean } = {}) {
  return ownerRead(async client => {
    const now = (await client.query<{ now: Date }>("select now() as now")).rows[0].now;
    const comm = (await client.query<{ ok: boolean; installed?: boolean }>(
      `select coalesce((select has_schema_privilege(current_user, 'comm', 'USAGE') from pg_namespace where nspname = 'comm'), false) as ok,
              exists (select 1 from pg_namespace where nspname = 'comm') as installed`)).rows[0];
    const commUsable = comm?.ok === true;
    const has = await present(client, Object.values(REL), commUsable);
    const commReadable = commUsable && has[REL.heartbeat];

    // 1. Service heartbeats and readiness (by freshness), with the service's own queue ages.
    const heartbeats = commReadable
      ? (await client.query<{ worker: string; seenAt: Date | null; queueAgesMs: Record<string, unknown>; version: string | null }>(
        `select worker, "seenAt", "queueAgesMs", version from comm.service_heartbeat order by worker limit 50`)).rows.map(row => ({
        worker: row.worker,
        seenAt: iso(row.seenAt),
        status: heartbeatStatus(iso(row.seenAt), now),
        version: row.version,
        queueAgesMs: Object.fromEntries(Object.entries(row.queueAgesMs ?? {}).filter(([, value]) => typeof value === "number" && Number.isFinite(value)).slice(0, 20)) as Record<string, number>,
      }))
      : null;

    // 2. CRM-side queues: count and the age of the oldest due item.
    const queues: QueueAge[] = [];
    const queue = async (key: string, label: string, sql: string, ok = true) => {
      if (!ok) { queues.push({ key, label, count: null, oldestAgeMs: null }); return; }
      const row = (await client.query<{ count: number; oldest: Date | null }>(sql)).rows[0];
      queues.push({ key, label, count: Number(row?.count ?? 0), oldestAgeMs: row?.oldest ? Math.max(0, now.getTime() - new Date(row.oldest).getTime()) : null });
    };
    await queue("tenantIntents", "Workspace email waiting for the service (Unnatify email)",
      `select count(*)::int as count, min("nextAttemptAt") as oldest from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and status = 'QUEUED' and "nextAttemptAt" <= now() and ${ACTIVE_WORKSPACE}`);
    await queue("legacyOutbox", "Workspace messages waiting for the CRM worker (own connector)",
      `select count(*)::int as count, min("nextAttemptAt") as oldest from "CommunicationOutbox" where dispatcher = 'LEGACY' and status = 'QUEUED' and "nextAttemptAt" <= now() and ${ACTIVE_WORKSPACE}`);
    // By when it was made: one that Amazon or the settings refuse is put back a few minutes ahead each time,
    // so by its next attempt it would never look late.
    await queue("platformIntents", "Platform sign-in and system email waiting (SES route)",
      `select count(*)::int as count, min("createdAt") as oldest from "PlatformMessageIntent" where route = 'SES' and status = 'QUEUED'`, has[REL.platformIntent]);
    // Sign-in and system email that ran out of time before it could leave, since the last one that did leave.
    const signInExpired = has[REL.platformIntent]
      ? Number((await client.query<{ n: number }>(
        `select count(*)::int as n from "PlatformMessageIntent" where route = 'SES' and status = 'EXPIRED' and "updatedAt" > now() - interval '24 hours'
            and "updatedAt" > coalesce((select max("acceptedAt") from "PlatformMessageIntent" where route = 'SES'), '-infinity')`)).rows[0]?.n ?? 0)
      : null;
    await queue("eventProjection", "Provider events waiting to be applied in the CRM",
      `select count(*)::int as count, min("createdAt") as oldest from "CommunicationEventProjection" where status = 'PENDING'`, has[REL.projection]);
    await queue("eventIntake", "Provider events received but not yet picked up (last 24 hours)",
      `select count(*)::int as count, min(i."recordedAt") as oldest from comm.provider_event_inbox i
        where i."recordedAt" > now() - interval '24 hours' and not exists (select 1 from "CommunicationEventProjection" p where p."inboxId" = i.id)`,
      commUsable && has[REL.inbox] && has[REL.projection]);
    // Due jobs only, as the provisioner claims them (comm-domain-provisioning.ts DUE): each daily domain
    // check creates the next one a day ahead, which isn't waiting for anything.
    await queue("provisioning", "Domain setup jobs waiting",
      `select count(*)::int as count, min(case when state = 'PENDING' then "nextRunAt" else "leaseExpiresAt" end) as oldest from "CommunicationProvisioningJob"
        where (state = 'PENDING' and "nextRunAt" <= now()) or (state = 'CLAIMED' and "leaseExpiresAt" <= now())`, has[REL.provisioning]);

    // 3. SES quota headroom (the WP-3K Super Admin setting; the live SES quota is not visible to the CRM).
    let quota: null | { configuredDailyQuota: number; accepted24h: number | null; headroom: number | null; usagePercent: number | null; accountPausedErrors1h: number | null; accountPaused: boolean; readable: boolean; mode: string } = null;
    if (has[REL.reputationSettings]) {
      const settings = await loadReputationSettings(client);
      // getAccountSendingStatus's own to_regclass('comm.…') raises when the schema isn't usable, so it is
      // only asked when it is; otherwise the quota is shown as not readable.
      const account = commUsable
        ? await getAccountSendingStatus(client, settings)
        : { readable: false, accepted24h: null, usagePercent: null, accountPausedErrors1h: null, accountPaused: false, configuredDailyQuota: settings.accountDailyQuota };
      quota = {
        configuredDailyQuota: account.configuredDailyQuota,
        accepted24h: account.accepted24h,
        headroom: account.accepted24h === null ? null : Math.max(0, account.configuredDailyQuota - account.accepted24h),
        usagePercent: account.usagePercent,
        accountPausedErrors1h: account.accountPausedErrors1h,
        accountPaused: account.accountPaused,
        readable: account.readable,
        mode: reputationMode(),
      };
    }

    // 4. Quarantine and dead letters. The SQS dead-letter queues live in AWS: their depth is an AWS
    //    alarm (P1 WP-11), not visible to the CRM, so it is reported as not available, never as zero.
    const projection = has[REL.projection]
      ? (await client.query<{ quarantined: number; failed: number; retrying: number }>(
        `select count(*) filter (where status = 'QUARANTINED' and "leaseExpiresAt" is null)::int as quarantined,
                count(*) filter (where status = 'FAILED' and "leaseExpiresAt" is null)::int as failed,
                count(*) filter (where status in ('QUARANTINED', 'FAILED') and "leaseExpiresAt" is not null)::int as retrying
           from "CommunicationEventProjection" where status in ('QUARANTINED', 'FAILED')`)).rows[0]
      : null;
    const deadLetters = has[REL.deadLetter]
      ? (await client.query<{ n: number }>(`select count(*)::int as n from "JobDeadLetter" where "failedAt" > now() - interval '24 hours' and ("jobName" like 'communications.%' or "queueName" like '%communication%')`)).rows[0]?.n ?? 0
      : null;

    // 5. Stuck outcomes.
    const stuckSince = new Date(now.getTime() - STUCK_UNKNOWN_MS);
    const tenantStuck = (await client.query<{ unknown: number; unknownStuck: number; oldestUnknown: Date | null; manual: number }>(
      `select count(*) filter (where status = 'UNKNOWN_ACCEPTANCE')::int as unknown,
              count(*) filter (where status = 'UNKNOWN_ACCEPTANCE' and "updatedAt" < $1)::int as "unknownStuck",
              min("updatedAt") filter (where status = 'UNKNOWN_ACCEPTANCE') as "oldestUnknown",
              count(*) filter (where "needsManualDecision")::int as manual
         from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and (status = 'UNKNOWN_ACCEPTANCE' or "needsManualDecision")`, [stuckSince])).rows[0];
    const platformStuck = has[REL.platformIntent]
      ? (await client.query<{ unknown: number; unknownStuck: number; oldestUnknown: Date | null; manual: number }>(
        `select count(*) filter (where status = 'UNKNOWN_ACCEPTANCE')::int as unknown,
                count(*) filter (where status = 'UNKNOWN_ACCEPTANCE' and "updatedAt" < $1)::int as "unknownStuck",
                min("updatedAt") filter (where status = 'UNKNOWN_ACCEPTANCE') as "oldestUnknown",
                count(*) filter (where "needsManualDecision")::int as manual
           from "PlatformMessageIntent" where status = 'UNKNOWN_ACCEPTANCE' or "needsManualDecision"`, [stuckSince])).rows[0]
      : null;
    const stuck = (row: typeof tenantStuck | null | undefined) => row ? {
      unknownAcceptance: Number(row.unknown ?? 0), unknownAcceptanceOverAnHour: Number(row.unknownStuck ?? 0),
      oldestUnknownAgeMs: row.oldestUnknown ? Math.max(0, now.getTime() - new Date(row.oldestUnknown).getTime()) : null, needsManualDecision: Number(row.manual ?? 0),
    } : null;

    // 6. Latest daily credit reconciliation.
    const reconciliation = has[REL.reconciliation]
      ? ((await client.query<{ runDay: string; status: string; finishedAt: Date | null; mismatchCount: number }>(
        `select to_char("runDay", 'YYYY-MM-DD') as "runDay", status, "finishedAt", "mismatchCount" from "CommunicationCreditReconciliationRun" order by "startedAt" desc limit 1`)).rows[0] ?? null)
      : null;

    // While the emergency stop is on, workspace messages wait on purpose.
    const emergencyStop = has[REL.emergencyStop]
      ? (await client.query<{ active: boolean }>(EMERGENCY_STOP_SQL)).rows[0]?.active === true
      : null;

    // 7. Per-workspace routing and reputation (workspaces with any Communications state; max 500).
    const tenants = options.workspaces === false ? [] : (await client.query<{
      tenantId: string; tenantName: string; tenantStatus: string | null; route: string | null; reputationState: string | null; observedState: string | null;
      domainsAttention: number | null; domainsVerified: number | null; domainsTotal: number | null; setsReady: number | null; queued: number; oldestQueued: Date | null; unknown: number; manual: number;
    }>(
      `select t.id as "tenantId", t.name as "tenantName", t.status as "tenantStatus",
              ${has[REL.routing] ? `(select r.state from "TenantEmailRouting" r where r."tenantId" = t.id)` : "null::text"} as route,
              ${has[REL.sendingState] ? `(select s.state from "CommunicationSendingState" s where s."tenantId" = t.id and s.scope = 'TENANT')` : "null::text"} as "reputationState",
              ${has[REL.sendingState] ? `(select s."observedState" from "CommunicationSendingState" s where s."tenantId" = t.id and s.scope = 'TENANT')` : "null::text"} as "observedState",
              ${has[REL.sendingState] ? `(select count(*)::int from "CommunicationSendingState" s where s."tenantId" = t.id and s.scope = 'DOMAIN' and (s.state <> 'NORMAL' or s."observedState" <> 'NORMAL'))` : "null::int"} as "domainsAttention",
              ${has[REL.domain] ? `(select count(*)::int from "CommunicationDomain" d where d."tenantId" = t.id and d.state = 'VERIFIED')` : "null::int"} as "domainsVerified",
              ${has[REL.domain] ? `(select count(*)::int from "CommunicationDomain" d where d."tenantId" = t.id and d.state not in ('REMOVED', 'REMOVAL_REQUESTED'))` : "null::int"} as "domainsTotal",
              ${has[REL.configSet] ? `(select count(*)::int from "CommunicationConfigurationSet" c where c."tenantId" = t.id and c.state = 'READY')` : "null::int"} as "setsReady",
              coalesce(q.queued, 0) as queued, q."oldestQueued", coalesce(q.unknown, 0) as unknown, coalesce(q.manual, 0) as manual
         from "Tenant" t
         left join lateral (
           select count(*) filter (where o.status = 'QUEUED')::int as queued, min(o."nextAttemptAt") filter (where o.status = 'QUEUED') as "oldestQueued",
                  count(*) filter (where o.status = 'UNKNOWN_ACCEPTANCE')::int as unknown, count(*) filter (where o."needsManualDecision")::int as manual
             from "CommunicationOutbox" o
            where o."tenantId" = t.id and o.dispatcher = 'COMM_SERVICE' and (o.status in ('QUEUED', 'UNKNOWN_ACCEPTANCE') or o."needsManualDecision")
         ) q on true
        where ${[
          has[REL.routing] ? `exists (select 1 from "TenantEmailRouting" r where r."tenantId" = t.id)` : null,
          has[REL.sendingState] ? `exists (select 1 from "CommunicationSendingState" s where s."tenantId" = t.id)` : null,
          has[REL.domain] ? `exists (select 1 from "CommunicationDomain" d where d."tenantId" = t.id)` : null,
          `q.queued > 0 or q.unknown > 0 or q.manual > 0`,
        ].filter(Boolean).join(" or ")}
        order by t.name asc, t.id asc limit 500`)).rows.map(row => ({
      tenantId: row.tenantId,
      tenantName: row.tenantName,
      tenantStatus: row.tenantStatus,
      route: row.route ?? (has[REL.routing] ? "LEGACY" : null),
      reputation: row.reputationState === null && !has[REL.sendingState] ? null : { state: row.reputationState ?? "NORMAL", observedState: row.observedState ?? "NORMAL", domainsNeedingAttention: num(row.domainsAttention) ?? 0 },
      domains: { verified: num(row.domainsVerified), total: num(row.domainsTotal) },
      configurationSetsReady: num(row.setsReady),
      queued: Number(row.queued), oldestQueuedAgeMs: row.oldestQueued ? Math.max(0, now.getTime() - new Date(row.oldestQueued).getTime()) : null,
      unknownAcceptance: Number(row.unknown), needsManualDecision: Number(row.manual),
    }));

    return {
      generatedAt: now.toISOString(),
      emergencyStop,
      service: { readable: commReadable, installed: comm?.installed === true, heartbeats },
      signInExpired,
      queues,
      quota,
      quarantine: {
        projectionQuarantined: projection ? Number(projection.quarantined) : null,
        projectionFailed: projection ? Number(projection.failed) : null,
        projectionRetrying: projection ? Number(projection.retrying) : null,
        communicationDeadLetters24h: deadLetters,
        // AWS SQS dead-letter queue depth: an AWS alarm, not visible to the CRM.
        sqsDeadLetterDepth: null,
      },
      stuck: { tenant: stuck(tenantStuck), platform: stuck(platformStuck) },
      reconciliation: reconciliation ? { ...reconciliation, finishedAt: iso(reconciliation.finishedAt), mismatchCount: Number(reconciliation.mismatchCount) } : null,
      tenants,
      links: HEALTH_CONSOLE_LINKS,
    };
  });
}
