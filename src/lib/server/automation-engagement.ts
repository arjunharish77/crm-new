import { randomBytes, randomUUID } from "crypto";
import { execute, executeAsSystem, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { redactForLog } from "@/lib/log-redaction";
import { messageRecordOf, usesCurrentValues, withCurrentValues } from "@/lib/server/automation-current-values";
import { PhoneValidationError } from "@/lib/phone";
import {
  ENGAGEMENT_TRIGGER_TYPES,
  OPEN_ESTIMATE_CAVEAT,
  WAIT_FOR_ENGAGEMENT_NODE,
  acceptanceUncertain,
  engagementMatchesWait,
  fallbackDecisionForEvent,
  fallbackIdempotencyKey,
  nextCursor,
  routedDeliveryDeferral,
  triggerAcceptsEngagement,
  triggerTypeForMessageEvent,
  waitStepConfig,
  type EngagementTriggerType,
  type Cursor,
  type FallbackEvidence,
  type RoutedDeferral,
  type StepDeliveryControls,
} from "@/lib/automation-engagement";
import {
  buildSendStepMessage,
  enqueueAutomationEventOnClient,
  findTriggeredAutomations,
  processAutomationEventBacklog,
} from "@/lib/repositories/automations-postgres";

// Communications P3 WP-3N: durable engagement triggers, "wait for engagement" steps and the delayed fallback
// for automation / journey emails sent through the Communications (SES) path.
//
// Source of truth: P2 WP-L "CommunicationMessageEvent" (PROVIDER DELIVERY/BOUNCE/COMPLAINT/REJECT/
// RENDERING_FAILURE rows from the projection; PROVIDER OPEN/CLICK rows from P3 WP-3L's tracking endpoints, each
// keyed by its tracking event; LIFECYCLE FAILED/EXPIRED rows from the timeline sync) and, for unsubscribes, the
// append-only "LeadContactFlagChange" rows with source UNSUBSCRIBE (the one-click / preference page set Do not
// Email on every lead with the address).
//
// Durable cursor: one per workspace and source ("AutomationEngagementCursor"), keyset (time, id), advanced in
// the same transaction as the work it covers, and only up to now() - settle (rows whose transaction is still
// open can't be skipped: every writer of these rows commits within a short transaction, far below the settle
// time). Exactly once: "AutomationEngagementDelivery" (unique per source event and target) is written in the
// same transaction as the backlog row (automation trigger) or the queue update (waiting step), so a re-read,
// a replay or two workers never start or wake anything twice. The backlog then runs each QUEUED run once.
//
// Replaces nothing on the legacy path: dispatchDeliveryEventEffects keeps firing COMMUNICATION_* best-effort
// for legacy (B10) messages, which never have "CommunicationMessageEvent" rows, so no event fires twice.
//
// Logs carry codes and ids only (no address, no content, no URL).

export type EngagementOptions = {
  /** Only rows older than this are read (seconds). */
  settleSeconds?: number;
  /** Rows per workspace per source per run. */
  batchSize?: number;
  /** Workspaces per run. */
  maxTenants?: number;
  /** A new cursor starts this far back (seconds); automations only see events after they were published. */
  initialLookbackSeconds?: number;
  timeBudgetMs?: number;
  /** Run the queued trigger runs straight away (processAutomationEventBacklog for the workspace). */
  drainBacklog?: boolean;
};

export type EngagementResult = {
  tenants: number;
  events: number;
  triggered: number;
  woken: number;
  fallbacksDue: number;
  fallbacksSkipped: number;
  failed: number;
};

const SYSTEM_USER = (tenantId: string) => ({ id: "system", tenantId, name: "System", email: "system@local" });
const WORKER = (tenantId: string) => ({ id: "automation-worker", tenantId, roleId: null });

function logEvent(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

// ---------------------------------------------------------------------------------------------
// Throttle / quiet hours on the routed path (called by communications.ts queueRoutedEmail)
// ---------------------------------------------------------------------------------------------
/**
 * The step's deferral on the routed path, or null: quiet hours first (no read), then the throttle (this step's
 * routed sends in the last minute, from "AutomationMessageLink"). Same rule as the legacy B10 claim.
 */
export async function routedStepDeferral(reader: Queryable, input: {
  tenantId: string;
  controls: StepDeliveryControls | null;
  now: Date;
  timeZone: string;
  quietExit: (now: Date, quietHours: Record<string, unknown>, timeZone: string) => Date | null;
}): Promise<RoutedDeferral | null> {
  const base = { controls: input.controls, now: input.now, timeZone: input.timeZone, quietExit: input.quietExit };
  const quiet = routedDeliveryDeferral({ ...base, sentInLastMinute: 0 });
  if (quiet || !input.controls?.throttleKey) return quiet;
  const row = (await reader.query<{ n: number }>(
    `select count(*)::int as n from "AutomationMessageLink" where "tenantId" = $1 and "throttleKey" = $2 and "createdAt" >= $3`,
    [input.tenantId, input.controls.throttleKey, new Date(input.now.getTime() - 60_000).toISOString()])).rows[0];
  return routedDeliveryDeferral({ ...base, sentInLastMinute: Number(row?.n ?? 0) });
}

// ---------------------------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------------------------
type Relevance = { triggerTypes: Set<EngagementTriggerType>; hasWaits: boolean; pendingFallbacks: boolean; hasCursor: boolean };

async function discoverTenants(maxTenants: number): Promise<Map<string, Relevance>> {
  const map = new Map<string, Relevance>();
  const get = (tenantId: string) => {
    let entry = map.get(tenantId);
    if (!entry) map.set(tenantId, (entry = { triggerTypes: new Set(), hasWaits: false, pendingFallbacks: false, hasCursor: false }));
    return entry;
  };
  const triggers = await queryAsSystem<{ tenantId: string; type: string }>(
    `select distinct a."tenantId", a.trigger->>'type' as type
       from "AutomationV2" a join "Tenant" t on t.id = a."tenantId" and t.status = 'ACTIVE'
      where a."isActive" = true and a."deletedAt" is null and a."publishedVersion" > 0 and a.trigger->>'type' = any($1::text[])`,
    [[...ENGAGEMENT_TRIGGER_TYPES]],
  );
  for (const row of triggers) get(row.tenantId).triggerTypes.add(row.type as EngagementTriggerType);
  const waits = await queryAsSystem<{ tenantId: string }>(
    `select distinct q."tenantId" from "AutomationQueue" q join "Tenant" t on t.id = q."tenantId" and t.status = 'ACTIVE'
      where q.status = 'PENDING' and q."waitingNodeId" is not null and (q.record->'__engagementWaits') ? q."waitingNodeId"`,
  );
  for (const row of waits) get(row.tenantId).hasWaits = true;
  const fallbacks = await queryAsSystem<{ tenantId: string }>(
    `select distinct l."tenantId" from "AutomationMessageLink" l join "Tenant" t on t.id = l."tenantId" and t.status = 'ACTIVE' where l."fallbackState" = 'PENDING'`,
  );
  for (const row of fallbacks) get(row.tenantId).pendingFallbacks = true;
  const cursors = await queryAsSystem<{ tenantId: string }>(
    `select distinct c."tenantId" from "AutomationEngagementCursor" c join "Tenant" t on t.id = c."tenantId" and t.status = 'ACTIVE'`,
  );
  for (const row of cursors) get(row.tenantId).hasCursor = true;
  return new Map([...map.entries()].slice(0, maxTenants));
}

// ---------------------------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------------------------

async function lockCursor(client: Queryable, tenantId: string, source: "MESSAGE_EVENT" | "UNSUBSCRIBE", initialAt: Date): Promise<Cursor> {
  await execute(
    `insert into "AutomationEngagementCursor" ("tenantId", source, "cursorAt", "cursorId") values ($1, $2, $3, '') on conflict ("tenantId", source) do nothing`,
    [tenantId, source, initialAt.toISOString()], client,
  );
  // Serializes two workers on the same workspace and source; the ledger makes any overlap harmless anyway.
  const row = await queryOne<{ cursorAt: Date; exactAt: string; cursorId: string }>(
    `select "cursorAt", "cursorAt"::text as "exactAt", "cursorId" from "AutomationEngagementCursor" where "tenantId" = $1 and source = $2 for update`, [tenantId, source], client);
  return { cursorAt: new Date(row!.cursorAt), exactAt: row!.exactAt, cursorId: row!.cursorId ?? "" };
}

async function saveCursor(client: Queryable, tenantId: string, source: "MESSAGE_EVENT" | "UNSUBSCRIBE", cursor: Cursor) {
  await execute(
    `update "AutomationEngagementCursor" set "cursorAt" = $3, "cursorId" = $4, "updatedAt" = clock_timestamp() where "tenantId" = $1 and source = $2`,
    [tenantId, source, cursor.exactAt ?? cursor.cursorAt.toISOString(), cursor.cursorId], client);
}

// ---------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------
async function loadRecord(client: Queryable, tenantId: string, entityType: string, entityId: string): Promise<Record<string, unknown> | null> {
  if (entityType === "LEAD") return queryOne<Record<string, unknown>>(`select * from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, entityId], client);
  if (entityType === "OPPORTUNITY") {
    const opportunity = await queryOne<Record<string, unknown>>(`select * from "Opportunity" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, entityId], client);
    if (!opportunity) return null;
    const lead = opportunity.leadId ? await queryOne<Record<string, unknown>>(`select * from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, opportunity.leadId], client) : null;
    return { ...opportunity, lead };
  }
  if (entityType === "APPLICATION") return (await import("@/lib/repositories/applications-postgres")).applicationForAutomation(tenantId, entityId, client);
  return null;
}

type MessageEventRow = {
  id: string; outboxId: string; source: "LIFECYCLE" | "PROVIDER"; eventType: string; bounceType: string | null; detailCode: string | null;
  occurredAt: Date; recordedAt: Date; exactAt: string; entityType: string | null; entityId: string | null; category: string | null; templateId: string | null;
  campaignRunId: string | null; campaignVariantKey: string | null; campaignId: string | null; campaignVersionId: string | null;
  linkKey: string | null; linkLabel: string | null; suspectedAutomated: boolean | null; clientClass: string | null;
  linkAutomationId: string | null; linkNodeId: string | null; linkEntityType: string | null; linkEntityId: string | null; linkFallbackState: string | null;
};

/** The engagement facts a trigger, a condition or a waiting step can use (no address, no content, no URL). */
export function engagementContext(row: MessageEventRow, triggerType: EngagementTriggerType | null) {
  return {
    source: "COMMUNICATIONS",
    channel: "EMAIL",
    messageId: row.outboxId,
    eventId: row.id,
    eventType: triggerType ? triggerType.replace("COMMUNICATION_", "") : row.eventType,
    providerEventType: row.eventType,
    occurredAt: new Date(row.occurredAt).toISOString(),
    category: row.category,
    templateId: row.templateId,
    campaignId: row.campaignId,
    campaignVersionId: row.campaignVersionId,
    campaignRunId: row.campaignRunId,
    variantKey: row.campaignVariantKey,
    linkKey: row.linkKey,
    linkLabel: row.linkLabel,
    suspectedAutomated: row.suspectedAutomated === true,
    clientClass: row.clientClass,
    bounceType: row.bounceType,
    estimate: row.eventType === "OPEN",
    ...(row.eventType === "OPEN" ? { caveat: OPEN_ESTIMATE_CAVEAT } : {}),
    automationId: row.linkAutomationId,
    automationStepId: row.linkNodeId,
  };
}

const MESSAGE_EVENT_SQL = `
  select e.id, e."outboxId", e.source, e."eventType", e."bounceType", e."detailCode", e."occurredAt", e."recordedAt", e."recordedAt"::text as "exactAt",
         o."entityType", o."entityId", o.category, o."templateId", o."campaignRunId", o."campaignVariantKey",
         d."campaignId", d."campaignVersionId",
         t."linkKey", t."suspectedAutomated", t."clientClass",
         (select c.label from "CommunicationLinkCatalogue" c
           where c."tenantId" = e."tenantId" and c."linkKey" = t."linkKey"
             and ((d."campaignVersionId" is not null and c."scopeKind" = 'CAMPAIGN_VARIANT' and c."scopeId" = d."campaignVersionId" and c."variantKey" = coalesce(d."variantKey", o."campaignVariantKey"))
               or (d."campaignVersionId" is null and c."scopeKind" = 'TEMPLATE' and c."scopeId" = o."templateId")
               -- 0208 (22 Dec 2026): a non-campaign email's links are catalogued per email.
               or (c."scopeKind" = 'MESSAGE' and c."scopeId" = o.id))
           limit 1) as "linkLabel",
         l."automationId" as "linkAutomationId", l."nodeId" as "linkNodeId", l."entityType" as "linkEntityType", l."entityId" as "linkEntityId",
         l."fallbackState" as "linkFallbackState"
    from "CommunicationMessageEvent" e
    join "CommunicationOutbox" o on o."tenantId" = e."tenantId" and o.id = e."outboxId" and o.dispatcher = 'COMM_SERVICE'
    left join "CommunicationMessageDimension" d on d."tenantId" = e."tenantId" and d."messageId" = e."outboxId"
    left join "CommunicationTrackingEvent" t on t."tenantId" = e."tenantId" and t.id = e."inboxId" and e."eventType" in ('OPEN', 'CLICK')
    left join "AutomationMessageLink" l on l."tenantId" = e."tenantId" and l."outboxId" = e."outboxId"
   where e."tenantId" = $1
     and (e."recordedAt", e.id) > ($2::timestamptz, $3::text)
     and e."recordedAt" <= $4::timestamptz
     and ((e.source = 'PROVIDER' and e."eventType" = any($5::text[]))
       or (l."fallbackState" = 'PENDING' and ((e.source = 'PROVIDER' and e."eventType" in ('BOUNCE', 'REJECT', 'RENDERING_FAILURE'))
                                          or (e.source = 'LIFECYCLE' and e."eventType" in ('FAILED', 'EXPIRED')))))
   order by e."recordedAt", e.id
   limit $6`;

const TRIGGER_PROVIDER_EVENT: Record<EngagementTriggerType, string | null> = {
  COMMUNICATION_DELIVERED: "DELIVERY", COMMUNICATION_OPENED: "OPEN", COMMUNICATION_CLICKED: "CLICK",
  COMMUNICATION_BOUNCED: "BOUNCE", COMMUNICATION_COMPLAINED: "COMPLAINT", COMMUNICATION_UNSUBSCRIBED: null,
};

type TenantWork = { events: number; triggered: number; woken: number; fallbacksDue: number; fallbacksSkipped: number; enqueued: boolean };

// ---------------------------------------------------------------------------------------------
// One workspace, one source: read after the cursor, deliver, advance (one transaction)
// ---------------------------------------------------------------------------------------------
async function processMessageEvents(tenantId: string, relevance: Relevance, options: Required<Pick<EngagementOptions, "settleSeconds" | "batchSize" | "initialLookbackSeconds">>): Promise<TenantWork> {
  const work: TenantWork = { events: 0, triggered: 0, woken: 0, fallbacksDue: 0, fallbacksSkipped: 0, enqueued: false };
  await withTransaction(WORKER(tenantId), async (client) => {
    const upper = new Date((await queryOne<{ upper: Date }>(`select now() - make_interval(secs => $1::int) as upper`, [options.settleSeconds], client))!.upper);
    const cursor = await lockCursor(client, tenantId, "MESSAGE_EVENT", new Date(upper.getTime() - options.initialLookbackSeconds * 1000));
    const providerTypes = new Set<string>();
    for (const type of relevance.triggerTypes) {
      const provider = TRIGGER_PROVIDER_EVENT[type];
      if (provider) providerTypes.add(provider);
    }
    if (relevance.hasWaits) { providerTypes.add("OPEN"); providerTypes.add("CLICK"); }
    if (!providerTypes.size && !relevance.pendingFallbacks) {
      await saveCursor(client, tenantId, "MESSAGE_EVENT", nextCursor([], options.batchSize, upper, cursor));
      return;
    }
    const rows = await query<MessageEventRow>(MESSAGE_EVENT_SQL, [tenantId, cursor.exactAt ?? cursor.cursorAt.toISOString(), cursor.cursorId, upper.toISOString(), [...providerTypes], options.batchSize], client);
    const records = new Map<string, Record<string, unknown> | null>();
    const recordFor = async (entityType: string, entityId: string) => {
      const key = `${entityType}:${entityId}`;
      if (!records.has(key)) records.set(key, await loadRecord(client, tenantId, entityType, entityId));
      return records.get(key) ?? null;
    };
    for (const row of rows) {
      work.events += 1;
      const triggerType = triggerTypeForMessageEvent(row);
      const engagement = engagementContext(row, triggerType);
      const entityType = String(row.entityType ?? "").toUpperCase();
      // 1. Automations started by an engagement trigger (the message's lead or opportunity).
      if (triggerType && relevance.triggerTypes.has(triggerType) && (entityType === "LEAD" || entityType === "OPPORTUNITY") && row.entityId) {
        const base = await recordFor(entityType, row.entityId);
        if (base) {
          const record = { ...base, communication: engagement, channel: "EMAIL", eventType: engagement.eventType, entityType, entityId: row.entityId };
          const started = await deliverTrigger(client, tenantId, "MESSAGE_EVENT", row.id, new Date(row.recordedAt), triggerType, entityType, row.entityId, record, engagement.suspectedAutomated);
          work.triggered += started;
          if (started) work.enqueued = true;
        }
      }
      // 2. Waiting "wait for engagement" steps of the automation that sent the message.
      if ((triggerType === "COMMUNICATION_OPENED" || triggerType === "COMMUNICATION_CLICKED") && relevance.hasWaits && row.linkAutomationId && row.linkNodeId && row.linkEntityType && row.linkEntityId) {
        work.woken += await wakeWaitingSteps(client, tenantId, row, triggerType, engagement);
      }
      // 3. The delayed fallback, after a confirmed failure only.
      if (row.linkFallbackState === "PENDING") {
        const outcome = await markFallback(client, tenantId, row);
        if (outcome === "DUE") work.fallbacksDue += 1;
        if (outcome === "SKIPPED") work.fallbacksSkipped += 1;
      }
    }
    await saveCursor(client, tenantId, "MESSAGE_EVENT", nextCursor(rows.map((row) => ({ at: new Date(row.recordedAt), exactAt: row.exactAt, id: row.id })), options.batchSize, upper, cursor));
  });
  return work;
}

async function processUnsubscribes(tenantId: string, options: Required<Pick<EngagementOptions, "settleSeconds" | "batchSize" | "initialLookbackSeconds">>, relevant: boolean): Promise<TenantWork> {
  const work: TenantWork = { events: 0, triggered: 0, woken: 0, fallbacksDue: 0, fallbacksSkipped: 0, enqueued: false };
  await withTransaction(WORKER(tenantId), async (client) => {
    const upper = new Date((await queryOne<{ upper: Date }>(`select now() - make_interval(secs => $1::int) as upper`, [options.settleSeconds], client))!.upper);
    const cursor = await lockCursor(client, tenantId, "UNSUBSCRIBE", new Date(upper.getTime() - options.initialLookbackSeconds * 1000));
    if (!relevant) {
      await saveCursor(client, tenantId, "UNSUBSCRIBE", nextCursor([], options.batchSize, upper, cursor));
      return;
    }
    const rows = await query<{ id: string; leadId: string; createdAt: Date; exactAt: string; actorKind: string; sourceRef: string | null }>(
      `select id, "leadId", "createdAt", "createdAt"::text as "exactAt", "actorKind", "sourceRef" from "LeadContactFlagChange"
        where "tenantId" = $1 and source = 'UNSUBSCRIBE' and flag = 'doNotEmail' and "newValue" = true
          and ("createdAt", id) > ($2::timestamptz, $3::text) and "createdAt" <= $4::timestamptz
        order by "createdAt", id limit $5`,
      [tenantId, cursor.exactAt ?? cursor.cursorAt.toISOString(), cursor.cursorId, upper.toISOString(), options.batchSize], client);
    for (const row of rows) {
      work.events += 1;
      const base = await loadRecord(client, tenantId, "LEAD", row.leadId);
      if (!base) continue;
      // The unsubscribe link names the recipient, not the message: no campaign or link context exists for it.
      const communication = { source: "COMMUNICATIONS", channel: "EMAIL", eventId: row.id, eventType: "UNSUBSCRIBED", occurredAt: new Date(row.createdAt).toISOString(), messageId: null, campaignId: null, linkKey: null, linkLabel: null, suspectedAutomated: false };
      const record = { ...base, communication, channel: "EMAIL", eventType: "UNSUBSCRIBED", entityType: "LEAD", entityId: row.leadId };
      const started = await deliverTrigger(client, tenantId, "UNSUBSCRIBE", row.id, new Date(row.createdAt), "COMMUNICATION_UNSUBSCRIBED", "LEAD", row.leadId, record, false);
      work.triggered += started;
      if (started) work.enqueued = true;
    }
    await saveCursor(client, tenantId, "UNSUBSCRIBE", nextCursor(rows.map((row) => ({ at: new Date(row.createdAt), exactAt: row.exactAt, id: row.id })), options.batchSize, upper, cursor));
  });
  return work;
}

/** Starts each matching automation once for this event: ledger row + backlog row in the caller's transaction. */
async function deliverTrigger(
  client: Queryable, tenantId: string, source: "MESSAGE_EVENT" | "UNSUBSCRIBE", eventId: string, eventAt: Date, triggerType: EngagementTriggerType,
  entityType: string, entityId: string, record: Record<string, unknown>, suspectedAutomated: boolean,
): Promise<number> {
  const automations = (await findTriggeredAutomations(client, tenantId, triggerType, record))
    .filter((automation) => triggerAcceptsEngagement((automation.trigger ?? {}) as Record<string, unknown>, { triggerType, suspectedAutomated }))
    // Only events recorded after the automation (version) went live.
    .filter((automation) => !automation.publishedAt || new Date(automation.publishedAt).getTime() <= eventAt.getTime());
  const executions: Array<{ automationId: string; executionId: string }> = [];
  for (const automation of automations) {
    const executionId = randomUUID();
    const inserted = await queryOne<{ id: string }>(
      `insert into "AutomationEngagementDelivery" (id, "tenantId", source, "sourceEventId", target, "targetKey", "automationId", "eventType", "entityType", "entityId", "executionId")
       values ($1, $2, $3, $4, 'TRIGGER', $5, $5, $6, $7, $8, $9)
       on conflict ("tenantId", source, "sourceEventId", target, "targetKey") do nothing returning id`,
      [`aed_${randomBytes(12).toString("hex")}`, tenantId, source, eventId, String(automation.id), triggerType, entityType, entityId, executionId], client);
    if (inserted) executions.push({ automationId: String(automation.id), executionId });
  }
  if (!executions.length) return 0;
  const queued = await enqueueAutomationEventOnClient(client, SYSTEM_USER(tenantId), triggerType, entityType, entityId, record, executions, { queuedBy: "ENGAGEMENT_TRIGGER", engagementEventId: eventId });
  // A full backlog: roll the whole batch back, so the cursor stays and the events are retried later.
  if (!queued) throw new Error("AUTOMATION_BACKLOG_FULL");
  return executions.length;
}

/** Wakes the waiting steps (of the automation and record that sent the message) that this engagement satisfies. */
async function wakeWaitingSteps(client: Queryable, tenantId: string, row: MessageEventRow, triggerType: EngagementTriggerType, engagement: ReturnType<typeof engagementContext>): Promise<number> {
  const waiting = await query<{ id: string; waitingNodeId: string; since: string | null }>(
    `select q.id, q."waitingNodeId", q.record->'__engagementWaits'->q."waitingNodeId"->>'since' as since
       from "AutomationQueue" q
      where q."tenantId" = $1 and q."automationId" = $2 and q."entityType" = $3 and q."entityId" = $4
        and q.status = 'PENDING' and q."waitingNodeId" is not null
        and (q.record->'__engagementWaits') ? q."waitingNodeId"
        and not coalesce((q.record->'__engagement') ? q."waitingNodeId", false)
      for update`,
    [tenantId, row.linkAutomationId, row.linkEntityType, row.linkEntityId], client);
  if (!waiting.length) return 0;
  const automation = await queryOne<{ workflow: { nodes?: Array<{ id?: string; data?: Record<string, unknown> }> } | null }>(
    `select workflow from "AutomationV2" where "tenantId" = $1 and id = $2`, [tenantId, row.linkAutomationId], client);
  const nodes = Array.isArray(automation?.workflow?.nodes) ? automation!.workflow!.nodes! : [];
  let woken = 0;
  for (const item of waiting) {
    const node = nodes.find((candidate) => candidate?.id === item.waitingNodeId && candidate?.data?.type === WAIT_FOR_ENGAGEMENT_NODE);
    if (!node) continue;
    const config = waitStepConfig(node.data ?? {});
    const since = item.since ? new Date(item.since) : new Date(0);
    const matches = engagementMatchesWait(config, {
      triggerType, sendNodeId: String(row.linkNodeId), linkLabel: row.linkLabel, suspectedAutomated: row.suspectedAutomated === true, occurredAt: new Date(row.occurredAt),
    }, since);
    if (!matches) continue;
    const inserted = await queryOne<{ id: string }>(
      `insert into "AutomationEngagementDelivery" (id, "tenantId", source, "sourceEventId", target, "targetKey", "automationId", "eventType", "entityType", "entityId")
       values ($1, $2, 'MESSAGE_EVENT', $3, 'WAIT', $4, $5, $6, $7, $8)
       on conflict ("tenantId", source, "sourceEventId", target, "targetKey") do nothing returning id`,
      [`aed_${randomBytes(12).toString("hex")}`, tenantId, row.id, item.id, row.linkAutomationId, triggerType, row.linkEntityType, row.linkEntityId], client);
    if (!inserted) continue;
    const updated = await execute(
      `update "AutomationQueue"
          set record = jsonb_set(coalesce(record, '{}'::jsonb), '{__engagement}', coalesce(record->'__engagement', '{}'::jsonb) || jsonb_build_object("waitingNodeId", $2::jsonb), true),
              "runAt" = now(), "updatedAt" = now()
        where id = $1 and status = 'PENDING' and not coalesce((record->'__engagement') ? "waitingNodeId", false)`,
      [item.id, JSON.stringify(engagement)], client);
    woken += updated;
  }
  return woken;
}

async function fallbackEvidence(client: Queryable, tenantId: string, outboxId: string): Promise<FallbackEvidence | null> {
  const row = await queryOne<{ status: string; needsManualDecision: boolean | null; error: string | null; unknownSeen: boolean; creditHeld: boolean }>(
    `select o.status, o."needsManualDecision", o.error,
            exists (select 1 from "CommunicationMessageEvent" e where e."tenantId" = o."tenantId" and e."outboxId" = o.id and e.source = 'LIFECYCLE' and e."eventType" = 'UNKNOWN_ACCEPTANCE') as "unknownSeen",
            exists (select 1 from "CommunicationCreditEntry" c where c."tenantId" = o."tenantId" and c."intentRef" = o.id and c."entryType" = 'HOLD') as "creditHeld"
       from "CommunicationOutbox" o where o."tenantId" = $1 and o.id = $2`,
    [tenantId, outboxId], client);
  if (!row) return null;
  const code = typeof row.error === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(row.error.trim()) ? row.error.trim() : null;
  return { status: row.status, needsManualDecision: row.needsManualDecision === true, errorCode: code, unknownAcceptanceSeen: row.unknownSeen, creditHeld: row.creditHeld };
}

async function markFallback(client: Queryable, tenantId: string, row: MessageEventRow): Promise<"DUE" | "SKIPPED" | null> {
  const evidence = await fallbackEvidence(client, tenantId, row.outboxId);
  if (!evidence) return null;
  const decision = fallbackDecisionForEvent(row, evidence);
  if (decision.kind === "NOT_A_FAILURE") return null;
  if (decision.kind === "UNCERTAIN") {
    await execute(
      `update "AutomationMessageLink" set "fallbackState" = 'SKIPPED_UNCERTAIN', "fallbackReason" = $3, "updatedAt" = clock_timestamp()
        where "tenantId" = $1 and "outboxId" = $2 and "fallbackState" = 'PENDING'`, [tenantId, row.outboxId, decision.reason], client);
    logEvent("info", "automation_fallback_skipped_uncertain", { tenantId, messageRef: row.outboxId });
    return "SKIPPED";
  }
  const updated = await execute(
    `update "AutomationMessageLink"
        set "fallbackState" = 'DUE', "fallbackReason" = $3, "fallbackDueAt" = $4::timestamptz + make_interval(mins => "fallbackDelayMinutes"), "updatedAt" = clock_timestamp()
      where "tenantId" = $1 and "outboxId" = $2 and "fallbackState" = 'PENDING'`,
    [tenantId, row.outboxId, decision.reason, new Date(row.occurredAt).toISOString()], client);
  return updated ? "DUE" : null;
}

// ---------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------
/**
 * Worker job (proposed: automation.processEngagement, every 15 s): for each workspace with engagement
 * triggers, waiting steps, pending fallbacks or a cursor, reads its new message history and unsubscribes after
 * the durable cursors and delivers each event exactly once. Queued trigger runs are run straight away for the
 * workspace (processAutomationEventBacklog) unless `drainBacklog` is false; woken steps run with the
 * automation queue job (automation.processDue).
 */
/**
 * Review P2-P3 M-10: how long after an event is recorded before the engagement cursor reads it. It must
 * stay above WP-3L's LINK_BURST_SECONDS (5 s): a later click of the same message inside that window flags
 * the earlier clicks as automated (comm-tracking.ts) when it is recorded, i.e. at most LINK_BURST_SECONDS
 * after the first one, so with this settle time a click trigger always sees the burst flag before it
 * fires. (Opens and clicks are estimates in any case; a burst seen later than this window, or a run
 * started before an operator lowers settleSeconds, is not undone.)
 */
export const ENGAGEMENT_SETTLE_SECONDS_DEFAULT = 30;

export async function processAutomationEngagement(options: EngagementOptions = {}): Promise<EngagementResult> {
  const settings = {
    settleSeconds: Math.max(0, Math.min(600, options.settleSeconds ?? ENGAGEMENT_SETTLE_SECONDS_DEFAULT)),
    batchSize: Math.max(1, Math.min(2000, options.batchSize ?? 500)),
    initialLookbackSeconds: Math.max(0, Math.min(86_400, options.initialLookbackSeconds ?? 300)),
  };
  const started = Date.now();
  const budget = options.timeBudgetMs ?? 20_000;
  const result: EngagementResult = { tenants: 0, events: 0, triggered: 0, woken: 0, fallbacksDue: 0, fallbacksSkipped: 0, failed: 0 };
  const tenants = await discoverTenants(Math.max(1, Math.min(1000, options.maxTenants ?? 200)));
  for (const [tenantId, relevance] of tenants) {
    if (Date.now() - started > budget) break;
    result.tenants += 1;
    let enqueued = false;
    for (const run of [
      () => processMessageEvents(tenantId, relevance, settings),
      () => processUnsubscribes(tenantId, settings, relevance.triggerTypes.has("COMMUNICATION_UNSUBSCRIBED")),
    ]) {
      try {
        const work = await run();
        result.events += work.events;
        result.triggered += work.triggered;
        result.woken += work.woken;
        result.fallbacksDue += work.fallbacksDue;
        result.fallbacksSkipped += work.fallbacksSkipped;
        enqueued ||= work.enqueued;
      } catch (error) {
        result.failed += 1;
        logEvent("error", "automation_engagement_failed", { tenantId, error: redactForLog(error instanceof Error ? error.message : String(error)).slice(0, 200) });
      }
    }
    if (enqueued && options.drainBacklog !== false) {
      await processAutomationEventBacklog({ tenantId, maxEvents: 200 }).catch((error) =>
        logEvent("error", "automation_engagement_backlog_failed", { tenantId, error: redactForLog(error instanceof Error ? error.message : String(error)).slice(0, 200) }));
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Delayed fallback
// ---------------------------------------------------------------------------------------------
export type FallbackRunResult = { examined: number; fired: number; skipped: number; failed: number };

/**
 * Worker job (proposed: automation.processEngagementFallbacks, every 60 s): sends each DUE fallback once, when
 * its delay has passed. The fallback's text is rebuilt from the automation version that sent the original
 * (the step's fallback settings and the record's current values); uncertainty is checked again first.
 * Legacy channels (SMS / WhatsApp, or email on a legacy route) are queued in this transaction; a routed
 * email fallback goes through the intent with a fixed idempotency key, so a retry never sends twice.
 */
export async function processDueAutomationFallbacks(options: { limit?: number } = {}): Promise<FallbackRunResult> {
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const result: FallbackRunResult = { examined: 0, fired: 0, skipped: 0, failed: 0 };
  const due = await queryAsSystem<{ tenantId: string; outboxId: string }>(
    `select l."tenantId", l."outboxId" from "AutomationMessageLink" l join "Tenant" t on t.id = l."tenantId" and t.status = 'ACTIVE'
      where l."fallbackState" = 'DUE' and l."fallbackDueAt" <= now() order by l."fallbackDueAt" limit $1`, [limit]);
  for (const item of due) {
    result.examined += 1;
    try {
      const outcome = await withTransaction(WORKER(item.tenantId), (client) => fireFallback(client, item.tenantId, item.outboxId));
      if (outcome === "FIRED") result.fired += 1;
      else if (outcome === "SKIPPED") result.skipped += 1;
    } catch (error) {
      result.failed += 1;
      await putOffFallback(item.tenantId, item.outboxId, error).catch(() => undefined);
      logEvent("error", "automation_fallback_failed", { tenantId: item.tenantId, messageRef: item.outboxId, error: redactForLog(error instanceof Error ? error.message : String(error)).slice(0, 200) });
    }
  }
  return result;
}

// A fallback that couldn't be sent goes to the back of the line, and is given up when trying again can't help
// (no usable number, a template that is no longer valid) or after a week. It used to stay first in line and be
// tried every minute for ever: 100 of them stopped every other fallback (BE-16).
async function putOffFallback(tenantId: string, outboxId: string, error: unknown) {
  const name = error instanceof Error ? error.name : "";
  const final = error instanceof PhoneValidationError ? "INVALID_RECIPIENT" : name === "AutomationTemplateStepInvalidError" ? "TEMPLATE_NOT_VALID" : null;
  await withTransaction(WORKER(tenantId), (client) => execute(
    `update "AutomationMessageLink"
     set "fallbackState" = case when $3::text is not null or "createdAt" < now() - interval '7 days' then 'SKIPPED' else "fallbackState" end,
         "fallbackReason" = case when $3::text is not null then $3 when "createdAt" < now() - interval '7 days' then 'NOT_SENT_IN_TIME' else "fallbackReason" end,
         "fallbackDueAt" = now() + interval '10 minutes', "updatedAt" = clock_timestamp()
     where "tenantId" = $1 and "outboxId" = $2 and "fallbackState" = 'DUE'`,
    [tenantId, outboxId, final], client));
}

async function skipFallback(client: Queryable, tenantId: string, outboxId: string, reason: string) {
  await execute(
    `update "AutomationMessageLink" set "fallbackState" = 'SKIPPED', "fallbackReason" = $3, "updatedAt" = clock_timestamp() where "tenantId" = $1 and "outboxId" = $2 and "fallbackState" = 'DUE'`,
    [tenantId, outboxId, reason], client);
  return "SKIPPED" as const;
}

async function fireFallback(client: Queryable, tenantId: string, outboxId: string): Promise<"FIRED" | "SKIPPED" | null> {
  const link = await queryOne<{ automationId: string; automationVersion: number; nodeId: string; entityType: string; entityId: string; fallbackReason: string | null }>(
    `select "automationId", "automationVersion", "nodeId", "entityType", "entityId", "fallbackReason" from "AutomationMessageLink"
      where "tenantId" = $1 and "outboxId" = $2 and "fallbackState" = 'DUE' and "fallbackDueAt" <= now() for update skip locked`,
    [tenantId, outboxId], client);
  if (!link) return null;
  // A status failure is confirmed only while nothing shows a possible acceptance (re-checked: an operator may
  // have recorded one since). Provider evidence (hard bounce, reject, rendering failure) stays confirmed.
  if (link.fallbackReason === "SEND_FAILED" || link.fallbackReason === "EXPIRED_UNSENT") {
    const evidence = await fallbackEvidence(client, tenantId, outboxId);
    if (!evidence || acceptanceUncertain(evidence)) {
      await execute(
        `update "AutomationMessageLink" set "fallbackState" = 'SKIPPED_UNCERTAIN', "fallbackReason" = 'UNCERTAIN_ACCEPTANCE', "updatedAt" = clock_timestamp() where "tenantId" = $1 and "outboxId" = $2`,
        [tenantId, outboxId], client);
      return "SKIPPED";
    }
  }
  const version = await queryOne<{ workflow: { config?: Record<string, unknown>; nodes?: Array<{ id?: string; data?: Record<string, unknown> }> } | null }>(
    `select workflow from "AutomationVersion" where "tenantId" = $1 and "automationId" = $2 and version = $3`, [tenantId, link.automationId, link.automationVersion], client)
    ?? await queryOne(`select workflow from "AutomationV2" where "tenantId" = $1 and id = $2`, [tenantId, link.automationId], client);
  const node = (Array.isArray(version?.workflow?.nodes) ? version!.workflow!.nodes! : []).find((candidate) => candidate?.id === link.nodeId);
  if (!node?.data) return skipFallback(client, tenantId, outboxId, "STEP_NOT_FOUND");
  const record = await loadRecord(client, tenantId, link.entityType, link.entityId);
  if (!record && ["LEAD", "OPPORTUNITY", "APPLICATION"].includes(link.entityType)) return skipFallback(client, tenantId, outboxId, "RECORD_NOT_FOUND");
  // The document it was about isn't kept with the link; a message with a gap in its place helps nobody.
  if (link.entityType === "APPLICATION" && /\{\{\s*application\.(document|rejectionReason)\b/.test(`${node.data.fallbackSubject ?? ""} ${node.data.fallbackMessage ?? ""}`)) return skipFallback(client, tenantId, outboxId, "DOCUMENT_NOT_KNOWN");
  // Something done on a portal: the form, the fee and the application are kept with the message.
  if (link.entityType === "LEAD" && record && /\{\{\s*(portal|application)\./.test(`${node.data.fallbackSubject ?? ""} ${node.data.fallbackMessage ?? ""}`)) {
    const kept = await queryOne<{ portal: unknown; applicationId: string | null; opportunityId: string | null }>(
      `select payload -> 'sourceRecord' -> 'portal' as portal, payload -> 'sourceRecord' ->> 'applicationId' as "applicationId", payload -> 'sourceRecord' ->> 'opportunityId' as "opportunityId" from "CommunicationOutbox" where "tenantId" = $1 and id = $2`, [tenantId, outboxId], client);
    if (!kept?.portal) return skipFallback(client, tenantId, outboxId, "DOCUMENT_NOT_KNOWN");
    Object.assign(record, kept);
  }
  const user = SYSTEM_USER(tenantId);
  // The same view of the record as the step had: its lead's address, for one.
  const values = usesCurrentValues(link.entityType, version?.workflow, record) ? await withCurrentValues(tenantId, link.entityType, link.entityId, record ?? {}, client) : record ?? {};
  const message = await buildSendStepMessage(user, link.entityType, values, node.data, client);
  if (!message?.fallback) return skipFallback(client, tenantId, outboxId, "NO_FALLBACK");
  const fallback = message.fallback;
  const { queueCommunicationForTenant } = await import("@/lib/server/communications");
  await queueCommunicationForTenant(user, {
    channel: fallback.channel, recipient: fallback.recipient, subject: fallback.subject ?? null, body: fallback.body, mergedFields: fallback.mergedFields,
    sourceType: "AUTOMATION", sourceId: link.entityId, ...messageRecordOf(link.entityType, link.entityId, values),
    payload: { fallbackFromOutboxId: outboxId, fallbackReason: link.fallbackReason ?? "SEND_FAILED" },
    idempotencyKey: fallbackIdempotencyKey(tenantId, outboxId),
    automationId: link.automationId,
  }, client);
  await execute(
    `update "AutomationMessageLink" set "fallbackState" = 'FIRED', "fallbackFiredAt" = clock_timestamp(), "updatedAt" = clock_timestamp() where "tenantId" = $1 and "outboxId" = $2`,
    [tenantId, outboxId], client);
  return "FIRED";
}

// ---------------------------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------------------------
/**
 * Worker job (proposed: automation.purgeEngagementHistory, daily): links older than `linkDays` (default 180,
 * past every fallback delay and wait) and ledger rows older than `deliveryDays` (default 90, far past the
 * cursor's settle window) are deleted in bounded batches.
 */
export async function purgeAutomationEngagementHistory(options: { linkDays?: number; deliveryDays?: number; batch?: number } = {}) {
  const linkDays = Math.max(31, options.linkDays ?? 180);
  const deliveryDays = Math.max(7, options.deliveryDays ?? 90);
  const batch = Math.max(100, Math.min(50_000, options.batch ?? 5000));
  const links = await executeAsSystem(
    `delete from "AutomationMessageLink" where ctid in (select ctid from "AutomationMessageLink" where "createdAt" < now() - make_interval(days => $1::int) and "fallbackState" not in ('PENDING', 'DUE') limit $2)`,
    [linkDays, batch]);
  const deliveries = await executeAsSystem(
    `delete from "AutomationEngagementDelivery" where ctid in (select ctid from "AutomationEngagementDelivery" where "createdAt" < now() - make_interval(days => $1::int) limit $2)`,
    [deliveryDays, batch]);
  return { links, deliveries };
}

// ---------------------------------------------------------------------------------------------
// Builder: approved email template versions a send step may use
// ---------------------------------------------------------------------------------------------
/**
 * The workspace's APPROVED, active email template versions with a purpose (the step's category), newest
 * version first per template family. Names and subjects only: no body.
 */
export async function listApprovedEmailTemplateVersions(user: { id: string; tenantId: string | null; roleId?: string | null }) {
  if (!user.tenantId) return [];
  return withTransaction({ id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null }, (client) => query<{ id: string; name: string; version: number; subject: string | null; purpose: string; editorType: string; approvedAt: Date | null }>(
    `select id, name, version, subject, purpose, coalesce("editorType", 'plain') as "editorType", "approvedAt"
       from "CommunicationTemplate"
      where "tenantId" = $1 and channel = 'EMAIL' and "approvalStatus" = 'APPROVED' and coalesce("isActive", true) = true
        and purpose in ('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')
      order by name asc, version desc
      limit 500`,
    [user.tenantId], client));
}
