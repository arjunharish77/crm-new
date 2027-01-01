import { addMoney } from "@/lib/money-sum";
import { aiMarkOf } from "@/lib/automation-ai-mark";
import { assertModuleEnabled, assertTenantModule } from "@/lib/server/module-entitlements";
import { randomUUID } from "crypto";
import { createAuditLog } from "@/lib/server/crm";
import { query, queryOne, execute, queryAsSystem } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import {
  createAutomationForTenant,
  getAutomationForTenant,
  updateAutomationForTenant,
  enrollRecordsInAutomation,
  executeAutomationWorkflow,
  loadAutomationTestRecord,
} from "@/lib/repositories/automations-postgres";
import { leadAudienceForList } from "@/lib/repositories/lead-lists-postgres";
import { countLeadAudienceForTenant, listLeadAudiencePageForTenant, type LeadAudienceQuery } from "@/lib/repositories/leads-postgres";
import { toServerQuery } from "@/components/views/smart-view-server-query";
import { countOpportunityAudienceForTenant, listOpportunityAudienceIdsForTenant } from "@/lib/repositories/opportunities-postgres";
import { getActingUserById } from "@/lib/server/acting-user";
import { aiOriginsAround, type AiOrigin } from "@/lib/server/ai-origin";
import { entryOriginsAround, type EntryOrigin } from "@/lib/server/entry-origin";
import { hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import { assertAudienceOpen, sameAudience } from "@/lib/server/campaign-audience-access";
import { isSuppressed, isOptedOut } from "@/lib/server/communications";
import { createUserNotification } from "@/lib/server/notifications";
import { toldRecently } from "@/lib/server/told-recently";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { redactForLog } from "@/lib/log-redaction";
import { openRecordIds, type LinkReader } from "@/lib/server/open-links";
import { WHATSAPP_STEP } from "@/lib/whatsapp/automation-step";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
  isTenantAdmin?: boolean;
  role?: { permissions?: any } | string | null;
};

export type JourneyModule = "LEAD" | "OPPORTUNITY";
export type JourneyStatus = "DRAFT" | "APPROVED" | "SCHEDULED" | "ACTIVE" | "PAUSED" | "ARCHIVED";
export type JourneyAudienceType = "LEAD_LIST" | "SAVED_VIEW" | "MANUAL";

export type JourneyInput = {
  name: string;
  description?: string | null;
  targetModule: JourneyModule;
  audienceType?: JourneyAudienceType;
  audienceConfig?: Record<string, unknown>;
  continuousEnrollment?: boolean;
  scheduledAt?: string | null;
  // Collision handling (item 10): when the same record would be actively enrolled in more
  // than one ACTIVE journey at once, the higher-priority journey wins -- see
  // resolveJourneyEnrollmentCollision.
  priority?: number;
};

const JOURNEY_COLUMNS = `id, "tenantId", "automationId", name, description, "targetModule", status, "audienceType",
  "audienceConfig", "continuousEnrollment", "scheduledAt", priority, "currentVersion", "createdBy", "createdAt", "updatedAt",
  "enrollmentPending", "runsAs"`;

// Only forward transitions are ever allowed automatically -- PAUSED can return to ACTIVE
// (a deliberate exception, since pausing is meant to be reversible), but nothing skips
// backward past ARCHIVED, and DRAFT/APPROVED can't be reached again once launched.
const ALLOWED_STATUS_TRANSITIONS: Record<JourneyStatus, JourneyStatus[]> = {
  DRAFT: ["APPROVED", "ARCHIVED"],
  APPROVED: ["SCHEDULED", "ACTIVE", "ARCHIVED"],
  SCHEDULED: ["ACTIVE", "ARCHIVED"],
  ACTIVE: ["PAUSED", "ARCHIVED"],
  PAUSED: ["ACTIVE", "ARCHIVED"],
  ARCHIVED: [],
};

export async function listJourneysForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  await assertTenantModule(user, "JOURNEY_ORCHESTRATION");
  const journeys = await query<any>(`select ${JOURNEY_COLUMNS} from "MarketingJourney" where "tenantId" = $1 order by "createdAt" desc`, [user.tenantId]);
  const automations = new Map((journeys.length ? await query<any>(
    `select id, workflow, draft is not null as "hasDraft", draft->'writtenWithAi' as "writtenWithAi" from "AutomationV2" where "tenantId" = $1 and id = any($2::text[])`,
    [user.tenantId, journeys.map((journey) => journey.automationId)]) : []).map((row) => [row.id, row]));
  // For the panel: are there steps people would get, are there changes to them that nobody published, and did an AI app write those.
  return journeys.map((journey) => {
    const automation = automations.get(journey.automationId);
    return { ...journey, steps: { published: workflowHasSteps(automation?.workflow), unpublished: automation?.hasDraft === true, writtenWithAi: aiMarkOf(automation) } };
  });
}

/** Whether a run of this workflow would do anything: a step follows its start. */
export function workflowHasSteps(workflow: unknown): boolean {
  const { nodes, edges } = (workflow ?? {}) as { nodes?: any[]; edges?: any[] };
  if (!Array.isArray(nodes) || !nodes.length) return false;
  const start = nodes.find((node) => node?.data?.type === "trigger");
  // Without a trigger the first step is where a run begins.
  return !start || (Array.isArray(edges) && edges.some((edge) => edge?.source === start.id && nodes.some((node) => node?.id === edge.target)));
}

export async function getJourneyForTenant(user: TenantUser, id: string) {
  if (!user.tenantId) return null;
  await assertTenantModule(user, "JOURNEY_ORCHESTRATION");
  return queryOne<any>(`select ${JOURNEY_COLUMNS} from "MarketingJourney" where "tenantId" = $1 and id = $2 limit 1`, [user.tenantId, id]);
}

// Creates the journey's own underlying AutomationV2 (trigger type MANUAL -- journeys
// drive execution via bulk enrollment, not an event trigger) so the existing automation
// builder UI can be reused verbatim for the actual workflow graph.
export async function createJourneyForTenant(user: TenantUser, input: JourneyInput) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  await assertAudienceOpen({ ...user, tenantId: user.tenantId }, { ...(input.audienceConfig ?? {}), type: input.audienceType ?? "LEAD_LIST", ...recordsOf(input.targetModule) });
  const automation = await createAutomationForTenant(user, {
    name: `[Journey] ${input.name}`,
    description: input.description ?? null,
    trigger: { type: "MANUAL" },
    workflow: { config: { currentValues: true }, nodes: [], edges: [] },
    isActive: false,
  });

  const now = new Date().toISOString();
  const journey = await queryOne<any>(
    `insert into "MarketingJourney"
      (id, "tenantId", "automationId", name, description, "targetModule", status, "audienceType", "audienceConfig",
       "continuousEnrollment", "scheduledAt", priority, "currentVersion", "createdBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, 'DRAFT', $7, $8, $9, $10, $11, 0, $12, $13, $13)
     returning ${JOURNEY_COLUMNS}`,
    [
      randomUUID(), user.tenantId, automation.id, input.name, input.description ?? null, input.targetModule,
      input.audienceType ?? "LEAD_LIST", input.audienceConfig ?? {}, input.continuousEnrollment ?? false,
      input.scheduledAt ?? null, input.priority ?? 0, user.id, now,
    ],
  );
  if (!journey) throw new Error("MARKETING_JOURNEY_INSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "MARKETING_JOURNEY", journey.id, null, journey, null);
  return journey;
}

/** A journey's records, for the check of its audience: one for opportunities needs that part of the role, never Leads. */
const recordsOf = (targetModule: JourneyModule) => (targetModule === "OPPORTUNITY" ? { module: "OPPORTUNITIES" } : {});

const AUDIENCE_FIELDS = ["audienceType", "audienceConfig", "continuousEnrollment"] as const;

export async function updateJourneyForTenant(user: TenantUser, id: string, input: Partial<JourneyInput>) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  const existing = await getJourneyForTenant(user, id);
  if (!existing) return null;

  // Silently repointing a live journey's audience (e.g. to a different saved view)
  // without pausing first would enroll a new, un-reviewed population under the same
  // already-approved workflow -- require pausing so the change is a deliberate step.
  if (existing.status === "ACTIVE" && AUDIENCE_FIELDS.some((field) => input[field] !== undefined)) {
    throw new Error("MARKETING_JOURNEY_PAUSE_BEFORE_EDITING_AUDIENCE");
  }
  // Only a newly chosen view or list: a journey that already goes to one can still be edited.
  const audience = { ...(input.audienceConfig ?? existing.audienceConfig ?? {}), type: input.audienceType ?? existing.audienceType, ...recordsOf(existing.targetModule) };
  if (!sameAudience(audience, { ...(existing.audienceConfig ?? {}), type: existing.audienceType, ...recordsOf(existing.targetModule) })) await assertAudienceOpen({ ...user, tenantId: user.tenantId }, audience);

  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of ["name", "description", "audienceType", "audienceConfig", "continuousEnrollment", "scheduledAt", "priority"] as const) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  const columns = Object.keys(patch);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const data = await queryOne<any>(
    `update "MarketingJourney" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning ${JOURNEY_COLUMNS}`,
    [...columns.map((column) => patch[column]), user.tenantId, id],
  );
  if (!data) return null;
  await createAuditLog(user as any, "UPDATE", "MARKETING_JOURNEY", data.id, existing, data, null);
  return data;
}

