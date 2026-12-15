import { randomUUID } from "crypto";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { writeAuditRow } from "@/lib/server/audit-write";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { createUserNotification } from "@/lib/server/notifications";
import { CommGateError, evaluateCommunicationAction, loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { CampaignServiceError, failMissedOneTimeCampaign, isEmailCampaignsKeyOn, type CampaignUser } from "@/lib/server/communication-campaigns";
import { campaignRoleRightsFor } from "@/lib/communication-campaigns/state-machine";
import {
  MISSED_RUN_GRACE_MINUTES,
  lateSendWindowMinutes,
  occurrenceKeyFor,
  parseSchedule,
  planDueOccurrence,
  projectOccurrences,
  quietHoursReleaseAt,
  type OccurrencePlan,
  type ParsedSchedule,
} from "@/lib/communication-campaigns/schedule";
import { formatLocalDateTime } from "@/lib/communication-campaigns/zoned-time";

// Communications P3 WP-3E (P3_PLAN §6.2, §6.3; spec §14; owner decision P3-Q8): the occurrence
// materialisation job and the campaign calendar read.
//
// materializeDueCampaignOccurrences (the job body; NOT registered here, see the WP-3E report for the
// job-registry.ts / scripts/worker.ts entries):
//   1. discovery on the owner pool (ids only): engine campaigns in SCHEDULED with nextOccurrenceAt <= now
//      in ACTIVE workspaces (partial index MarketingCampaign_comm_next_occurrence_idx, migration 0186);
//   2. per campaign, one workspace transaction (restricted runtime login under ENFORCE_TENANT_RLS=true):
//      the row is claimed FOR UPDATE SKIP LOCKED and rechecked; the APPROVED version's frozen schedule is
//      parsed; planDueOccurrence decides the occurrence (the latest past one; earlier ones superseded),
//      DUE (within the 30-minute grace, or the opted-in late-send window up to 24 h) or SKIPPED;
//   3. the run is inserted with occurrenceKey = the scheduled UTC instant and idempotencyKey
//      "occ:<campaignId>:<occurrenceKey>", ON CONFLICT (campaignId, occurrenceKey) DO NOTHING, and
//      nextOccurrenceAt is advanced (compare-and-swap on the old value) in the same transaction. Two
//      schedulers or a restart can't create two runs for one occurrence;
//   4. a newly SKIPPED run notifies the campaign's author (category MARKETING) and is audited.
// NOTHING HERE SENDS: a DUE run is only a record that an occurrence is due. Starting it is WP-3F
// (communication-campaign-execution.ts startDueCampaignRuns re-checks everything and moves the campaign to
// RUNNING); this file never calls the transition function for that. No recipient row, outbox row or send
// intent is written.
//
// When the workspace's COMMUNICATIONS_EMAIL_CAMPAIGNS key or the MARKETING module is off at the
// occurrence, the occurrence is recorded as SKIPPED (FEATURE_DISABLED / MODULE_DISABLED) and the author
// told, so a switched-off workspace neither runs old occurrences later nor blocks the scheduler.

export const SCHEDULE_REASONS = {
  ON_TIME: "Started within the 30-minute grace period.",
  LATE_SEND: "Started late, inside the campaign's late-send window.",
  MISSED_AFTER_GRACE: "Couldn't start within 30 minutes of its time, so it was skipped.",
  MISSED_AFTER_LATE_SEND_WINDOW: "Couldn't start inside the campaign's late-send window, so it was skipped.",
  FEATURE_DISABLED: "Email campaigns were turned off for this workspace at the scheduled time.",
  MODULE_DISABLED: "Marketing was turned off for this workspace at the scheduled time.",
  SCHEDULE_INVALID: "The approved schedule couldn't be read.",
} as const;
export type ScheduleRunReason = keyof typeof SCHEDULE_REASONS;

export type ScheduleJobResult = {
  examined: number;
  due: number;
  skipped: number;
  superseded: number;
  advanced: number;
  alreadyMaterialised: number;
  notClaimed: number;
  notified: number;
  failed: number;
};

type CampaignScheduleRow = {
  id: string;
  tenantId: string;
  name: string;
  nextOccurrenceAt: Date | string;
  approvedVersionId: string | null;
  createdBy: string | null;
  submittedBy: string | null;
};

export type MaterializeOutcome =
  | { kind: "NOT_CLAIMED" }
  | { kind: "ADVANCED"; nextOccurrenceAt: string | null }
  | { kind: "MATERIALISED"; runId: string | null; status: "DUE" | "SKIPPED"; reason: ScheduleRunReason; occurrenceKey: string; superseded: number; nextOccurrenceAt: string | null; notified: boolean };

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** The frozen schedule of a version's content (content.schedule + content.quietHours). */
export function scheduleFromVersionContent(content: unknown, workspaceTimeZone: string) {
  const c = (content && typeof content === "object" ? content : {}) as { schedule?: Record<string, unknown>; quietHours?: unknown };
  const s = c.schedule ?? {};
  return parseSchedule({
    scheduledAt: (s.scheduledAt as string | null | undefined) ?? null,
    timezone: (s.timezone as string | null | undefined) ?? null,
    recurrence: s.recurrence ?? null,
    missedRunPolicy: s.missedRunPolicy ?? null,
    quietHours: c.quietHours ?? null,
  }, workspaceTimeZone);
}

function skippedNotice(name: string, localDateTime: string, timezone: string, reason: ScheduleRunReason) {
  const when = `${localDateTime.replace("T", " ")} (${timezone})`;
  const tail = reason === "MISSED_AFTER_GRACE"
    ? "It couldn't start within 30 minutes, so it was skipped and nothing was sent. Turn on late sending if this campaign may start later."
    : reason === "MISSED_AFTER_LATE_SEND_WINDOW"
      ? "It couldn't start inside its late-send window, so it was skipped and nothing was sent."
      : `${SCHEDULE_REASONS[reason]} Nothing was sent.`;
  return { title: "Scheduled campaign run skipped", message: `"${name.slice(0, 120)}" was due at ${when}. ${tail}` };
}

/**
 * One campaign, inside a workspace transaction already scoped to `tenantId`. Exported for the native
 * PG16 check and unit tests; the job calls it through materializeDueCampaignOccurrences.
 */
export async function materializeCampaignOccurrence(tx: Queryable, tenantId: string, campaignId: string, now: Date): Promise<MaterializeOutcome> {
  const row = (await tx.query<CampaignScheduleRow>(
    `select c.id, c."tenantId", c.name, c."nextOccurrenceAt", c."approvedVersionId", c."createdBy", c."submittedBy"
     from "MarketingCampaign" c
     where c."tenantId" = $1 and c.id = $2 and c.engine = 'COMM_V1' and c.status = 'SCHEDULED'
       and c."nextOccurrenceAt" is not null and c."nextOccurrenceAt" <= $3
     for update skip locked`,
    [tenantId, campaignId, now.toISOString()],
  )).rows[0];
  if (!row) return { kind: "NOT_CLAIMED" };
  const storedNext = toDate(row.nextOccurrenceAt);
  const workspaceTimeZone = await getTenantTimeZone(tenantId, tx);
  const version = row.approvedVersionId
    ? (await tx.query<{ content: unknown }>(
      `select content from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2 and id = $3`,
      [tenantId, campaignId, row.approvedVersionId],
    )).rows[0] ?? null
    : null;
  const parsed = version ? scheduleFromVersionContent(version.content, workspaceTimeZone) : null;

  let plan: OccurrencePlan;
  let reason: ScheduleRunReason;
  let schedule: ParsedSchedule | null = null;
  if (!parsed || !parsed.ok) {
    // A SCHEDULED campaign always has an approved version with a valid schedule; if not, stop it safely.
    plan = {
      run: {
        occurrenceAt: storedNext, occurrenceKey: occurrenceKeyFor(storedNext), kind: "ONE_TIME", status: "SKIPPED", reason: "MISSED_AFTER_GRACE",
        lateByMs: now.getTime() - storedNext.getTime(), supersededOccurrences: 0, releaseAt: null, adjustment: "NONE",
        localDateTime: formatLocalDateTime(storedNext, workspaceTimeZone),
      },
      nextOccurrenceAt: null,
    };
    reason = "SCHEDULE_INVALID";
  } else {
    schedule = parsed.schedule;
    plan = planDueOccurrence(schedule, storedNext, now);
    reason = plan.run?.reason ?? "ON_TIME";
  }

  if (plan.run && plan.run.status === "DUE") {
    // Switched off at the occurrence: recorded and skipped (never run later as a stale occurrence).
    if (!(await isEmailCampaignsKeyOn(tx, tenantId, now))) reason = "FEATURE_DISABLED";
    else if (!(await isModuleEnabledForTenant(tenantId, "MARKETING", tx))) reason = "MODULE_DISABLED";
  }

  let outcome: MaterializeOutcome = { kind: "ADVANCED", nextOccurrenceAt: plan.nextOccurrenceAt?.toISOString() ?? null };
  if (plan.run) {
    const run = plan.run;
    const status: "DUE" | "SKIPPED" = run.status === "DUE" && (reason === "ON_TIME" || reason === "LATE_SEND") ? "DUE" : "SKIPPED";
    const timezone = schedule?.timezone ?? workspaceTimeZone;
    const runId = randomUUID();
    const inserted = (await tx.query<{ id: string }>(
      `insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "occurrenceKey", "idempotencyKey",
         "scheduledFor", status, "statusReason", "executionOwnerId", "releaseAt", reasons, "finishedAt", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
       on conflict ("campaignId", "occurrenceKey") do nothing
       returning id`,
      [
        runId, tenantId, campaignId, row.approvedVersionId, run.kind, run.occurrenceKey, `occ:${campaignId}:${run.occurrenceKey}`,
        run.occurrenceAt.toISOString(), status, reason, row.submittedBy ?? row.createdBy,
        status === "DUE" ? (run.releaseAt ?? now).toISOString() : null,
        {
          lateByMs: run.lateByMs,
          supersededOccurrences: run.supersededOccurrences,
          graceMinutes: MISSED_RUN_GRACE_MINUTES,
          lateSendWindowMinutes: lateSendWindowMinutes(schedule?.missedRunPolicy ?? null),
          dstAdjustment: run.adjustment,
          timezone,
          localDateTime: run.localDateTime,
          quietHoursDeferred: status === "DUE" && !!run.releaseAt && run.releaseAt.getTime() > now.getTime(),
        },
        status === "SKIPPED" ? now.toISOString() : null,
        now.toISOString(),
      ],
    )).rows[0];

    let notified = false;
    if (inserted) {
      if (row.createdBy) {
        await writeAuditRow(
          { id: row.createdBy, tenantId, changeSource: { kind: "CAMPAIGN", id: campaignId, label: row.name } },
          {
            action: status === "DUE" ? "COMM_CAMPAIGN_OCCURRENCE_DUE" : "COMM_CAMPAIGN_OCCURRENCE_SKIPPED",
            entityType: "MARKETING_CAMPAIGN", entityId: campaignId,
            after: { runId: inserted.id, occurrenceKey: run.occurrenceKey, status, reason, supersededOccurrences: run.supersededOccurrences },
          },
          tx,
        );
      }
      if (status === "SKIPPED" && row.createdBy) {
        const notice = skippedNotice(row.name, run.localDateTime, timezone, reason);
        await createUserNotification({
          tenantId, userId: row.createdBy, category: "MARKETING", title: notice.title, message: notice.message,
          data: { entityType: "MARKETING_CAMPAIGN", entityId: campaignId, runId: inserted.id, occurrenceAt: run.occurrenceKey, reason },
        }, tx);
        notified = true;
      }
    }
    outcome = {
      kind: "MATERIALISED", runId: inserted?.id ?? null, status, reason, occurrenceKey: run.occurrenceKey,
      superseded: run.supersededOccurrences, nextOccurrenceAt: plan.nextOccurrenceAt?.toISOString() ?? null, notified,
    };
  }

  // Advance in the same transaction, compare-and-swap on the value this claim read.
  await tx.query(
    `update "MarketingCampaign" set "nextOccurrenceAt" = $4
     where "tenantId" = $1 and id = $2 and engine = 'COMM_V1' and status = 'SCHEDULED' and "nextOccurrenceAt" = $3`,
    [tenantId, campaignId, storedNext.toISOString(), plan.nextOccurrenceAt?.toISOString() ?? null],
  );
  // WP-3H (coordinator ruling): a one-time campaign whose only occurrence was skipped ends FAILED
  // (OCCURRENCE_MISSED) instead of staying SCHEDULED with nothing left to run.
  if (outcome.kind === "MATERIALISED" && outcome.status === "SKIPPED" && !plan.nextOccurrenceAt && plan.run?.kind === "ONE_TIME") {
    await failMissedOneTimeCampaign(tx, tenantId, campaignId, { runId: outcome.runId, runReason: outcome.reason, now });
  }
  return outcome;
}

function workerScope<T>(tenantId: string, work: (tx: Queryable) => Promise<T>) {
  return runWithTenantContext({ tenantId, userId: null, roleId: null, requestId: getTenantContext()?.requestId }, () =>
    withTransaction({ id: "", tenantId, roleId: null }, async tx => {
      // A worker never borrows a human actor (also clears pooled GUCs on the owner pool).
      await tx.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)", [tenantId]);
      return work(tx);
    }));
}

