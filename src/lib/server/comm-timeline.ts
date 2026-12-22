import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import type { Queryable } from "@/lib/db/query";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { cleanSource, type ChangeSource } from "@/lib/change-source";
import { ensureSystemActivityType, getObjectId } from "@/lib/repositories/activities-postgres";
import { createUserNotification } from "@/lib/server/notifications";
import { logEvent } from "@/lib/server/logger";
import { signalRecordChanged, type RealtimeRecordType } from "@/lib/server/realtime-record-refs";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import {
  isLaterEvent,
  isSortEligible,
  lifecycleEventForStatus,
  messageActivityOutcome,
  nextSortAt,
  SORT_ELIGIBLE_EVENT_TYPES,
  timelineEventLabel,
  timelineReason,
  type LifecycleEventType,
  type ProviderTimelineEventType,
  type TimelineEvent,
  type TimelineEventSource,
  type TimelineEventType,
} from "@/lib/communication-timeline/events";

// Communications P2 WP-L (P2_PLAN §7.8; spec §10; D13, D14; T07, T09, T27): the timeline projection
// of a client-domain email (CommunicationOutbox, dispatcher COMM_SERVICE) onto its lead or
// opportunity.
//
// One primary activity per message (system type Email), created for the message's linked record.
// Its outcome follows the message's own state; "latestEventAt/Type" hold the latest ELIGIBLE event
// (events.ts SORT_ELIGIBLE_EVENT_TYPES) and "activitySortAt" = max(activity time, that event), both
// monotonic: an old or replayed event never moves a card backwards. The nested history is
// "CommunicationMessageEvent": one LIFECYCLE row per status the message reached, one PROVIDER row per
// projected provider event (keyed by the inbox id, so genuine repeats are kept and a replay adds
// nothing). The message content is NEVER copied here: WP-J keeps it only in the sealed snapshot
// (WP-K), and the modal reads it from there.
//
// Two writers, one rule set (syncMessageTimeline), both holding the outbox row lock first
// (FOR NO KEY UPDATE, the same lock the projection and the claim path take), then the activity row:
//   1. comm-projection.ts calls projectTenantMessageEvent() inside its own transaction for every
//      provider event it applies to a tenant message (exactly once per inbox row), in a savepoint so a
//      timeline failure can never block suppression or state;
//   2. the recurring job syncMessageTimelines() catches every status change the CRM makes itself
//      (intent QUEUED, SENT, FAILED, SUPPRESSED, CANCELLED, EXPIRED, UNKNOWN_ACCEPTANCE) by finding
//      recently updated COMM_SERVICE rows whose current status has no LIFECYCLE row yet.
// Every change queues a record-scoped realtime invalidation (realtime-record-refs.ts) in the same
// transaction, so an open timeline refreshes after commit. Notifications (spec §10 defaults) are
// written in the same transaction: exactly once per message and rule, with a per-user cooldown.
//
// Registration (not done here; job-registry.ts and scripts/worker.ts are shared files): see the
// WP-L report §4.

const ID_BYTES = 18; // 24 base64url characters: matches ^[A-Za-z0-9_-]{16,64}$
const newId = () => randomBytes(ID_BYTES).toString("base64url");
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SENDER_NOTIFICATION_COOLDOWN_SECONDS = 10 * 60;
export const LOW_CREDIT_REALERT_SECONDS = 6 * 60 * 60;
export const MESSAGE_HISTORY_RETENTION_DAYS = 730; // input I7: 2 years
const MAX_EVENTS_PER_MESSAGE = 50;

type OutboxTimelineRow = {
  id: string;
  tenantId: string;
  status: string;
  deliveryState: string;
  acceptedAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  error: string | null;
  entityType: string | null;
  entityId: string | null;
  createdBy: string | null;
  actorKind: string | null;
  entryPoint: string | null;
  sourceId: string | null;
  activityId: string | null;
};

const OUTBOX_SQL = `select id, "tenantId", status, coalesce("deliveryState", 'NONE') as "deliveryState", "acceptedAt", "sentAt", "createdAt", "updatedAt",
    error, "entityType", "entityId", "createdBy", "actorKind", "entryPoint", "sourceId", "activityId"
  from public."CommunicationOutbox" where "tenantId" = $1 and id = $2 and dispatcher = 'COMM_SERVICE' and channel = 'EMAIL' for no key update`;

export type ProviderTimelineEvent = {
  inboxId: string;
  eventType: ProviderTimelineEventType;
  bounceType: "PERMANENT" | "TRANSIENT" | "UNDETERMINED" | null;
  occurredAt: Date;
  isSimulator: boolean;
};