export async function transitionJourneyStatus(user: TenantUser, id: string, nextStatus: JourneyStatus) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  const existing = await getJourneyForTenant(user, id);
  if (!existing) return null;
  if (!ALLOWED_STATUS_TRANSITIONS[existing.status as JourneyStatus]?.includes(nextStatus)) {
    throw new Error(`INVALID_JOURNEY_TRANSITION: ${existing.status} -> ${nextStatus}`);
  }

  // Without published steps everybody would join, get nothing, be done at once and never be able to join again.
  if (nextStatus === "APPROVED" || nextStatus === "SCHEDULED" || nextStatus === "ACTIVE") {
    const automation = await getAutomationForTenant(user, existing.automationId);
    if (!workflowHasSteps(automation?.workflow)) throw new Error("JOURNEY_HAS_NO_STEPS");
  }

  // Deliberately keep the underlying automation "live" (isActive=true) for PAUSED, not
  // just ACTIVE. The automation engine's queue worker (processDueAutomationJobsInternal)
  // CANCELS a waiting step outright when isActive=false -- it does not defer it -- so
  // setting isActive=false on pause would silently and irrecoverably drop every
  // in-flight enrolled record instead of freezing it. "Pause" is enforced at the
  // enrollment layer instead: enrollAudienceIntoJourney already refuses to enroll new
  // records unless status === "ACTIVE", so pausing stops new enrollments while letting
  // already-enrolled records keep progressing through steps they were already at.
  // Only DRAFT/APPROVED/SCHEDULED (never had anything enrolled) and ARCHIVED (terminal)
  // actually deactivate the automation.
  // Going ACTIVE (launch, or resume from PAUSED) switches the automation on: admins and Marketing
  // Journeys = Full only. Switching it off is always allowed.
  if (nextStatus === "ACTIVE") {
    assertCanLaunchJourneys(user);
    await assertAudienceOpen({ ...user, tenantId: user.tenantId }, { ...(existing.audienceConfig ?? {}), type: existing.audienceType, ...recordsOf(existing.targetModule) }, [existing.createdBy, existing.runsAs]);
  }
  await updateAutomationForTenant(user, existing.automationId, { isActive: nextStatus === "ACTIVE" || nextStatus === "PAUSED" }, { publishChecked: true });

  const now = new Date().toISOString();
  const data = await queryOne<any>(
    `update "MarketingJourney" set status = $1, "updatedAt" = $2, "runsAs" = case when $1 = 'ACTIVE' then $5 else "runsAs" end
     where "tenantId" = $3 and id = $4 returning ${JOURNEY_COLUMNS}`,
    // New people are added in the background as whoever switched it on last.
    [nextStatus, now, user.tenantId, id, user.id],
  );
  if (!data) return null;
  await createAuditLog(user as any, "UPDATE", "MARKETING_JOURNEY", id, existing, data, { status: { before: existing.status, after: nextStatus } });
  return data;
}