/** The job body: materialise every due occurrence (at most `limit` campaigns per call). */
export async function materializeDueCampaignOccurrences(options: { now?: Date; limit?: number } = {}): Promise<ScheduleJobResult> {
  const now = options.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("INVALID_SCHEDULER_CLOCK");
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)));
  const result: ScheduleJobResult = { examined: 0, due: 0, skipped: 0, superseded: 0, advanced: 0, alreadyMaterialised: 0, notClaimed: 0, notified: 0, failed: 0 };
  const candidates = await queryAsSystem<{ id: string; tenantId: string }>(
    `/* campaign scheduler discovery */ select c.id, c."tenantId" from "MarketingCampaign" c
     join "Tenant" t on t.id = c."tenantId" and t.status = 'ACTIVE'
     where c.engine = 'COMM_V1' and c.status = 'SCHEDULED' and c."nextOccurrenceAt" is not null and c."nextOccurrenceAt" <= $1
     order by c."nextOccurrenceAt" asc, c.id asc
     limit $2`,
    [now.toISOString(), limit],
  );
  for (const candidate of candidates) {
    result.examined += 1;
    try {
      const outcome = await workerScope(candidate.tenantId, tx => materializeCampaignOccurrence(tx, candidate.tenantId, candidate.id, now));
      if (outcome.kind === "NOT_CLAIMED") result.notClaimed += 1;
      else if (outcome.kind === "ADVANCED") result.advanced += 1;
      else if (!outcome.runId) result.alreadyMaterialised += 1;
      else {
        if (outcome.status === "DUE") result.due += 1;
        else result.skipped += 1;
        result.superseded += outcome.superseded;
        if (outcome.notified) result.notified += 1;
      }
    } catch (error) {
      result.failed += 1;
      logEvent("warn", "comm_campaign_schedule.failed", {
        tenantId: candidate.tenantId, campaignId: candidate.id,
        errorName: error instanceof Error ? error.name : "unknown", errorCode: (error as { code?: string })?.code ?? null,
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Calendar: upcoming occurrences per workspace (GET /api/communications/campaigns/calendar).
// ---------------------------------------------------------------------------------------------
export const CALENDAR_DEFAULT_DAYS = 31;
export const CALENDAR_MAX_DAYS = 92;
export const CALENDAR_MAX_PER_CAMPAIGN = 200;
export const CALENDAR_MAX_ENTRIES = 2000;

export type CalendarEntry = {
  source: "SCHEDULED" | "RUN";
  campaignId: string;
  campaignName: string;
  occurrenceKey: string;
  occurrenceAt: string;
  /** Local time in the schedule's zone, and in the workspace's zone ("YYYY-MM-DDTHH:MM"). */
  scheduleTimezone: string;
  scheduleLocalDateTime: string;
  workspaceLocalDateTime: string;
  kind: "ONE_TIME" | "RECURRING";
  dstAdjustment: string;
  /** When quiet hours would hold the start back: the end of the window. */
  quietHoursReleaseAt: string | null;
  runId: string | null;
  runStatus: string | null;
  runReason: string | null;
};

function parseInstant(value: string | null | undefined, field: string): Date | null {
  if (value === null || value === undefined || value === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) throw new CampaignServiceError("INVALID_INPUT", { field });
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new CampaignServiceError("INVALID_INPUT", { field });
  return date;
}

/** Read access to campaigns: either campaign right, the feature keys and MARKETING (as WP-3A "read"). */
async function assertCalendarAccess(tx: Queryable, user: CampaignUser, now: Date) {
  const tenantId = user.tenantId!;
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  const actor = { kind: "USER" as const, isTenantAdmin: user.isTenantAdmin === true, isPartner: user.isPartner === true, rights: campaignRoleRightsFor(user) };
  const manage = evaluateCommunicationAction("communication.campaign.manage", snapshot, actor, { now });
  const result = manage.allowed ? manage : evaluateCommunicationAction("communication.campaign.approve", snapshot, actor, { now });
  if (!result.allowed) throw new CommGateError(result.code);
  if (!(await isModuleEnabledForTenant(tenantId, "MARKETING", tx))) throw new CampaignServiceError("MODULE_DISABLED");
}

export async function getCampaignCalendar(user: CampaignUser, query: { from?: string | null; to?: string | null }, now = new Date()) {
  if (!user?.id || !user.tenantId) throw new CampaignServiceError("TENANT_CONTEXT_REQUIRED");
  const from = parseInstant(query.from, "from") ?? now;
  const to = parseInstant(query.to, "to") ?? new Date(from.getTime() + CALENDAR_DEFAULT_DAYS * 86_400_000);
  if (to.getTime() <= from.getTime()) throw new CampaignServiceError("INVALID_INPUT", { field: "to" });
  if (to.getTime() - from.getTime() > CALENDAR_MAX_DAYS * 86_400_000) throw new CampaignServiceError("INVALID_INPUT", { field: "to" });
  const tenantId = user.tenantId;
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async tx => {
    await assertCalendarAccess(tx, user, now);
    const workspaceTimeZone = await getTenantTimeZone(tenantId, tx);
    const campaigns = (await tx.query<{ id: string; name: string; nextOccurrenceAt: Date | string; approvedVersionId: string; content: unknown }>(
      `select c.id, c.name, c."nextOccurrenceAt", c."approvedVersionId", v.content
       from "MarketingCampaign" c
       join "MarketingCampaignVersion" v on v."tenantId" = c."tenantId" and v.id = c."approvedVersionId"
       where c."tenantId" = $1 and c.engine = 'COMM_V1' and c.status = 'SCHEDULED' and c."nextOccurrenceAt" is not null
         and c."nextOccurrenceAt" <= $2
       order by c."nextOccurrenceAt" asc, c.id asc
       limit 500`,
      [tenantId, to.toISOString()],
    )).rows;
    const runs = (await tx.query<{ id: string; campaignId: string; name: string; kind: string; status: string; statusReason: string | null; occurrenceKey: string; scheduledFor: Date | string; releaseAt: Date | string | null; reasons: Record<string, unknown> | null }>(
      `select r.id, r."campaignId", c.name, r.kind, r.status, r."statusReason", r."occurrenceKey", r."scheduledFor", r."releaseAt", r.reasons
       from "MarketingCampaignRun" r
       join "MarketingCampaign" c on c."tenantId" = r."tenantId" and c.id = r."campaignId"
       where r."tenantId" = $1 and c.engine = 'COMM_V1' and r."scheduledFor" is not null and r."scheduledFor" >= $2 and r."scheduledFor" <= $3
       order by r."scheduledFor" asc, r.id asc
       limit $4`,
      [tenantId, from.toISOString(), to.toISOString(), CALENDAR_MAX_ENTRIES + 1],
    )).rows;

    let truncated = runs.length > CALENDAR_MAX_ENTRIES;
    const entries: CalendarEntry[] = [];
    const seen = new Set<string>();
    for (const run of runs.slice(0, CALENDAR_MAX_ENTRIES)) {
      const at = toDate(run.scheduledFor);
      const timezone = typeof run.reasons?.timezone === "string" ? run.reasons.timezone : workspaceTimeZone;
      seen.add(`${run.campaignId}|${run.occurrenceKey}`);
      entries.push({
        source: "RUN", campaignId: run.campaignId, campaignName: run.name, occurrenceKey: run.occurrenceKey, occurrenceAt: at.toISOString(),
        scheduleTimezone: timezone, scheduleLocalDateTime: formatLocalDateTime(at, timezone), workspaceLocalDateTime: formatLocalDateTime(at, workspaceTimeZone),
        kind: run.kind === "RECURRING" ? "RECURRING" : "ONE_TIME", dstAdjustment: typeof run.reasons?.dstAdjustment === "string" ? run.reasons.dstAdjustment : "NONE",
        quietHoursReleaseAt: run.releaseAt && run.reasons?.quietHoursDeferred === true ? toDate(run.releaseAt).toISOString() : null,
        runId: run.id, runStatus: run.status, runReason: run.statusReason,
      });
    }
    for (const campaign of campaigns) {
      const parsed = scheduleFromVersionContent(campaign.content, workspaceTimeZone);
      if (!parsed.ok) continue;
      const schedule = parsed.schedule;
      const since = schedule.kind === "ONE_TIME" ? from : toDate(campaign.nextOccurrenceAt);
      const projected = projectOccurrences(schedule, since, from, to, CALENDAR_MAX_PER_CAMPAIGN);
      if (projected.truncated) truncated = true;
      for (const occurrence of projected.occurrences) {
        const key = occurrenceKeyFor(occurrence.at);
        if (seen.has(`${campaign.id}|${key}`)) continue;
        entries.push({
          source: "SCHEDULED", campaignId: campaign.id, campaignName: campaign.name, occurrenceKey: key, occurrenceAt: occurrence.at.toISOString(),
          scheduleTimezone: schedule.timezone, scheduleLocalDateTime: formatLocalDateTime(occurrence.at, schedule.timezone),
          workspaceLocalDateTime: formatLocalDateTime(occurrence.at, workspaceTimeZone), kind: schedule.kind, dstAdjustment: occurrence.adjustment,
          quietHoursReleaseAt: quietHoursReleaseAt(occurrence.at, schedule.quietHours)?.toISOString() ?? null,
          runId: null, runStatus: null, runReason: null,
        });
      }
    }
    entries.sort((a, b) => a.occurrenceAt.localeCompare(b.occurrenceAt) || a.campaignId.localeCompare(b.campaignId));
    if (entries.length > CALENDAR_MAX_ENTRIES) truncated = true;
    return {
      timeZone: workspaceTimeZone,
      from: from.toISOString(),
      to: to.toISOString(),
      graceMinutes: MISSED_RUN_GRACE_MINUTES,
      occurrences: entries.slice(0, CALENDAR_MAX_ENTRIES),
      truncated,
    };
  });
}