export type NotificationRuleSettings = {
  notifySenderOnBounce: boolean;
  notifySenderOnComplaint: boolean;
  notifySenderOnFailure: boolean;
  lowCreditAlertsEnabled: boolean;
  lowCreditThreshold: number;
};
export const DEFAULT_NOTIFICATION_SETTINGS: NotificationRuleSettings = {
  notifySenderOnBounce: true,
  notifySenderOnComplaint: true,
  notifySenderOnFailure: true,
  lowCreditAlertsEnabled: true,
  lowCreditThreshold: 100,
};

export async function loadNotificationSettings(client: Queryable, tenantId: string): Promise<NotificationRuleSettings> {
  const row = (await client.query<NotificationRuleSettings>(
    `select "notifySenderOnBounce", "notifySenderOnComplaint", "notifySenderOnFailure", "lowCreditAlertsEnabled", "lowCreditThreshold"
       from public."CommunicationNotificationSetting" where "tenantId" = $1`, [tenantId])).rows[0];
  return row ? { ...DEFAULT_NOTIFICATION_SETTINGS, ...row } : { ...DEFAULT_NOTIFICATION_SETTINGS };
}

function lifecycleTime(row: OutboxTimelineRow, type: LifecycleEventType): Date {
  if (type === "QUEUED") return row.createdAt;
  if (type === "SENT") return row.acceptedAt ?? row.sentAt ?? row.updatedAt;
  return row.updatedAt;
}

async function insertLifecycle(client: Queryable, row: OutboxTimelineRow, type: LifecycleEventType): Promise<string | null> {
  const detail = type === "FAILED" || type === "SUPPRESSED" || type === "CANCELLED" || type === "EXPIRED" || type === "UNKNOWN_ACCEPTANCE"
    ? (row.error && CODE.test(row.error) ? row.error : null) : null;
  const inserted = await client.query<{ id: string }>(
    `insert into public."CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "detailCode", "occurredAt")
     values ($1, $2, $3, 'LIFECYCLE', $4, $5, $6)
     on conflict ("tenantId", "outboxId", "eventType") where source = 'LIFECYCLE' do nothing returning id`,
    [newId(), row.tenantId, row.id, type, detail, lifecycleTime(row, type)]);
  return inserted.rows[0]?.id ?? null;
}

async function insertProvider(client: Queryable, row: OutboxTimelineRow, event: ProviderTimelineEvent): Promise<string | null> {
  const inserted = await client.query<{ id: string }>(
    `insert into public."CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "bounceType", "occurredAt", "inboxId", "isSimulator")
     values ($1, $2, $3, 'PROVIDER', $4, $5, $6, $7, $8)
     on conflict ("inboxId") where "inboxId" is not null do nothing returning id`,
    [newId(), row.tenantId, row.id, event.eventType, event.eventType === "BOUNCE" ? (event.bounceType ?? "UNDETERMINED") : null, event.occurredAt, event.inboxId, event.isSimulator]);
  return inserted.rows[0]?.id ?? null;
}

// Fallback for the job path: provider events the projection already applied to this message but
// whose timeline row is missing (the projection hook runs in a savepoint and may have failed). Only
// events the projection accepted as this message's: PROJECTED, IGNORED_SIMULATOR, or a matched
// STATUS_CONFLICT (late evidence); never a context or recipient mismatch.
async function backfillProviderEvents(client: Queryable, row: OutboxTimelineRow): Promise<number> {
  const result = await client.query(
    `insert into public."CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "bounceType", "occurredAt", "inboxId", "isSimulator")
     select 'b' || substr(md5(i.id || clock_timestamp()::text), 1, 23), $1, $2, 'PROVIDER', i."eventType",
            case when i."eventType" = 'BOUNCE' then i."bounceType" end, i."occurredAt", i.id, i."isSimulator"
       from public."CommunicationEventProjection" p join comm.provider_event_inbox i on i.id = p."inboxId"
      where p."matchedScope" = 'TENANT' and p."matchedId" = $2
        and (p.status in ('PROJECTED', 'IGNORED_SIMULATOR') or (p.status = 'QUARANTINED' and p."lastErrorCode" = 'STATUS_CONFLICT'))
        and not exists (select 1 from public."CommunicationMessageEvent" e where e."inboxId" = i.id)
      limit 200
     on conflict ("inboxId") where "inboxId" is not null do nothing`,
    [row.tenantId, row.id]);
  return result.rowCount ?? 0;
}