// Snapshots the underlying automation's current workflow as a new version -- called at
// APPROVED time (and any time the workflow is edited after that) so there's a real
// version history and a rollback target, independent of the live-editable automation row.
export async function publishJourneyVersion(user: TenantUser, id: string, publishNotes?: string | null) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  const journey = await getJourneyForTenant(user, id);
  if (!journey) return null;
  const automation = await getAutomationForTenant(user, journey.automationId);
  if (!automation) throw new Error("MARKETING_JOURNEY_AUTOMATION_NOT_FOUND");

  const version = Number(journey.currentVersion ?? 0) + 1;
  const now = new Date().toISOString();
  await execute(
    `insert into "MarketingJourneyVersion" (id, "tenantId", "journeyId", version, "workflowSnapshot", "publishNotes", "publishedBy", "publishedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [randomUUID(), user.tenantId, id, version, automation.workflow ?? { nodes: [], edges: [] }, publishNotes ?? null, user.id, now],
  );
  const data = await queryOne<any>(
    `update "MarketingJourney" set "currentVersion" = $1, "updatedAt" = $2 where "tenantId" = $3 and id = $4 returning ${JOURNEY_COLUMNS}`,
    [version, now, user.tenantId, id],
  );
  await createAuditLog(user as any, "CREATE", "MARKETING_JOURNEY_VERSION", id, null, { version }, null);
  return data;
}

export async function listJourneyVersions(user: TenantUser, journeyId: string) {
  if (!user.tenantId) return [];
  await assertTenantModule(user, "JOURNEY_ORCHESTRATION");
  return query<any>(
    `select id, version, "publishNotes", "publishedBy", "publishedAt" from "MarketingJourneyVersion"
     where "tenantId" = $1 and "journeyId" = $2 order by version desc`,
    [user.tenantId, journeyId],
  );
}

// Restoring doesn't rewind "currentVersion" back to N -- MarketingJourneyVersion has a
// unique("journeyId", "version") constraint, and versions published after N still exist,
// so reusing an old number would collide the next time someone publishes. Instead this
// applies version N's snapshot to the live automation and publishes it again as a brand
// new version at the tip (like a git revert, not a git reset) -- full history stays intact
// and monotonic.
export async function restoreJourneyVersion(user: TenantUser, journeyId: string, version: number) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  assertCanLaunchJourneys(user);
  const journey = await getJourneyForTenant(user, journeyId);
  if (!journey) return null;

  const versionRow = await queryOne<any>(
    `select id, version, "workflowSnapshot" from "MarketingJourneyVersion"
     where "tenantId" = $1 and "journeyId" = $2 and version = $3
     limit 1`,
    [user.tenantId, journeyId, version],
  );
  if (!versionRow) throw new Error("MARKETING_JOURNEY_VERSION_NOT_FOUND");

  await updateAutomationForTenant(user, journey.automationId, { workflow: versionRow.workflowSnapshot }, { publishChecked: true });
  const restored = await publishJourneyVersion(user, journeyId, `Restored from version ${version}`);
  await createAuditLog(user as any, "UPDATE", "MARKETING_JOURNEY", journeyId, journey, restored, { restoredFromVersion: version });
  return restored;
}

// --- Audience resolution ---
// Extracted as a journey-specific function rather than reusing marketing-communications.ts's
// inline `resolveAudience` (which is recipient/channel-shaped and Lead-only for SAVED_VIEW)
// -- enrollment just needs record ids, and needs to work for both Lead and Opportunity views.
export async function resolveJourneyAudienceRecordIds(
  user: TenantUser,
  targetModule: JourneyModule,
  audienceType: JourneyAudienceType,
  audienceConfig: Record<string, any>,
  limit = 100
): Promise<{ total: number; recordIds: string[] }> {
  // The audience size and the first `limit` record ids (simulation). Enrolment reads all of it in
  // batches (journeyAudienceBatch).
  const audience = await journeyAudience(user, targetModule, audienceType, audienceConfig);
  const [total, batch] = await Promise.all([countJourneyAudience(user, audience), journeyAudienceBatch(user, audience, null, limit)]);
  return { total, recordIds: batch.ids };
}

// Every record id in a journey-style audience, `batchSize` at a time, in id order (call campaigns
// use this to add their audience; §8 #24: they took the first 500/1,000/5,000).
export async function forEachJourneyAudienceBatch(
  user: TenantUser,
  targetModule: JourneyModule,
  audienceType: JourneyAudienceType,
  audienceConfig: Record<string, any>,
  onBatch: (ids: string[]) => Promise<void>,
  batchSize = 500,
) {
  const audience = await journeyAudience(user, targetModule, audienceType, audienceConfig);
  let afterId: string | null = null;
  while (true) {
    const batch = await journeyAudienceBatch(user, audience, afterId, batchSize);
    if (batch.ids.length) await onBatch(batch.ids);
    if (!batch.lastId) return;
    afterId = batch.lastId;
  }
}

type JourneyAudience =
  | { kind: "ids"; ids: string[] }
  | { kind: "leads"; query: LeadAudienceQuery }
  | { kind: "opportunities"; filters: any[] | null }
  | { kind: "none" };

// Who a journey enrols. A lead list or saved view is read in batches in id order, all of it (§8
// #24: enrolment used to take the first 500 of a lead list and the first 1,000 of a view).
async function journeyAudience(
  user: TenantUser,
  targetModule: JourneyModule,
  audienceType: JourneyAudienceType,
  audienceConfig: Record<string, any>,
): Promise<JourneyAudience> {
  if (!user.tenantId) return { kind: "none" };

  if (audienceType === "MANUAL") {
    const ids = Array.isArray(audienceConfig.recordIds) ? [...new Set<string>(audienceConfig.recordIds.map(String))].sort() : [];
    return { kind: "ids", ids };
  }

  if (audienceType === "LEAD_LIST" && audienceConfig.leadListId && targetModule === "LEAD") {
    const listQuery = await leadAudienceForList(user, String(audienceConfig.leadListId));
    return listQuery ? { kind: "leads", query: listQuery } : { kind: "none" };
  }

  if (audienceType === "SAVED_VIEW" && audienceConfig.savedViewId) {
    const view = await queryOne<any>(
      `select config from "CustomReport" where "tenantId" = $1 and id = $2 and "chartType" = 'SAVED_VIEW' and "deletedAt" is null limit 1`,
      [user.tenantId, String(audienceConfig.savedViewId)],
    );
    const tabs = Array.isArray(view?.config?.tabs) ? view.config.tabs : [];
    const wantModule = targetModule === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS";
    const tab = tabs.find((item: any) => String(item.module).toUpperCase() === wantModule);
    // No fallback to tabs[0]: a saved view with no tab for this journey's target module
    // must resolve to "match nothing," not silently fall back to a wrong-module tab
    // (whose filters would then either no-op or, worse, still parse as valid conditions
    // against the wrong table) -- that footgun would mass-enroll (and mass-email, via
    // enrollAudienceIntoJourney) the entire tenant's population for the target module.
    if (!tab) return { kind: "none" };
    // The view's filters exactly as the Smart View applies them (owner and team segments
    // included), and strict: a condition the server can't apply stops the enrolment instead of
    // being skipped, which would enrol -- and message -- more people than the view shows.
    const translated = toServerQuery(wantModule, tab.filters);
    if (!translated.ok) throw Object.assign(new Error("AUDIENCE_FILTER_UNSUPPORTED"), { field: translated.field });
    const filters = translated.group ? [translated.group] : null;
    if (targetModule === "OPPORTUNITY") return { kind: "opportunities", filters };
    return { kind: "leads", query: { filters: filters as any, strictFilters: true } };
  }

  return { kind: "none" };
}

async function countJourneyAudience(user: TenantUser, audience: JourneyAudience) {
  if (audience.kind === "ids") return audience.ids.length;
  if (audience.kind === "leads") return countLeadAudienceForTenant(user, audience.query);
  if (audience.kind === "opportunities") return countOpportunityAudienceForTenant(user, audience.filters as any);
  return 0;
}

// The next `limit` record ids after `afterId`, in id order; `lastId` is null when this is the end.
async function journeyAudienceBatch(user: TenantUser, audience: JourneyAudience, afterId: string | null, limit: number) {
  let ids: string[] = [];
  if (audience.kind === "ids") ids = audience.ids.filter((id) => afterId === null || id > afterId).slice(0, limit);
  else if (audience.kind === "leads") ids = (await listLeadAudiencePageForTenant(user, audience.query, afterId, limit)).map((row: any) => String(row.id));
  else if (audience.kind === "opportunities") ids = await listOpportunityAudienceIdsForTenant(user, audience.filters as any, afterId, limit);
  return { ids, lastId: ids.length === limit ? ids[ids.length - 1] : null };
}

// --- Enrollment ---

// Leaving a journey (exit, conversion, unsubscribe, or being outranked by another journey) stops
// it for that record: the journey automation's scheduled steps still waiting for the record are
// cancelled, so no further journey messages go out. Without this, an exited record kept
// receiving the journey's queued messages. `journeyIds` null means every journey.
export async function cancelPendingJourneyStepsForRecord(tenantId: string, journeyIds: string[] | null, recordType: string, recordId: string) {
  const stopped = await execute(
    `update "AutomationQueue" q set status = 'CANCELLED', "updatedAt" = now()
     from "MarketingJourney" j
     where q."tenantId" = $1 and j."tenantId" = $1 and q.status in ('PENDING', 'HELD')
       and q."automationId" = j."automationId" and q."entityType" = $2 and q."entityId" = $3
       and ($4::text[] is null or j.id = any($4::text[]))`,
    [tenantId, recordType, recordId, journeyIds],
  );
  // One that waited for an admin (entry-held.ts) has nothing left to release.
  if (stopped) await execute(
    `update "HeldContact" h set "state" = 'DROPPED', "decidedAt" = now(), "note" = 'The person left the journey' from "AutomationQueue" q
      where h."tenantId" = $1 and h."state" = 'WAITING' and h."decidedAt" is null and q."tenantId" = $1 and q.id = h."queueId" and q.status = 'CANCELLED' and q."entityType" = $2 and q."entityId" = $3`,
    [tenantId, recordType, recordId]);
  return stopped;
}

// Collision handling (item 10): a record actively enrolled in journey A cannot also be
// actively enrolled in journey B for the same target module unless B outranks every journey
// it's currently active in. Returns true when this enrollment should proceed. When it
// outranks the rivals, this exits them (status EXITED) rather than leaving both active --
// letting two journeys message the same record concurrently is exactly the fatigue/collision
// problem this item exists to prevent.
async function resolveJourneyEnrollmentCollision(
  user: TenantUser,
  journeyId: string,
  journeyPriority: number,
  targetModule: JourneyModule,
  recordId: string
): Promise<boolean> {
  const rivals = await query<any>(
    `select e.id, e."journeyId", j.priority
     from "MarketingJourneyEnrollment" e
     join "MarketingJourney" j on j.id = e."journeyId"
     where e."tenantId" = $1 and e."recordType" = $2 and e."recordId" = $3
       and e.status = 'ACTIVE' and e."journeyId" <> $4 and j.status = 'ACTIVE'`,
    [user.tenantId, targetModule, recordId, journeyId],
  );
  if (!rivals.length) return true;
  const outranked = rivals.some((rival: any) => Number(rival.priority ?? 0) >= journeyPriority);
  if (outranked) return false;
  for (const rival of rivals) {
    await queryOne(
      `update "MarketingJourneyEnrollment" set status = 'EXITED', "exitedAt" = $1, "exitReason" = 'JOURNEY_PRIORITY_COLLISION' where id = $2`,
      [new Date().toISOString(), rival.id],
    );
    await cancelPendingJourneyStepsForRecord(user.tenantId!, [rival.journeyId], targetModule, recordId);
  }
  return true;
}

// The journey's steps for these records, and its line in their history.
// `broughtIn`: for those the background round took in, the AI app whose change of the last day brought them: they get
// nothing before a person confirms it (ai-origin.ts). `enteredBy`: the entry without a code that did (entry-origin.ts).
async function startJourneySteps(user: TenantUser, journey: { id: string; automationId: string; targetModule: JourneyModule }, recordIds: string[], broughtIn?: ReadonlyMap<string, AiOrigin>, enteredBy?: ReadonlyMap<string, EntryOrigin>) {
  const origins: [ReadonlyMap<string, AiOrigin>?, ReadonlyMap<string, EntryOrigin>?] = broughtIn?.size || enteredBy?.size ? [broughtIn, enteredBy] : [];
  await enrollRecordsInAutomation(user, journey.automationId, journey.targetModule, recordIds, ...origins);
  for (const recordId of recordIds) {
    await recordAttributionTouch(user, { recordType: journey.targetModule, recordId, channel: "JOURNEY_ENROLLMENT", journeyId: journey.id, touchType: "TOUCH" });
  }
}

// An enrolment ("e") of this workspace ($1) and journey ($2) whose steps never ran: no run of the
// journey's automation, no step waiting, and no line in the record's history. All three, so nobody
// whose history was tidied away or merged is taken for new and gets the messages a second time.
const NEVER_STARTED_SQL = `e."tenantId" = $1 and e."journeyId" = $2 and e.status = 'ACTIVE'
  and not exists (select 1 from "MarketingJourney" j join "AutomationExecution" x on x."tenantId" = e."tenantId" and x."automationId" = j."automationId" and x."entityType" = e."recordType" and x."entityId" = e."recordId" where j.id = e."journeyId")
  and not exists (select 1 from "MarketingJourney" j join "AutomationQueue" q on q."tenantId" = e."tenantId" and q."automationId" = j."automationId" and q."entityType" = e."recordType" and q."entityId" = e."recordId" where j.id = e."journeyId")
  and not exists (select 1 from "MarketingAttributionTouch" t where t."tenantId" = e."tenantId" and t."journeyId" = e."journeyId" and t."recordType" = e."recordType" and t."recordId" = e."recordId" and t.channel = 'JOURNEY_ENROLLMENT')`;
// A run adds people a moment before it starts their steps; those aren't stuck.
const SETTLED_SQL = `e."enrolledAt" < now() - interval '15 minutes'`;

// People the journey took in without starting its steps: the background job did that to every
// continuous journey until the fix of 27 Dec 2026. Only a person starts them (owner, 27 Dec 2026, "A").
async function neverStartedByJourney(tenantId: string, journeyIds: string[]) {
  const counts = new Map<string, number>();
  for (const id of journeyIds) {
    const row = await queryOne<{ count: number }>(`select count(*)::int as count from "MarketingJourneyEnrollment" e where ${NEVER_STARTED_SQL} and ${SETTLED_SQL}`, [tenantId, id]);
    if (row?.count) counts.set(id, Number(row.count));
  }
  return counts;
}

/**
 * Starts the steps for the people who are in the journey but never got any. The audience is read, and the
 * steps run, as the person the journey runs as, not as whoever presses: somebody who sees only their own
 * records would otherwise take everybody else for people who no longer match. Those who really don't match
 * leave instead, and can join again later. "remaining" is what a run out of time leaves for the next press.
 */
export async function startNeverStartedEnrollments(user: TenantUser, journeyId: string, options: { timeBudgetMs?: number } = {}) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  const journey = await getJourneyForTenant(user, journeyId);
  if (!journey) throw new Error("MARKETING_JOURNEY_NOT_FOUND");
  if (journey.status !== "ACTIVE") throw new Error("MARKETING_JOURNEY_NOT_ACTIVE");
  const waiting = async (ids: string[]) => new Set((await query<{ recordId: string }>(
    `select e."recordId" from "MarketingJourneyEnrollment" e where ${NEVER_STARTED_SQL} and ${SETTLED_SQL} and e."recordId" = any($3::text[])`,
    [user.tenantId, journeyId, ids],
  )).map((row) => row.recordId));

  const startedAt = Date.now();
  const actor = (await journeyActor(journey)) ?? user;
  const audience = await journeyAudience(actor, journey.targetModule, journey.audienceType, journey.audienceConfig);
  // Its list or view is gone: that says nothing about who matches, so nobody is taken out.
  if (audience.kind === "none") throw new Error("MARKETING_JOURNEY_AUDIENCE_GONE");
  const outOfTime = () => Date.now() - startedAt > (options.timeBudgetMs ?? 20_000);
  let started = 0;
  let afterId: string | null = null;
  let complete = false;
  while (true) {
    const batch = await journeyAudienceBatch(actor, audience, afterId, ENROLL_BATCH);
    const stuck = batch.ids.length ? [...await waiting(batch.ids)] : [];
    let stopped = false;
    for (let from = 0; from < stuck.length && !stopped; from += START_GROUP) {
      // The new time claims them: a second press at the same moment finds nobody left.
      const claimed = (await query<{ recordId: string }>(
        `update "MarketingJourneyEnrollment" e set "enrolledAt" = now() where ${NEVER_STARTED_SQL} and ${SETTLED_SQL} and e."recordId" = any($3::text[]) returning e."recordId"`,
        [user.tenantId, journeyId, stuck.slice(from, from + START_GROUP)],
      )).map((row) => row.recordId);
      if (claimed.length) {
        try {
          await startJourneySteps(actor, journey, claimed);
        } catch (error) {
          await execute(
            `update "MarketingJourneyEnrollment" e set "enrolledAt" = now() - interval '1 hour' where ${NEVER_STARTED_SQL} and e."recordId" = any($3::text[])`,
            [user.tenantId, journeyId, claimed],
          );
          throw error;
        }
        started += claimed.length;
      }
      stopped = from + START_GROUP < stuck.length && outOfTime();
    }
    if (stopped) break;
    if (!batch.lastId) { complete = true; break; }
    afterId = batch.lastId;
    if (outOfTime()) break;
  }
  // The whole audience was read, so whoever is still waiting isn't in it.
  const left = complete
    ? await execute(`delete from "MarketingJourneyEnrollment" e where ${NEVER_STARTED_SQL} and ${SETTLED_SQL}`, [user.tenantId, journeyId])
    : 0;
  const remaining = complete ? 0 : (await neverStartedByJourney(user.tenantId, [journeyId])).get(journeyId) ?? 0;
  await createAuditLog(user as any, "UPDATE", "MARKETING_JOURNEY", journeyId, null, null, { neverStarted: { started, left, remaining } });
  return { started, left, remaining };
}

// Enrols the whole audience, a batch at a time (§8 #24). Records already enrolled are skipped in
// bulk, so a repeat run only works on new ones. A run that reaches `timeBudgetMs` stops and is
// marked pending with the last record it dealt with; the worker carries on from there as the same
// person (processDueJourneyEnrollmentRefresh). Starting again from the first record each time, a
// very large audience was never finished: reading past those already in took the whole run (BE-14).
const ENROLL_BATCH = 200;
// People are added and their steps started this many at a time: a workflow that waits for a slow web address
// must not leave the rest of a batch in the journey without steps for long (SETTLED_SQL), and a worker that
// stops half-way loses at most these.
const START_GROUP = 10;
const ENROLL_PAGE = 1000;

// The place to carry on from, unless the journey was changed since: it may have another audience.
const journeyVersion = (journey: { updatedAt?: unknown }) => new Date(journey.updatedAt as string).getTime();
function enrollmentCursor(journey: any): string | null {
  const pending = journey.enrollmentPending;
  return pending && typeof pending.afterId === "string" && pending.journeyVersion === journeyVersion(journey) ? pending.afterId : null;
}

// Which of these are in another running journey for the same kind of record.
async function recordsInOtherJourneys(user: TenantUser, journeyId: string, targetModule: JourneyModule, recordIds: string[]) {
  if (!recordIds.length) return new Set<string>();
  return new Set((await query<{ recordId: string }>(
    `select distinct e."recordId" from "MarketingJourneyEnrollment" e join "MarketingJourney" j on j.id = e."journeyId"
     where e."tenantId" = $1 and e."recordType" = $2 and e."recordId" = any($3::text[]) and e.status = 'ACTIVE' and e."journeyId" <> $4 and j.status = 'ACTIVE'`,
    [user.tenantId, targetModule, recordIds, journeyId],
  )).map((row) => row.recordId));
}

export async function enrollAudienceIntoJourney(user: TenantUser, journeyId: string, options: { timeBudgetMs?: number; resume?: boolean; byItself?: boolean } = {}) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  const journey = await getJourneyForTenant(user, journeyId);
  if (!journey) throw new Error("MARKETING_JOURNEY_NOT_FOUND");
  if (journey.status !== "ACTIVE") throw new Error("MARKETING_JOURNEY_NOT_ACTIVE");

  const timeBudgetMs = options.timeBudgetMs ?? 20_000;
  const startedAt = Date.now();
  const audience = await journeyAudience(user, journey.targetModule, journey.audienceType, journey.audienceConfig);
  const journeyPriority = Number(journey.priority ?? 0);
  let enrolled = 0;
  let skipped = 0;
  let afterId: string | null = options.resume ? enrollmentCursor(journey) : null;
  let complete = false;
  const outOfTime = () => Date.now() - startedAt > timeBudgetMs;
  while (!complete) {
    const page = await journeyAudienceBatch(user, audience, afterId, ENROLL_PAGE);
    const existing = page.ids.length ? new Set((await query<{ recordId: string }>(
      `select "recordId" from "MarketingJourneyEnrollment" where "tenantId" = $1 and "journeyId" = $2 and "recordType" = $3 and "recordId" = any($4::text[])`,
      [user.tenantId, journeyId, journey.targetModule, page.ids],
    )).map((row) => row.recordId)) : new Set<string>();
    skipped += existing.size;
    const fresh = page.ids.filter((id) => !existing.has(id));

    let stopped = false;
    for (let from = 0; from < fresh.length && !stopped; from += ENROLL_BATCH) {
      const chunk = fresh.slice(from, from + ENROLL_BATCH);
      const broughtIn = options.byItself ? await aiOriginsAround(user.tenantId, journey.targetModule, chunk) : undefined;
      const enteredBy = options.byItself ? await entryOriginsAround(user.tenantId, journey.targetModule, chunk) : undefined;
      const elsewhere = await recordsInOtherJourneys(user, journeyId, journey.targetModule, chunk);
      // The INSERT's own ON CONFLICT DO NOTHING is the real, atomic dedup gate -- the bulk
      // check above only saves work. Two concurrent callers (the continuous-enrollment worker
      // and a manual "Enroll Audience Now" click) could both pass it before either write
      // commits, then both call enrollRecordsInAutomation (which has no idempotency of its own
      // and runs real side effects like sending email) for the same records. Only records this
      // call actually wins the insert race for are passed on.
      for (let at = 0; at < chunk.length && !stopped; at += START_GROUP) {
        const group = chunk.slice(at, at + START_GROUP);
        const now = new Date().toISOString();
        const newIds: string[] = [];
        for (const recordId of group) {
          if (elsewhere.has(recordId) && !(await resolveJourneyEnrollmentCollision(user, journeyId, journeyPriority, journey.targetModule, recordId))) { skipped += 1; continue; }
          const inserted = await queryOne<{ id: string }>(
            `insert into "MarketingJourneyEnrollment" (id, "tenantId", "journeyId", "recordType", "recordId", status, "enrolledAt")
             values ($1, $2, $3, $4, $5, 'ACTIVE', $6)
             on conflict ("journeyId", "recordType", "recordId") do nothing
             returning id`,
            [randomUUID(), user.tenantId, journeyId, journey.targetModule, recordId, now],
          );
          if (inserted) newIds.push(recordId);
          else skipped += 1;
        }
        if (newIds.length) {
          try {
            await startJourneySteps(user, journey, newIds, broughtIn, enteredBy);
          } catch (error) {
            // The steps couldn't start: whoever got none leaves again, so the next run takes them.
            await execute(
              `delete from "MarketingJourneyEnrollment" e where ${NEVER_STARTED_SQL} and e."recordId" = any($3::text[])`,
              [user.tenantId, journeyId, newIds],
            );
            throw error;
          }
          enrolled += newIds.length;
        }
        afterId = group[group.length - 1];
        stopped = from + at + START_GROUP < fresh.length && outOfTime();
      }
    }
    if (stopped) break;
    if (!page.lastId) complete = true;
    else {
      afterId = page.lastId;
      if (outOfTime()) break;
    }
  }

  // Not finished: the worker carries on as this person, from this record. Finished: nothing pending.
  await execute(
    `update "MarketingJourney" set "enrollmentPending" = $3 where "tenantId" = $1 and id = $2`,
    [user.tenantId, journeyId, complete ? null : { by: user.id, since: new Date().toISOString(), afterId, journeyVersion: journeyVersion(journey) }],
  );
  return { enrolled, skipped, complete };
}

export async function listEnrollmentsForJourney(user: TenantUser, journeyId: string) {
  if (!user.tenantId) return [];
  await assertTenantModule(user, "JOURNEY_ORCHESTRATION");
  return query<any>(
    `select id, "recordType", "recordId", status, "enrolledAt", "exitedAt", "exitReason"
     from "MarketingJourneyEnrollment" where "tenantId" = $1 and "journeyId" = $2 order by "enrolledAt" desc`,
    [user.tenantId, journeyId],
  );
}

export async function markEnrollmentStatus(
  user: TenantUser,
  enrollmentId: string,
  status: "EXITED" | "CONVERTED" | "UNSUBSCRIBED",
  exitReason?: string | null
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  const now = new Date().toISOString();
  const enrollment = await queryOne<any>(
    `update "MarketingJourneyEnrollment"
     set status = $1, "exitedAt" = $2, "exitReason" = $3
     where "tenantId" = $4 and id = $5
     returning id, "journeyId", "recordType", "recordId", status, "enrolledAt", "exitedAt", "exitReason"`,
    [status, now, exitReason ?? null, user.tenantId, enrollmentId],
  );
  if (enrollment) await cancelPendingJourneyStepsForRecord(user.tenantId, [enrollment.journeyId], enrollment.recordType, enrollment.recordId);
  return enrollment;
}

// --- Attribution ---

export async function recordAttributionTouch(
  user: TenantUser,
  input: {
    recordType: JourneyModule;
    recordId: string;
    source?: string | null;
    medium?: string | null;
    campaign?: string | null;
    channel: "FORM_SUBMISSION" | "WEBSITE_VISIT" | "JOURNEY_ENROLLMENT" | "MANUAL" | "COMMUNICATION_CLICK" | "OTHER";
    touchType?: "TOUCH" | "CONVERSION";
    journeyId?: string | null;
    metadata?: Record<string, unknown>;
  }
) {
  if (!user.tenantId) return null;
  return queryOne<any>(
    `insert into "MarketingAttributionTouch"
      (id, "tenantId", "recordType", "recordId", source, medium, campaign, channel, "touchType", "journeyId", metadata, "occurredAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     returning id`,
    [
      randomUUID(), user.tenantId, input.recordType, input.recordId, input.source ?? null, input.medium ?? null,
      input.campaign ?? null, input.channel, input.touchType ?? "TOUCH", input.journeyId ?? null, input.metadata ?? {},
      new Date().toISOString(),
    ],
  );
}

export type MarketingTouch = { id: string; source: string | null; medium: string | null; campaign: string | null; channel: string; touchType: "TOUCH" | "CONVERSION"; journeyName: string | null; campaignName: string | null; formName?: string | null; first?: boolean; occurredAt: string };

// The newest 50 forms, website visits, journeys and message clicks of a record. The caller checks that
// the person can open it. Nothing for someone who can't see where leads come from.
export async function listAttributionTouchesForRecord(user: TenantUser, recordType: JourneyModule, recordId: string) {
  if (!user.tenantId || isFieldHidden(user as any, "leads", "source")) return [];
  return query<MarketingTouch>(
    `select t.id, t.source, t.medium, t.campaign, case when t.metadata ? 'sourceId' then 'LEAD_SOURCE' else t.channel end as channel, t."touchType", j.name as "journeyName", c.name as "campaignName", f.name as "formName", t."occurredAt",
            not exists (select 1 from "MarketingAttributionTouch" o where o."tenantId" = t."tenantId" and o."recordType" = t."recordType" and o."recordId" = t."recordId" and (o."occurredAt", o.id) < (t."occurredAt", t.id)) as first
     from "MarketingAttributionTouch" t
     left join "MarketingJourney" j on j.id = t."journeyId" and j."tenantId" = t."tenantId"
     left join "MarketingCampaign" c on c.id = t."campaignId" and c."tenantId" = t."tenantId"
     left join "Form" f on t.channel = 'FORM_SUBMISSION' and f.id::text = t.metadata ->> 'formId' and f."tenantId" = t."tenantId"
     where t."tenantId" = $1 and t."recordType" = $2 and t."recordId" = $3
     order by t."occurredAt" desc, t.id desc limit 50`,
    [user.tenantId, recordType, recordId],
  );
}