type ActivityRow = { id: string; createdAt: Date; activitySortAt: Date | null; latestEventAt: Date | null; latestEventType: string | null; outcome: string | null };

function sourceFor(row: OutboxTimelineRow): ChangeSource | null {
  switch (row.entryPoint) {
    case "WORKFLOW": return cleanSource({ kind: "AUTOMATION", id: row.sourceId, label: "Workflow" });
    case "API": return cleanSource({ kind: "API_KEY", id: row.sourceId, label: null });
    case "CAMPAIGN": return cleanSource({ kind: "CAMPAIGN", id: row.sourceId, label: null });
    default: return null;
  }
}

/** The message's activity, created on first sight for its linked lead or opportunity. */
async function ensureActivity(client: Queryable, row: OutboxTimelineRow): Promise<{ activity: ActivityRow; created: boolean } | null> {
  const lock = (id: string) => client.query<ActivityRow>(
    `select id, "createdAt", "activitySortAt", "latestEventAt", "latestEventType", outcome from public."Activity" where id = $1 and "tenantId" = $2 for update`,
    [id, row.tenantId]).then(result => result.rows[0] ?? null);
  if (row.activityId) {
    const existing = await lock(row.activityId);
    if (existing) return { activity: existing, created: false };
  }
  const entityType = String(row.entityType ?? "").toUpperCase();
  if (!row.entityId || (entityType !== "LEAD" && entityType !== "OPPORTUNITY")) return null;
  const table = entityType === "LEAD" ? "Lead" : "Opportunity";
  // Who it's "by": the person who sent it, else the record's owner, else the workspace's first user
  // (a workflow, API or campaign send has no person; the activity needs a real user). Same rule as
  // the legacy createMessageActivity.
  const owner = (await client.query<{ recordId: string | null; userId: string | null }>(
    `select r.id as "recordId",
            coalesce((select id from public."User" where id = $3 and "tenantId" = $1),
                     (select id from public."User" where id = r."ownerId" and "tenantId" = $1),
                     (select id from public."User" where "tenantId" = $1 order by "createdAt" asc limit 1)) as "userId"
       from public."${table}" r where r.id = $2 and r."tenantId" = $1`,
    [row.tenantId, row.entityId, row.actorKind === "USER" ? row.createdBy ?? "" : ""])).rows[0];
  if (!owner?.recordId || !owner.userId) return null;
  const actor = { id: owner.userId, tenantId: row.tenantId };
  const typeId = await ensureSystemActivityType(actor, "EMAIL", client);
  const objectId = await getObjectId(actor, client);
  const created = (await client.query<ActivityRow>(
    `insert into public."Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget",
                                    "isRecurring", "recurrenceRule", "seriesId", "createdBy", "createdAt", "updatedAt", "createdSource")
     values ($1, $2, $3, $4, $5, $6, $7, null, null, $8, 'PENDING', null, false, null, null, $9, $8, now(), $10)
     returning id, "createdAt", "activitySortAt", "latestEventAt", "latestEventType", outcome`,
    [newId(), row.tenantId, objectId, typeId, entityType === "LEAD" ? row.entityId : null, entityType === "OPPORTUNITY" ? row.entityId : null,
      messageActivityOutcome(row), row.createdAt, owner.userId, sourceFor(row)])).rows[0];
  if (!created) return null;
  // Not "updatedAt": linking the activity is not a change of the message.
  await client.query(`update public."CommunicationOutbox" set "activityId" = $1 where "tenantId" = $2 and id = $3`, [created.id, row.tenantId, row.id]);
  return { activity: created, created: true };
}