export type AttributionModel =
  | "FIRST_TOUCH"
  | "LAST_TOUCH"
  | "LINEAR"
  | "U_SHAPED"
  | "W_SHAPED"
  | "TIME_DECAY"
  | "CAMPAIGN_SOURCE_OVERRIDE"
  | "CUSTOM_WEIGHTED";

// Fractional per-touch credit weights (summing to 1) for a single converting record's
// ordered TOUCH-type touches. `touches[n-1]` is the touch immediately preceding conversion.
function computeAttributionWeights(model: AttributionModel, touches: any[], customWeights?: Record<string, number>): number[] {
  const n = touches.length;
  if (n === 0) return [];
  if (n === 1) return [1];

  switch (model) {
    case "LAST_TOUCH": {
      const weights = new Array(n).fill(0);
      weights[n - 1] = 1;
      return weights;
    }
    case "LINEAR":
    case "CAMPAIGN_SOURCE_OVERRIDE":
      return new Array(n).fill(1 / n);
    case "U_SHAPED": {
      if (n === 2) return [0.5, 0.5];
      const middleShare = n > 2 ? 0.2 / (n - 2) : 0;
      const weights = new Array(n).fill(middleShare);
      weights[0] = 0.4;
      weights[n - 1] = 0.4;
      return weights;
    }
    case "W_SHAPED": {
      if (n === 2) return [0.5, 0.5];
      if (n === 3) return [1 / 3, 1 / 3, 1 / 3];
      // No "lead created"/"opportunity created" milestone markers exist on a touch record,
      // so the middle milestone is approximated as the touch nearest the midpoint in
      // sequence -- a documented scope simplification, not a true 3-milestone W-shape.
      const midIndex = Math.floor(n / 2);
      const otherMiddleCount = n - 3;
      const otherShare = otherMiddleCount > 0 ? 0.1 / otherMiddleCount : 0;
      const weights = new Array(n).fill(otherShare);
      weights[0] = 0.3;
      weights[n - 1] = 0.3;
      weights[midIndex] += 0.3;
      return weights;
    }
    case "TIME_DECAY": {
      const halfLifeMs = 7 * 24 * 60 * 60 * 1000;
      const anchor = new Date(touches[n - 1].occurredAt).getTime();
      const raw = touches.map((touch) => Math.pow(2, -(anchor - new Date(touch.occurredAt).getTime()) / halfLifeMs));
      const sum = raw.reduce((a, b) => a + b, 0) || 1;
      return raw.map((value) => value / sum);
    }
    case "CUSTOM_WEIGHTED": {
      const raw = touches.map((touch) => Math.max(0, Number(customWeights?.[touch.channel] ?? 1)));
      const sum = raw.reduce((a, b) => a + b, 0);
      return sum > 0 ? raw.map((value) => value / sum) : new Array(n).fill(1 / n);
    }
    case "FIRST_TOUCH":
    default: {
      const weights = new Array(n).fill(0);
      weights[0] = 1;
      return weights;
    }
  }
}

// Attribution (item 13): FIRST_TOUCH/LAST_TOUCH give a converting record's earliest/latest
// touch full credit; the remaining 6 models split fractional credit across all of a record's
// touches per computeAttributionWeights. `credit` (fractional, summed across records) is the
// real output of the weighted models -- `conversions` (count of converting records that
// touched a given source at all) is kept alongside it for backward compatibility with the
// original FIRST_TOUCH/LAST_TOUCH-only shape.
export async function getAttributionSummaryForTenant(
  user: TenantUser,
  model: AttributionModel = "FIRST_TOUCH",
  customWeights?: Record<string, number>
) {
  if (!user.tenantId) return { model, bySource: [] as Array<{ source: string; conversions: number; credit: number }> };
  const touches = await query<any>(
    `select "recordType", "recordId", source, campaign, channel, "touchType", "occurredAt"
     from "MarketingAttributionTouch" where "tenantId" = $1 order by "occurredAt" asc`,
    [user.tenantId],
  );

  const byRecord = new Map<string, any[]>();
  for (const touch of touches) {
    const key = `${touch.recordType}:${touch.recordId}`;
    const list = byRecord.get(key) ?? [];
    list.push(touch);
    byRecord.set(key, list);
  }

  const sourceCredit = new Map<string, number>();
  const sourceConversions = new Map<string, number>();
  for (const [, recordTouches] of byRecord) {
    const hasConversion = recordTouches.some((touch) => touch.touchType === "CONVERSION");
    if (!hasConversion) continue;
    const touchOnly = recordTouches.filter((touch) => touch.touchType === "TOUCH" && (touch.source || touch.campaign));
    if (!touchOnly.length) continue;

    const groupKeys = touchOnly.map((touch) => (model === "CAMPAIGN_SOURCE_OVERRIDE" ? touch.campaign || touch.source : touch.source) as string);
    const weights = computeAttributionWeights(model, touchOnly, customWeights);
    const creditedSources = new Set<string>();
    for (let i = 0; i < touchOnly.length; i++) {
      const weight = weights[i] ?? 0;
      if (weight <= 0) continue;
      const key = groupKeys[i];
      sourceCredit.set(key, (sourceCredit.get(key) ?? 0) + weight);
      creditedSources.add(key);
    }
    for (const key of creditedSources) sourceConversions.set(key, (sourceConversions.get(key) ?? 0) + 1);
  }

  return {
    model,
    bySource: [...sourceCredit.entries()]
      .map(([source, credit]) => ({ source, conversions: sourceConversions.get(source) ?? 0, credit: Math.round(credit * 10000) / 10000 }))
      .sort((a, b) => b.credit - a.credit),
  };
}

// --- Attribution explorer (gap checklist Module 17, item 13's "attribution explorer") ---
// `getAttributionSummaryForTenant` above computes the correct per-model credit split but
// returns only a flat per-source credit/conversion table -- no ROI, no assisted-conversion
// flag, no ordered touch-path, no revenue. This adds those on top of the same weighting core.
export async function getAttributionExplorerForTenant(
  user: TenantUser,
  model: AttributionModel = "LINEAR",
  customWeights?: Record<string, number>,
  limit = 200,
) {
  const empty = {
    model,
    generatedAt: new Date().toISOString(),
    bySource: [] as Array<{ source: string; conversions: number; credit: number; revenue: number }>,
    byJourney: [] as Array<{ journeyId: string; revenue: number; costBasis: number | null; roi: number | null }>,
    byPartner: [] as Array<{ partner: string; conversions: number; revenue: number }>,
    assistedConversions: 0,
    totalConversions: 0,
    totalRevenue: 0,
    touchPaths: [] as Array<{
      recordType: string;
      recordId: string;
      isAssisted: boolean;
      revenue: number;
      partner: string | null;
      touches: Array<{ source: string | null; campaign: string | null; channel: string; journeyId: string | null; occurredAt: string }>;
    }>,
  };
  if (!user.tenantId) return empty;

  const touches = await query<any>(
    `select "recordType", "recordId", source, campaign, channel, "touchType", "journeyId", "occurredAt"
     from "MarketingAttributionTouch" where "tenantId" = $1 order by "occurredAt" asc`,
    [user.tenantId],
  );
  const byRecord = new Map<string, any[]>();
  for (const touch of touches) {
    const key = `${touch.recordType}:${touch.recordId}`;
    const list = byRecord.get(key) ?? [];
    list.push(touch);
    byRecord.set(key, list);
  }

  // Revenue join: only OPPORTUNITY-type touches carry a real $ figure (won-deal amount, via
  // its stage's isWon flag -- Opportunity has no `status` column). LEAD-type touches have no
  // revenue of their own in this schema; their credit/conversion counts are still included,
  // just with revenue = 0 -- a documented scope simplification, not a missing join.
  const opportunityIds = [...byRecord.keys()]
    .filter((key) => key.startsWith("OPPORTUNITY:"))
    .map((key) => key.split(":")[1]);
  const opportunities = opportunityIds.length
    ? await query<any>(
        `select o.id, o.amount, s."isWon" from "Opportunity" o
         join "StageDefinition" s on s.id = o."stageId"
         where o."tenantId" = $1 and o.id = any($2::text[])`,
        [user.tenantId, opportunityIds],
      )
    : [];
  const revenueByOpportunity = new Map(opportunities.map((o: any) => [o.id, o.isWon ? Number(o.amount ?? 0) : 0]));

  // Gap checklist Module 17, item 7 ("attribution explorer" -- "partner touch paths"). There is
  // no touch-level partner attribute (a touch only ever carries source/campaign/channel) --
  // partner is a whole-RECORD fact, resolved the same way the funnel explorer's PARTNER segment
  // dimension already does: via CommissionLedger (populated only once commission is actually
  // earned on a won deal). Every touch in a converting Opportunity's path gets labeled with that
  // SAME resolved partner, and partner credit below is a plain per-record rollup (one partner
  // per record, not a multi-touch weighted split) -- the chosen attribution model still governs
  // source/campaign credit, but doesn't apply to partner since there's only ever one partner to
  // credit, never several to split between. LEAD-type touches have no partner at all, same as
  // they have no revenue -- partner association only exists at the Opportunity level.
  const partnerNameByOpportunityId = new Map<string, string>();
  if (opportunityIds.length) {
    for (let index = 0; index < opportunityIds.length; index += 100) {
      const chunk = opportunityIds.slice(index, index + 100);
      const partnerRows = await query<{ opportunityId: string; partnerName: string }>(
        `select cl."opportunityId", coalesce(pp."legalBusinessName", u.name, u.email, cl."partnerId") as "partnerName"
         from (
           select distinct on ("opportunityId") "opportunityId", "partnerId"
           from "CommissionLedger"
           where "tenantId" = $1 and "opportunityId" = any($2::text[])
           order by "opportunityId", "createdAt" desc
         ) cl
         left join "User" u on u.id = cl."partnerId"
         left join "PartnerProfile" pp on pp."userId" = cl."partnerId"`,
        [user.tenantId, chunk],
      );
      for (const row of partnerRows) partnerNameByOpportunityId.set(row.opportunityId, row.partnerName);
    }
  }

  // Journey-level cost join for ROI -- `journeyId` is the one real FK a touch carries (recorded
  // by enrollAudienceIntoJourney's own attribution-touch call); touches have no channel field
  // of the EMAIL/WHATSAPP/SMS kind MarketingCostEntry's CHANNEL scope uses, so that scope can't
  // be joined here at all -- only JOURNEY-scoped cost entries have a valid join key.
  const costRows = await query<any>(
    `select "scopeId", "costType", amount from "MarketingCostEntry" where "tenantId" = $1 and "scopeType" = 'JOURNEY'`,
    [user.tenantId],
  );
  const costByJourney = new Map<string, { actual: number; planned: number }>();
  for (const row of costRows) {
    const bucket = costByJourney.get(row.scopeId) ?? { actual: 0, planned: 0 };
    if (row.costType === "ACTUAL_SPEND") bucket.actual += Number(row.amount);
    if (row.costType === "PLANNED_BUDGET") bucket.planned += Number(row.amount);
    costByJourney.set(row.scopeId, bucket);
  }

  const sourceCredit = new Map<string, number>();
  const sourceConversions = new Map<string, number>();
  const sourceRevenue = new Map<string, number>();
  const journeyRevenue = new Map<string, number>();
  const partnerConversions = new Map<string, number>();
  const partnerRevenue = new Map<string, number>();
  const touchPaths: typeof empty.touchPaths = [];
  let assistedConversions = 0;
  let totalConversions = 0;
  let totalRevenue = 0;

  for (const [key, recordTouches] of byRecord) {
    const hasConversion = recordTouches.some((touch) => touch.touchType === "CONVERSION");
    if (!hasConversion) continue;
    const touchOnly = recordTouches.filter((touch) => touch.touchType === "TOUCH" && (touch.source || touch.campaign));
    if (!touchOnly.length) continue;

    const [recordType, recordId] = key.split(":");
    const revenue = recordType === "OPPORTUNITY" ? revenueByOpportunity.get(recordId) ?? 0 : 0;
    const isAssisted = touchOnly.length > 1;
    const partner = recordType === "OPPORTUNITY" ? partnerNameByOpportunityId.get(recordId) ?? "No Partner" : null;

    totalConversions += 1;
    totalRevenue = addMoney(totalRevenue, revenue);
    if (isAssisted) assistedConversions += 1;
    if (partner) {
      partnerConversions.set(partner, (partnerConversions.get(partner) ?? 0) + 1);
      partnerRevenue.set(partner, addMoney(partnerRevenue.get(partner) ?? 0, revenue));
    }

    const groupKeys = touchOnly.map((touch) => (model === "CAMPAIGN_SOURCE_OVERRIDE" ? touch.campaign || touch.source : touch.source) as string);
    const weights = computeAttributionWeights(model, touchOnly, customWeights);
    const creditedSources = new Set<string>();
    for (let i = 0; i < touchOnly.length; i++) {
      const weight = weights[i] ?? 0;
      if (weight <= 0) continue;
      const sourceKey = groupKeys[i];
      sourceCredit.set(sourceKey, (sourceCredit.get(sourceKey) ?? 0) + weight);
      sourceRevenue.set(sourceKey, (sourceRevenue.get(sourceKey) ?? 0) + weight * revenue);
      creditedSources.add(sourceKey);
      const journeyKey = touchOnly[i].journeyId;
      if (journeyKey) journeyRevenue.set(journeyKey, (journeyRevenue.get(journeyKey) ?? 0) + weight * revenue);
    }
    for (const sourceKey of creditedSources) sourceConversions.set(sourceKey, (sourceConversions.get(sourceKey) ?? 0) + 1);

    if (touchPaths.length < limit) {
      touchPaths.push({
        recordType,
        recordId,
        isAssisted,
        revenue,
        partner,
        touches: touchOnly.map((touch) => ({
          source: touch.source,
          campaign: touch.campaign,
          channel: touch.channel,
          journeyId: touch.journeyId,
          occurredAt: touch.occurredAt,
        })),
      });
    }
  }

  return {
    model,
    generatedAt: new Date().toISOString(),
    bySource: [...sourceCredit.entries()]
      .map(([source, credit]) => ({
        source,
        conversions: sourceConversions.get(source) ?? 0,
        credit: Math.round(credit * 10000) / 10000,
        revenue: Math.round((sourceRevenue.get(source) ?? 0) * 100) / 100,
      }))
      .sort((a, b) => b.revenue - a.revenue || b.credit - a.credit),
    byJourney: [...journeyRevenue.entries()].map(([journeyId, revenue]) => {
      const cost = costByJourney.get(journeyId);
      const costBasis = cost ? (cost.actual > 0 ? cost.actual : cost.planned) : null;
      return {
        journeyId,
        revenue: Math.round(revenue * 100) / 100,
        costBasis: costBasis || null,
        roi: costBasis && costBasis > 0 ? Math.round(((revenue - costBasis) / costBasis) * 10000) / 10000 : null,
      };
    }),
    byPartner: [...partnerConversions.entries()]
      .map(([partner, conversions]) => ({
        partner,
        conversions,
        revenue: Math.round((partnerRevenue.get(partner) ?? 0) * 100) / 100,
      }))
      .sort((a, b) => b.revenue - a.revenue || b.conversions - a.conversions),
    assistedConversions,
    totalConversions,
    totalRevenue: Math.round(totalRevenue * 100) / 100,
    touchPaths,
  };
}