async function refreshActivity(client: Queryable, row: OutboxTimelineRow, activity: ActivityRow): Promise<boolean> {
  const eligible = (await client.query<{ type: string; at: Date }>(
    `select e."eventType" as type, e."occurredAt" as at from public."CommunicationMessageEvent" e
      where e."tenantId" = $1 and e."outboxId" = $2 and e."eventType" = any($3::text[])
        -- 22 Dec 2026: an automatic-looking open/click never becomes the activity's "latest activity".
        and not exists (select 1 from public."CommunicationTrackingEvent" t where t."tenantId" = e."tenantId" and t.id = e."inboxId" and t."suspectedAutomated")`,
    [row.tenantId, row.id, [...SORT_ELIGIBLE_EVENT_TYPES]])).rows;
  let latest: { type: string; at: Date } | null = activity.latestEventType && activity.latestEventAt ? { type: activity.latestEventType, at: activity.latestEventAt } : null;
  for (const event of eligible) if (isLaterEvent(event, latest)) latest = event;
  const outcome = messageActivityOutcome(row);
  const sortAt = latest ? nextSortAt(activity.createdAt, activity.activitySortAt, latest.at) : activity.activitySortAt;
  const same = outcome === activity.outcome
    && (latest?.type ?? null) === (activity.latestEventType ?? null)
    && (latest ? new Date(latest.at).getTime() : null) === (activity.latestEventAt ? new Date(activity.latestEventAt).getTime() : null)
    && (sortAt ? sortAt.getTime() : null) === (activity.activitySortAt ? new Date(activity.activitySortAt).getTime() : null);
  if (same) return false;
  // The guard keeps the sort key monotonic even against a concurrent writer that slipped past the lock.
  await client.query(
    `update public."Activity" set outcome = $3, "latestEventAt" = $4, "latestEventType" = $5,
       "activitySortAt" = case when $6::timestamptz is null then "activitySortAt" else greatest(coalesce("activitySortAt", "createdAt"), $6::timestamptz) end,
       "updatedAt" = now()
     where id = $1 and "tenantId" = $2`,
    [activity.id, row.tenantId, outcome, latest?.at ?? null, latest?.type ?? null, sortAt]);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Notification rules (spec §10 defaults): routine send/delivery/open/click off; a hard bounce, a
// complaint or a failure on a user's own send notifies that user. Exactly once per message and rule
// (the first matching history row), at most one per user and rule per cooldown (bulk failures are
// aggregated into the first), never for simulator traffic or a workflow/API/campaign send, and only
// when the workspace rule is on and the user has not muted the COMMUNICATIONS category.
// ---------------------------------------------------------------------------------------------
export type SenderRule = "SENDER_BOUNCE" | "SENDER_COMPLAINT" | "SENDER_FAILURE";
const RULE_SETTING: Record<SenderRule, keyof NotificationRuleSettings> = {
  SENDER_BOUNCE: "notifySenderOnBounce",
  SENDER_COMPLAINT: "notifySenderOnComplaint",
  SENDER_FAILURE: "notifySenderOnFailure",
};
const RULE_TEXT: Record<SenderRule, { title: string; message: string }> = {
  SENDER_BOUNCE: { title: "An email you sent bounced", message: "The recipient's mail server refused it permanently. The address is now suppressed. Open the record to see the message history." },
  SENDER_COMPLAINT: { title: "An email you sent was marked as spam", message: "The recipient reported it as spam and will get no more emails from this workspace. Open the record to see the message history." },
  SENDER_FAILURE: { title: "An email you sent wasn't delivered", message: "It failed before reaching the recipient. Open the record to see why." },
};
// Which history rows count for a rule (the "first" one notifies).
const RULE_ROWS: Record<SenderRule, string> = {
  SENDER_BOUNCE: `(source = 'PROVIDER' and "eventType" = 'BOUNCE' and "bounceType" = 'PERMANENT' and not "isSimulator")`,
  SENDER_COMPLAINT: `(source = 'PROVIDER' and "eventType" = 'COMPLAINT' and not "isSimulator")`,
  SENDER_FAILURE: `((source = 'LIFECYCLE' and "eventType" = 'FAILED') or (source = 'PROVIDER' and "eventType" in ('REJECT', 'RENDERING_FAILURE') and not "isSimulator"))`,
};

/** Which sender rule (if any) a newly inserted history row triggers. Pure. */
export function senderRuleFor(event: { source: TimelineEventSource; type: string; bounceType?: string | null; simulator?: boolean }): SenderRule | null {
  if (event.source === "LIFECYCLE") return event.type === "FAILED" ? "SENDER_FAILURE" : null;
  if (event.simulator) return null;
  if (event.type === "BOUNCE") return event.bounceType === "PERMANENT" ? "SENDER_BOUNCE" : null;
  if (event.type === "COMPLAINT") return "SENDER_COMPLAINT";
  if (event.type === "REJECT" || event.type === "RENDERING_FAILURE") return "SENDER_FAILURE";
  return null;
}

async function maybeNotifySender(client: Queryable, row: OutboxTimelineRow, rule: SenderRule, insertedId: string, settings: NotificationRuleSettings, activityId: string | null): Promise<boolean> {
  if (row.actorKind !== "USER" || !row.createdBy) return false;
  if (!settings[RULE_SETTING[rule]]) return false;
  const prior = (await client.query<{ n: number }>(
    `select count(*)::int as n from public."CommunicationMessageEvent" where "tenantId" = $1 and "outboxId" = $2 and id <> $3 and ${RULE_ROWS[rule]}`,
    [row.tenantId, row.id, insertedId])).rows[0]?.n ?? 0;
  if (prior > 0) return false;
  const recent = (await client.query(
    `select 1 from public."Notification" where "userId" = $1 and "tenantId" = $2 and "createdAt" > now() - make_interval(secs => $3::int) and data->>'rule' = $4 limit 1`,
    [row.createdBy, row.tenantId, SENDER_NOTIFICATION_COOLDOWN_SECONDS, rule])).rows.length;
  if (recent) return false;
  const text = RULE_TEXT[rule];
  const entityType = String(row.entityType ?? "").toUpperCase();
  await createUserNotification({
    tenantId: row.tenantId,
    userId: row.createdBy,
    title: text.title,
    message: text.message,
    category: "COMMUNICATIONS",
    data: {
      type: `COMMUNICATION_${rule}`,
      rule,
      messageRef: row.id,
      ...(activityId ? { activityId } : {}),
      ...(row.entityId && (entityType === "LEAD" || entityType === "OPPORTUNITY") ? { entityType, entityId: row.entityId } : {}),
    },
  }, client);
  return true;
}

export type TimelineSyncResult = { found: boolean; lifecycleAdded: number; providerAdded: boolean; activityCreated: boolean; activityChanged: boolean; notified: SenderRule[] };

/**
 * The one rule set. Must run inside a transaction scoped to the message's workspace
 * (app.tenant_id). Idempotent: a second run with the same input changes nothing.
 */
export async function syncMessageTimeline(
  client: Queryable,
  input: { tenantId: string; outboxId: string; providerEvent?: ProviderTimelineEvent | null; backfillProvider?: boolean },
): Promise<TimelineSyncResult> {
  const result: TimelineSyncResult = { found: false, lifecycleAdded: 0, providerAdded: false, activityCreated: false, activityChanged: false, notified: [] };
  const row = (await client.query<OutboxTimelineRow>(OUTBOX_SQL, [input.tenantId, input.outboxId])).rows[0];
  if (!row) return result;
  result.found = true;
  const inserted: Array<{ id: string; source: TimelineEventSource; type: string; bounceType?: string | null; simulator?: boolean }> = [];
  // Every message starts with "Queued"; then the status it is in now.
  for (const type of new Set<LifecycleEventType>(["QUEUED", ...[lifecycleEventForStatus(row.status)].filter((value): value is LifecycleEventType => value !== null)])) {
    const id = await insertLifecycle(client, row, type);
    if (id) {
      result.lifecycleAdded++;
      inserted.push({ id, source: "LIFECYCLE", type });
    }
  }
  if (input.providerEvent) {
    const id = await insertProvider(client, row, input.providerEvent);
    if (id) {
      result.providerAdded = true;
      inserted.push({ id, source: "PROVIDER", type: input.providerEvent.eventType, bounceType: input.providerEvent.bounceType, simulator: input.providerEvent.isSimulator });
    }
  }
  if (input.backfillProvider) {
    // Reads comm.* (granted to the CRM login by 0172 comm_admin_grant_crm_reader); a missing grant or
    // any error here must not stop the lifecycle/activity sync, so it runs in its own savepoint.
    await client.query("savepoint comm_timeline_backfill");
    try {
      if ((await backfillProviderEvents(client, row)) > 0) result.providerAdded = true;
      await client.query("release savepoint comm_timeline_backfill");
    } catch (error) {
      await client.query("rollback to savepoint comm_timeline_backfill");
      logEvent("warn", "comm_timeline_backfill_failed", { messageRef: row.id, code: (error as { code?: string })?.code ?? "TIMELINE_ERROR" });
    }
  }

  const ensured = await ensureActivity(client, row);
  if (ensured) {
    result.activityCreated = ensured.created;
    result.activityChanged = await refreshActivity(client, row, ensured.activity);
  }

  const rules = inserted.map(event => ({ event, rule: senderRuleFor(event) })).filter((entry): entry is { event: (typeof inserted)[number]; rule: SenderRule } => entry.rule !== null);
  if (rules.length) {
    const settings = await loadNotificationSettings(client, row.tenantId);
    for (const { event, rule } of rules) {
      if (result.notified.includes(rule)) continue;
      if (await maybeNotifySender(client, row, rule, event.id, settings, ensured?.activity.id ?? null)) result.notified.push(rule);
    }
  }

  const entityType = String(row.entityType ?? "").toUpperCase();
  const changed = result.lifecycleAdded > 0 || result.providerAdded || result.activityCreated || result.activityChanged;
  if (changed && row.entityId && (entityType === "LEAD" || entityType === "OPPORTUNITY")) {
    await signalRecordChanged(client, { tenantId: row.tenantId, entityType: entityType as RealtimeRecordType, entityId: row.entityId });
  }
  return result;
}

/**
 * The projection hook (comm-projection.ts decideTenant): one applied provider event of a tenant
 * message, inside the projection's transaction (already scoped to the workspace, outbox row already
 * locked). Runs in a savepoint: a failure here is logged and rolled back to the savepoint, so the
 * projection's own effects (state, credits, suppression) always commit; the sync job's backfill
 * repairs the missing row later.
 */
export async function projectTenantMessageEvent(
  client: Queryable,
  input: { tenantId: string; outboxId: string; inboxId: string; eventType: string; bounceType: string | null; occurredAt: Date; isSimulator: boolean },
): Promise<void> {
  if (!(["SEND", "DELIVERY", "BOUNCE", "COMPLAINT", "REJECT", "DELIVERY_DELAY", "RENDERING_FAILURE", "OPEN", "CLICK"] as const).includes(input.eventType as ProviderTimelineEventType)) return;
  await client.query("savepoint comm_timeline");
  try {
    await syncMessageTimeline(client, {
      tenantId: input.tenantId,
      outboxId: input.outboxId,
      providerEvent: {
        inboxId: input.inboxId,
        eventType: input.eventType as ProviderTimelineEventType,
        bounceType: input.bounceType === "PERMANENT" || input.bounceType === "TRANSIENT" || input.bounceType === "UNDETERMINED" ? input.bounceType : null,
        occurredAt: input.occurredAt,
        isSimulator: input.isSimulator,
      },
    });
    await client.query("release savepoint comm_timeline");
  } catch (error) {
    await client.query("rollback to savepoint comm_timeline");
    logEvent("warn", "comm_timeline_projection_failed", { inboxId: input.inboxId, code: (error as { code?: string })?.code ?? "TIMELINE_ERROR" });
  }
}

// ---------------------------------------------------------------------------------------------
// Job: status changes the CRM makes itself.
// ---------------------------------------------------------------------------------------------
export type SyncMessageTimelinesOptions = {
  /** Messages per run (1–500, default 200). */
  limit?: number;
  /** How far back updated rows are looked at (default 24 h). */
  windowSeconds?: number;
  /** Stop starting new messages after this long (default 20 s). */
  maxDurationMs?: number;
  connect?: () => Promise<PoolClient>;
};
export type SyncMessageTimelinesResult = { examined: number; synced: number; activitiesCreated: number; notified: number; failed: number };

// Bounded by CommunicationOutbox_comm_updated_idx (0194): recently updated COMM_SERVICE rows whose
// current status has no LIFECYCLE row yet (the unique LIFECYCLE index answers the probe).
const DISCOVER_SQL = `select o."tenantId", o.id from public."CommunicationOutbox" o
  where o.dispatcher = 'COMM_SERVICE' and o.channel = 'EMAIL' and o."updatedAt" >= clock_timestamp() - make_interval(secs => $1::int)
    and o.status in ('QUEUED', 'SENT', 'FAILED', 'SUPPRESSED', 'CANCELLED', 'EXPIRED', 'UNKNOWN_ACCEPTANCE')
    and not exists (select 1 from public."CommunicationMessageEvent" e
                     where e."tenantId" = o."tenantId" and e."outboxId" = o.id and e.source = 'LIFECYCLE' and e."eventType" = o.status)
  order by o."updatedAt", o.id limit $2`;

async function inTenantTransaction<T>(client: PoolClient, tenantId: string, work: () => Promise<T>): Promise<T> {
  await client.query("begin");
  try {
    await client.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true), set_config('lock_timeout', '5s', true)", [tenantId]);
    const value = await work();
    assertCommitted(await client.query("commit"));
    return value;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

/** One bounded run of the timeline sync job. Owner pool (cross-tenant discovery), one short transaction per message. */
export async function syncMessageTimelines(options: SyncMessageTimelinesOptions = {}): Promise<SyncMessageTimelinesResult> {
  const limit = options.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("COMM_TIMELINE_BATCH_INVALID");
  const windowSeconds = options.windowSeconds ?? 24 * 60 * 60;
  const maxDurationMs = options.maxDurationMs ?? 20_000;
  const result: SyncMessageTimelinesResult = { examined: 0, synced: 0, activitiesCreated: 0, notified: 0, failed: 0 };
  const client = await (options.connect ?? (() => getPool().connect()))();
  let broken = false;
  try {
    const started = Date.now();
    const due = (await client.query<{ tenantId: string; id: string }>(DISCOVER_SQL, [windowSeconds, limit])).rows;
    for (const message of due) {
      if (Date.now() - started > maxDurationMs) break;
      result.examined++;
      try {
        const synced = await inTenantTransaction(client, message.tenantId, () => syncMessageTimeline(client, { tenantId: message.tenantId, outboxId: message.id, backfillProvider: true }));
        if (synced.found) result.synced++;
        if (synced.activityCreated) result.activitiesCreated++;
        result.notified += synced.notified.length;
      } catch (error) {
        result.failed++;
        logEvent("warn", "comm_timeline_sync_failed", { messageRef: message.id, code: (error as { code?: string })?.code ?? "TIMELINE_ERROR" });
      }
    }
    return result;
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    client.release(broken || undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Job: low credit balance notifies the workspace admins (spec §10 "low credits ... on").
// ---------------------------------------------------------------------------------------------
export type LowCreditDecision = "ALERT" | "REARM" | "NONE";

/** One low episode = one alert; re-armed once the balance is above the threshold again. Pure. */
export function lowCreditDecision(input: { enabled: boolean; threshold: number; available: number; active: boolean; alertedAt: Date | null; now: Date }): LowCreditDecision {
  if (!input.enabled) return input.active ? "REARM" : "NONE";
  if (input.available > input.threshold) return input.active ? "REARM" : "NONE";
  if (input.active) return "NONE";
  // Flapping guard: a balance hovering at the threshold alerts at most once per LOW_CREDIT_REALERT_SECONDS.
  if (input.alertedAt && input.now.getTime() - input.alertedAt.getTime() < LOW_CREDIT_REALERT_SECONDS * 1000) return "NONE";
  return "ALERT";
}

export type LowCreditAlertsResult = { examined: number; alerted: number; rearmed: number; failed: number };

export async function processLowCreditAlerts(options: { limit?: number; connect?: () => Promise<PoolClient>; availableCredits?: (client: Queryable, tenantId: string) => Promise<number | null> } = {}): Promise<LowCreditAlertsResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 500) || 500, 1), 2000);
  const available = options.availableCredits ?? (async (client: Queryable, tenantId: string) => {
    const { getAvailableCreditsNow } = await import("@/lib/server/comm-credit-admin");
    return getAvailableCreditsNow(client, tenantId);
  });
  const result: LowCreditAlertsResult = { examined: 0, alerted: 0, rearmed: 0, failed: 0 };
  const client = await (options.connect ?? (() => getPool().connect()))();
  let broken = false;
  try {
    // Only workspaces with a credit account (WP-I) and an active status.
    const tenants = (await client.query<{ tenantId: string }>(
      `select a."tenantId" from public."CommunicationCreditAccount" a join public."Tenant" t on t.id = a."tenantId"
        where t.status = 'ACTIVE' order by a."tenantId" limit $1`, [limit])).rows;
    for (const { tenantId } of tenants) {
      result.examined++;
      try {
        const outcome = await inTenantTransaction(client, tenantId, async () => {
          await client.query(`insert into public."CommunicationNotificationSetting" ("tenantId") values ($1) on conflict ("tenantId") do nothing`, [tenantId]);
          const state = (await client.query<{ lowCreditAlertsEnabled: boolean; lowCreditThreshold: number; lowCreditAlertActive: boolean; lowCreditAlertedAt: Date | null; now: Date }>(
            `select "lowCreditAlertsEnabled", "lowCreditThreshold", "lowCreditAlertActive", "lowCreditAlertedAt", now() as now
               from public."CommunicationNotificationSetting" where "tenantId" = $1 for update`, [tenantId])).rows[0];
          if (!state) return "NONE" as const;
          const credits = await available(client, tenantId);
          if (credits === null) return "NONE" as const;
          const decision = lowCreditDecision({ enabled: state.lowCreditAlertsEnabled, threshold: state.lowCreditThreshold, available: credits, active: state.lowCreditAlertActive, alertedAt: state.lowCreditAlertedAt, now: state.now });
          if (decision === "REARM") {
            await client.query(`update public."CommunicationNotificationSetting" set "lowCreditAlertActive" = false where "tenantId" = $1`, [tenantId]);
          } else if (decision === "ALERT") {
            await client.query(`update public."CommunicationNotificationSetting" set "lowCreditAlertActive" = true, "lowCreditAlertedAt" = now() where "tenantId" = $1`, [tenantId]);
            const admins = (await client.query<{ id: string }>(
              `select u.id from public."User" u join public."Role" r on r.id = u."roleId"
                where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId])).rows;
            for (const admin of admins) {
              await createUserNotification({
                tenantId, userId: admin.id, category: "COMMUNICATIONS",
                title: "Email credits are running low",
                message: credits <= 0
                  ? "This workspace has no email credits left, so new emails can't be sent. Contact Unnatify to add credits."
                  : `This workspace has ${credits} email credit${credits === 1 ? "" : "s"} left (your alert level is ${state.lowCreditThreshold}). Contact Unnatify to add credits.`,
                data: { type: "COMMUNICATION_LOW_CREDITS", rule: "LOW_CREDITS", available: credits, threshold: state.lowCreditThreshold },
              }, client);
            }
          }
          return decision;
        });
        if (outcome === "ALERT") result.alerted++;
        if (outcome === "REARM") result.rearmed++;
      } catch (error) {
        result.failed++;
        logEvent("warn", "comm_low_credit_alert_failed", { tenantId, code: (error as { code?: string })?.code ?? "LOW_CREDIT_ERROR" });
      }
    }
    return result;
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    client.release(broken || undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Job: history retention (input I7: 2 years). The outbox cascade removes history with its message;
// this is the backstop for history rows older than the window.
// ---------------------------------------------------------------------------------------------
export async function processMessageHistoryRetention(options: { batchSize?: number; maxBatches?: number; retentionDays?: number; connect?: () => Promise<PoolClient> } = {}) {
  const batchSize = Math.min(5000, Math.max(1, Math.floor(options.batchSize ?? 1000)));
  const maxBatches = Math.min(100, Math.max(1, Math.floor(options.maxBatches ?? 10)));
  const days = Math.max(1, Math.floor(options.retentionDays ?? MESSAGE_HISTORY_RETENTION_DAYS));
  const client = await (options.connect ?? (() => getPool().connect()))();
  let deleted = 0;
  try {
    for (let batch = 0; batch < maxBatches; batch++) {
      // Cross-tenant maintenance on the owner pool (a deliberate system path, like the snapshot retention job).
      const removed = await client.query(
        `delete from public."CommunicationMessageEvent" where id in (
           select id from public."CommunicationMessageEvent" where "recordedAt" < now() - make_interval(days => $1::int) order by "recordedAt" limit $2)`,
        [days, batchSize]);
      deleted += removed.rowCount ?? 0;
      if ((removed.rowCount ?? 0) < batchSize) break;
    }
    return { deleted };
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------------
// Reads for the feed and the modal (the caller has already checked the record).
// ---------------------------------------------------------------------------------------------
type EventRow = { id: string; outboxId: string; source: TimelineEventSource; eventType: TimelineEventType; bounceType: string | null; detailCode: string | null; occurredAt: Date | string; isSimulator: boolean; automated?: boolean | null };

export function toTimelineEvent(row: EventRow): TimelineEvent {
  return {
    id: row.id,
    source: row.source,
    type: row.eventType,
    // 22 Dec 2026: an open/click that looks automatic (scanner, prefetch, seconds after sending) is shown as such.
    label: row.automated && row.eventType === "OPEN" ? "Opened automatically (not counted)"
      : row.automated && row.eventType === "CLICK" ? "Link opened automatically (not counted)"
      : timelineEventLabel(row.eventType, row.bounceType),
    at: new Date(row.occurredAt).toISOString(),
    reason: timelineReason(row.detailCode),
    simulator: row.isSimulator,
  };
}

/** Nested history of several messages in one query, oldest first, at most 50 per message. */
export async function listMessageEvents(run: (sql: string, values: unknown[]) => Promise<EventRow[]>, tenantId: string, outboxIds: string[]): Promise<Map<string, TimelineEvent[]>> {
  const byMessage = new Map<string, TimelineEvent[]>();
  const rows = await run(
    `select e.id, e."outboxId", e.source, e."eventType", e."bounceType", e."detailCode", e."occurredAt", e."isSimulator", t."suspectedAutomated" as automated
       from "CommunicationMessageEvent" e
       left join "CommunicationTrackingEvent" t on t."tenantId" = e."tenantId" and t.id = e."inboxId" and e."eventType" in ('OPEN', 'CLICK')
      where e."tenantId" = $1 and e."outboxId" = any($2::text[]) order by e."occurredAt" asc, e.id asc`,
    [tenantId, outboxIds]);
  for (const row of rows) {
    const list = byMessage.get(row.outboxId) ?? [];
    if (list.length < MAX_EVENTS_PER_MESSAGE) list.push(toTimelineEvent(row));
    byMessage.set(row.outboxId, list);
  }
  return byMessage;
}

export { isSortEligible };