// --- Preference center ---

export async function getPreferencesForRecord(user: TenantUser, recordType: JourneyModule, recordId: string) {
  if (!user.tenantId) return [];
  return query<any>(
    `select id, topic, "isOptedIn", source, "updatedAt" from "MarketingPreference" where "tenantId" = $1 and "recordType" = $2 and "recordId" = $3`,
    [user.tenantId, recordType, recordId],
  );
}

export async function setPreferenceForRecord(
  tenantId: string,
  recordType: JourneyModule,
  recordId: string,
  topic: string,
  isOptedIn: boolean,
  source?: string | null
) {
  const now = new Date().toISOString();
  const existing = await queryOne<any>(
    `select id from "MarketingPreference" where "tenantId" = $1 and "recordType" = $2 and "recordId" = $3 and topic = $4 limit 1`,
    [tenantId, recordType, recordId, topic],
  );
  if (existing) {
    return queryOne<any>(
      `update "MarketingPreference" set "isOptedIn" = $1, source = $2, "updatedAt" = $3 where id = $4 returning id, topic, "isOptedIn"`,
      [isOptedIn, source ?? null, now, existing.id],
    );
  }
  return queryOne<any>(
    `insert into "MarketingPreference" (id, "tenantId", "recordType", "recordId", topic, "isOptedIn", source, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
     returning id, topic, "isOptedIn"`,
    [randomUUID(), tenantId, recordType, recordId, topic, isOptedIn, source ?? null, now],
  );
}

// --- Scheduled worker refresh (continuous-enrollment journeys only) ---

// --- Simulation (item 18) ---
// Audience-sampled TEST-mode execution: runs the journey's real workflow (via the same
// executeAutomationWorkflow used by the existing single-record dry-run, which skips action
// nodes in TEST mode) against a sample of the real resolved audience, plus consent/suppression
// explanation, a best-effort token-availability preview, and cross-journey overlap detection.
// Compute-and-return only -- nothing here is persisted.
export async function simulateJourneyAudience(user: TenantUser, journeyId: string, options: { sampleSize?: number } = {}) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "JOURNEY_ORCHESTRATION", { isPlatformAdmin: user.isPlatformAdmin });
  const journey = await getJourneyForTenant(user, journeyId);
  if (!journey) throw new Error("MARKETING_JOURNEY_NOT_FOUND");
  const automation = await getAutomationForTenant(user, journey.automationId);
  if (!automation) throw new Error("MARKETING_JOURNEY_AUTOMATION_NOT_FOUND");

  const sampleSize = Math.min(Math.max(1, Number(options.sampleSize ?? 20)), 100);
  const { total, recordIds: sample } = await resolveJourneyAudienceRecordIds(
    user,
    journey.targetModule,
    journey.audienceType,
    journey.audienceConfig,
    sampleSize
  );
  // Ids typed into the journey, or a colleague's list, can be records this person can't open: they count, and nothing is told about them.
  const open = await openRecordIds(user as LinkReader, journey.targetModule === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD", sample);
  const recordIds = sample.filter((id) => open.has(id));

  const workflow = (automation.workflow ?? {}) as { nodes?: any[] };
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const stepType = (node: any) => node?.data?.type ?? node?.type;
  const sendNodes = nodes.filter((node: any) => stepType(node) === "send_email");
  const channelsUsed = [...new Set([
    ...sendNodes.map((node: any) => String((node.data ?? node).channel ?? "EMAIL").toUpperCase()),
    ...(nodes.some((node: any) => stepType(node) === WHATSAPP_STEP) ? ["WHATSAPP"] : []),
  ])];
  const templateText = sendNodes
    .map((node: any) => `${(node.data ?? node).subject ?? ""}\n${(node.data ?? node).message ?? (node.data ?? node).body ?? ""}`)
    .join("\n");
  const templateTokens = [...new Set([...templateText.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)].map((match) => match[1]))];

  const results: Array<{
    recordId: string;
    log: unknown;
    blocked: Array<{ channel: string; reason: string }>;
    missingTokens: string[];
    overlappingJourneyIds: string[];
  }> = [];
  let blockedCount = 0;
  let overlapCount = 0;

  for (const recordId of recordIds) {
    const record = await loadAutomationTestRecord(user, journey.targetModule, recordId);
    const log = await executeAutomationWorkflow(user, automation, journey.targetModule, recordId, record, "TEST");

    // An opportunity's phone and email are its lead's, read live whether or not this person can open the lead (owner decision, 27 Dec 2026).
    const leadId = (record as any).leadId;
    const person: any = journey.targetModule !== "OPPORTUNITY" ? record : leadId
      ? await queryOne<any>(`select email, phone, "doNotEmail", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 and id = $2`, [user.tenantId, leadId])
      : null;
    const blocked: Array<{ channel: string; reason: string }> = [];
    for (const channel of channelsUsed) {
      const recipient = String((channel === "EMAIL" ? person?.email : person?.phone) ?? "");
      if (!recipient) {
        blocked.push({ channel, reason: "NO_RECIPIENT" });
        continue;
      }
      if (person[channel === "EMAIL" ? "doNotEmail" : channel === "WHATSAPP" ? "doNotWhatsapp" : "doNotSms"] === true) blocked.push({ channel, reason: "DO_NOT_CONTACT" });
      else if (await isSuppressed(user.tenantId, channel as any, recipient)) blocked.push({ channel, reason: "SUPPRESSED" });
      else if (await isOptedOut(user.tenantId, channel as any, journey.targetModule, recordId)) blocked.push({ channel, reason: "OPTED_OUT" });
    }
    if (blocked.length) blockedCount += 1;

    // Best-effort: `token` may be a bare field name or a `module.field` path -- this checks
    // both against the loaded record, not a real template-context resolver.
    const missingTokens = templateTokens.filter((token) => {
      const field = token.includes(".") ? token.split(".").slice(1).join(".") : token;
      const value = (record as any)[field];
      return value === undefined || value === null || value === "";
    });

    const overlapping = await query<any>(
      `select "journeyId" from "MarketingJourneyEnrollment"
       where "tenantId" = $1 and "recordType" = $2 and "recordId" = $3 and status = 'ACTIVE' and "journeyId" <> $4`,
      [user.tenantId, journey.targetModule, recordId, journeyId],
    );
    if (overlapping.length) overlapCount += 1;

    results.push({ recordId, log: hideContactsInValue(user as any, log), blocked, missingTokens, overlappingJourneyIds: overlapping.map((row: any) => row.journeyId) });
  }

  return {
    journeyId,
    audienceTotal: total,
    sampled: recordIds.length,
    notOpen: sample.length - recordIds.length,
    channelsUsed,
    summary: { blocked: blockedCount, overlapping: overlapCount },
    results,
  };
}

// --- Operational monitoring (item 19) ---
// AutomationQueue is the real wait-step/retry queue the worker drains (processDueAutomationJobs
// in automations-postgres.ts) -- "stuck" here means a PENDING row overdue by more than 24h.
// Delivery stats are scoped to sends for records currently enrolled in this journey via a join
// on MarketingJourneyEnrollment (a documented approximation: a record enrolled in more than one
// AUTOMATION-sourced flow at once would have its unrelated sends counted too).
export async function getJourneyHealthForTenant(user: TenantUser, journeyId: string) {
  if (!user.tenantId) return null;
  const journey = await getJourneyForTenant(user, journeyId);
  if (!journey) return null;

  const enrollmentCounts = await query<{ status: string; count: number }>(
    `select status, count(*)::int as count from "MarketingJourneyEnrollment" where "tenantId" = $1 and "journeyId" = $2 group by status`,
    [user.tenantId, journeyId],
  );

  const stuckThreshold = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const queueStats = await queryOne<{ pending: number; stuck: number; failed: number }>(
    `select
       count(*) filter (where status = 'PENDING')::int as pending,
       count(*) filter (where status = 'PENDING' and "runAt" < $1)::int as stuck,
       count(*) filter (where status = 'FAILED')::int as failed
     from "AutomationQueue"
     where "tenantId" = $2 and "automationId" = $3`,
    [stuckThreshold, user.tenantId, journey.automationId],
  );

  const outboxStats = await queryOne<{ sent: number; failed: number; suppressed: number }>(
    `select
       count(*) filter (where o.status = 'SENT')::int as sent,
       count(*) filter (where o.status = 'FAILED')::int as failed,
       count(*) filter (where o.status = 'SUPPRESSED')::int as suppressed
     from "CommunicationOutbox" o
     join "MarketingJourneyEnrollment" e
       on e."tenantId" = o."tenantId" and e."recordType" = o."entityType" and e."recordId" = o."entityId"
     where o."tenantId" = $1 and o."sourceType" = 'AUTOMATION' and e."journeyId" = $2`,
    [user.tenantId, journeyId],
  );

  const stuck = Number(queueStats?.stuck ?? 0);
  const failedJobs = Number(queueStats?.failed ?? 0);
  const failedSends = Number(outboxStats?.failed ?? 0);
  const totalSends = Number(outboxStats?.sent ?? 0) + failedSends + Number(outboxStats?.suppressed ?? 0);
  const failureRate = totalSends > 0 ? failedSends / totalSends : 0;

  let status: "HEALTHY" | "DEGRADED" | "AT_RISK" = "HEALTHY";
  if (stuck > 0 || failedJobs > 0 || failureRate >= 0.2) status = "AT_RISK";
  else if (failedSends > 0) status = "DEGRADED";

  return {
    journeyId,
    name: journey.name,
    status,
    enrollment: { byStatus: Object.fromEntries(enrollmentCounts.map((row) => [row.status, Number(row.count)])) },
    automationQueue: { pending: Number(queueStats?.pending ?? 0), stuck, failed: failedJobs },
    delivery: { sent: Number(outboxStats?.sent ?? 0), failed: failedSends, suppressed: Number(outboxStats?.suppressed ?? 0) },
    neverStarted: (await neverStartedByJourney(user.tenantId, [journeyId])).get(journeyId) ?? 0,
  };
}

export async function listJourneyHealthForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  await assertTenantModule(user, "JOURNEY_ORCHESTRATION");
  const journeys = await query<{ id: string }>(`select id from "MarketingJourney" where "tenantId" = $1 and status = 'ACTIVE'`, [user.tenantId]);
  const results = [];
  for (const row of journeys) {
    const health = await getJourneyHealthForTenant(user, row.id);
    if (health) results.push(health);
  }
  return results;
}

// --- RBAC (item 20) ---
// `role.permissions.modules` is genuinely fetched and attached to every authenticated user
// object (requireCurrentUser/requireTenantAdmin -> getCurrentUserById), just never checked by
// any route before this -- so this reads already-available data rather than needing new
// plumbing. "view"/"export" only need read; "create"/"edit" need their own level (or `manage`);
// approve/launch/pause/overrideSuppression are governance-weight actions gated on `manage`
// specifically, which PermissionMatrix (src/components/roles/permission-matrix.tsx) previously
// never even rendered as a checkbox despite being a valid PermissionAction.
export type JourneyPermissionAction = "view" | "create" | "edit" | "approve" | "launch" | "pause" | "export" | "overrideSuppression";

export function assertJourneyPermission(user: TenantUser, action: JourneyPermissionAction) {
  if (user.isPlatformAdmin || user.isTenantAdmin) return;
  const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
  const journeys = permissions?.modules?.journeys;
  if (journeys === "full") return;
  if (journeys && typeof journeys === "object") {
    if ((action === "view" || action === "export") && (journeys.read || journeys.manage)) return;
    if (action === "create" && (journeys.create || journeys.manage)) return;
    if (action === "edit" && (journeys.update || journeys.manage)) return;
    if (["approve", "launch", "pause", "overrideSuppression"].includes(action) && journeys.manage) return;
  }
  throw new Error("FORBIDDEN");
}

// Launching, resuming or restoring a journey switches on or changes the workflow its automation
// runs on every enrolled record, so it needs a workspace admin or a role with Marketing Journeys
// at Full (or Manage). Plain Edit or write access is not enough.
export function canLaunchJourneys(user: TenantUser) {
  if (user.isPlatformAdmin || user.isTenantAdmin) return true;
  const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
  const journeys = permissions?.modules?.journeys;
  if (journeys === "full") return true;
  return Boolean(journeys && typeof journeys === "object" && journeys.manage);
}

export function assertCanLaunchJourneys(user: TenantUser) {
  if (!canLaunchJourneys(user)) throw new Error("JOURNEY_LAUNCH_FORBIDDEN");
}

// Cross-tenant worker job: notifies each AT_RISK journey's creator, matching the alerting
// pattern already used for stale unassigned cases (alertStaleUnassignedCases).
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked, cross-tenant by its own comment.
// Told once a week per journey: one failed step keeps a journey at risk, and it used to be told every
// minute. A different part of the journeys comes first on each run, and one that can't be checked (its
// workspace switched journeys off, say) doesn't end the run for the others (BE-16).
export async function alertDegradedJourneys(limit = 200) {
  const journeys = await queryAsSystem<any>(
    `select j.id, j."tenantId", j.name, j."createdBy" from "MarketingJourney" j join "Tenant" t on t.id = j."tenantId" and t.status = 'ACTIVE'
     where j.status = 'ACTIVE' and j."createdBy" is not null order by md5(j.id || $2) limit $1`, [limit, new Date().toISOString()]);
  let alerted = 0;
  for (const journey of journeys) {
    await runWithTenantContext({ tenantId: journey.tenantId, userId: null, roleId: null }, async () => {
      if (await toldRecently({ userId: journey.createdBy, type: "JOURNEY_AT_RISK", key: "entityId", id: journey.id, hours: 7 * 24 })) return;
      const health = await getJourneyHealthForTenant({ id: "journey-health-worker", tenantId: journey.tenantId }, journey.id);
      if (health?.status !== "AT_RISK") return;
      await createUserNotification({
        tenantId: journey.tenantId,
        userId: journey.createdBy,
        title: "Marketing journey needs attention",
        message: `Some steps of the journey "${journey.name}" failed or are stuck, or many of its messages weren't delivered. Open the journey to see what happened.`,
        data: { event: "JOURNEY_AT_RISK", entityType: "MARKETING_JOURNEY", entityId: journey.id },
        category: "MARKETING",
      });
      alerted += 1;
    }).catch(() => undefined);
  }
  return { checked: journeys.length, alerted };
}

// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers active
// continuous-enrollment journeys across every tenant at once.
// Continuous journeys refresh their enrolment as the person who switched them on last (before 0216:
// who made them); an "Enroll audience now" that ran out of time (enrollmentPending) is finished as
// the person who started it. Never as a made-up user: the rows this writes must name a real one.
export async function processDueJourneyEnrollmentRefresh() {
  const journeys = await queryAsSystem<any>(
    `select ${JOURNEY_COLUMNS} from "MarketingJourney" where status = 'ACTIVE' and ("continuousEnrollment" = true or "enrollmentPending" is not null)
       and "tenantId" in (select id from "Tenant" where status = 'ACTIVE')`,
    [],
  );
  let processed = 0;
  let failed = 0;
  for (const journey of journeys) {
    try {
      const actor = await journeyActor(journey);
      if (!actor) {
        await tellJourneyStopped(journey, "The person who switched it on no longer has an active account. Pause the journey and activate it again, and it goes on in your name.");
        continue;
      }
      await runWithTenantContext({ tenantId: journey.tenantId, userId: actor.id, roleId: null }, () => enrollAudienceIntoJourney(actor, journey.id, { timeBudgetMs: 45_000, resume: true, byItself: journey.continuousEnrollment === true }));
      processed += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "JOURNEY_ENROLLMENT_FAILED", tenantId: journey.tenantId, journeyId: journey.id, error: redactForLog(message) }));
      await tellJourneyStopped(journey, "Its steps couldn't be started. It is tried again every minute; open the journey's workflow and its audience to see what is wrong.").catch(() => undefined);
    }
  }
  return { processed, failed };
}

async function journeyActor(journey: any): Promise<TenantUser | null> {
  for (const id of [journey.enrollmentPending?.by, journey.runsAs, journey.createdBy]) {
    const person: any = id ? await getActingUserById(String(id)) : null;
    if (person && person.tenantId === journey.tenantId && !person.deletedAt && (person.status ?? "ACTIVE") === "ACTIVE") return person;
  }
  return null;
}

// Once a week per journey, to its maker when they are still here and otherwise to the admins.
async function tellJourneyStopped(journey: any, why: string) {
  await runWithTenantContext({ tenantId: journey.tenantId, userId: null, roleId: null }, async () => {
    const people = await query<{ id: string }>(
      `select u.id from "User" u left join "Role" r on r.id = u."roleId"
       where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and (u.id = $2 or ${TENANT_ADMIN_ROLE_SQL}) limit 50`,
      [journey.tenantId, journey.createdBy],
    );
    const maker = people.filter((person) => person.id === journey.createdBy);
    for (const { id } of maker.length ? maker : people) {
      if (await toldRecently({ userId: id, type: "JOURNEY_NOT_ADDING", key: "entityId", id: journey.id, hours: 7 * 24 })) continue;
      await createUserNotification({
        tenantId: journey.tenantId, userId: id, category: "MARKETING", title: "A journey isn't adding new people",
        message: `The journey "${journey.name}" can't add new people. ${why}`,
        data: { event: "JOURNEY_NOT_ADDING", entityType: "MARKETING_JOURNEY", entityId: journey.id },
      });
    }
  });
}
