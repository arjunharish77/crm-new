import { randomUUID } from "crypto";
import { execute, query, queryOne, queryAsSystem } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { auditMetadataFor } from "@/lib/change-source";
import { withTransaction } from "@/lib/db/transaction";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { aiOriginOfRecord, readAiOrigin, withAiOrigin } from "@/lib/server/ai-origin";
import { entryOriginOfRecord, readEntryOrigin, withEntryOrigin } from "@/lib/server/entry-origin";
import { createUserNotification } from "@/lib/server/notifications";
import { getActiveTaskSlaPolicyForPriority } from "@/lib/repositories/task-sla-policies-postgres";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
import { loadAgentLimits } from "@/lib/server/agent-limits";
import { applyTaskScopeClause } from "@/lib/server/record-scope";
import { inTeamsSql, teamIdsOfUser } from "@/lib/server/team-lists";
import { formatTenantDateTime, getTenantTimeZone, getTenantTodayRange, withWorkspaceTimes } from "@/lib/server/date-format";
import { assertFilterGroupsSupported, buildGroupedFilterClause, normalizeFilterGroups, type FilterColumnEntry } from "@/lib/query-filters";
import { substituteUserTokens } from "@/lib/server/user-token-filters";
import { hideLeadInText, isFieldHidden, maskLinkedActivity, maskLinkedLead, maskLinkedOpportunity, restoreContactsInText, HIDDEN_NAME } from "@/lib/server/record-privacy";
import { freeTextFilters, mayBeHiddenNumber, searchableText } from "@/lib/server/list-filters";
import { withReadableNotes } from "@/lib/server/merged-fields";
import { CLOSED_TASK } from "@/lib/closed-links";
import { closeLinkedRecords, openTaskIds } from "@/lib/server/open-links";
import { canUseModule } from "@/lib/module-access";
import { buildWhere as activityWhere } from "@/lib/repositories/activities-postgres";

type TenantUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  recordScopeActorId?: string | null;
  role?: { permissions?: any } | string | null;
};

export type TaskInput = {
  title?: string;
  description?: string | null;
  status?: "OPEN" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
  priority?: "LOW" | "MEDIUM" | "HIGH" | "URGENT";
  ownerId?: string | null;
  leadId?: string | null;
  opportunityId?: string | null;
  activityId?: string | null;
  dueAt?: string | null;
  reminderAt?: string | null;
  metadata?: Record<string, unknown> | null;
  parentTaskId?: string | null;
  requireCompletionNote?: boolean;
  completionNote?: string | null;
  recurrenceRule?: RecurrenceRule | null;
  seriesId?: string | null;
  escalateAfterMinutes?: number | null;
  escalateToUserId?: string | null;
  queueId?: string | null;
};

export type RecurrenceRule = {
  frequency: "DAILY" | "WEEKLY" | "MONTHLY";
  // Whether the next occurrence's due date is computed from this occurrence's original due
  // date (a stable cadence, e.g. always Monday) or from the moment it's actually completed
  // (a rolling cadence, e.g. "3 days after I actually finish"). Defaults to DUE_DATE.
  anchor?: "DUE_DATE" | "COMPLETION_DATE";
  endDate?: string | null;
  occurrencesRemaining?: number | null;
};

type TaskFilters = {
  status?: string | null;
  priority?: string | null;
  ownerId?: string | null;
  leadId?: string | null;
  opportunityId?: string | null;
  activityId?: string | null;
  due?: "overdue" | "today" | "upcoming" | "completed" | null;
  // Open or in progress (the Tasks page's default "My open tasks" view).
  open?: boolean;
  // Title or description contains.
  q?: string | null;
  // Column sort for the Tasks list (whitelisted in TASK_SORTS); default is soonest due first.
  sort?: { id: string; desc: boolean } | null;
  // Smart Views (Section 8 #4): grouped conditions on TASK_FILTER_COLUMNS ("@me"/"@myteam"
  // allowed), and strict = refuse a condition that can't be applied instead of skipping it.
  groups?: unknown;
  strict?: boolean;
};

const TASK_FILTER_COLUMNS = new Map<string, FilterColumnEntry>([
  ["title", { column: "title", kind: "text" }],
  ["status", { column: "status", kind: "select" }],
  ["priority", { column: "priority", kind: "select" }],
  ["ownerId", { column: "ownerId", kind: "user" }],
  ["leadId", { column: "leadId", kind: "text" }],
  ["opportunityId", { column: "opportunityId", kind: "text" }],
  ["dueAt", { column: "dueAt", kind: "date" }],
  ["createdAt", { column: "createdAt", kind: "date" }],
]);

// Resolves "@me"/"@myteam" in the filter groups (a lookup, so done before the synchronous
// buildWhere) and refuses a condition the task columns can't apply (strict: one without a value too).
async function resolveTaskFilterGroups(user: TenantUser, filters: TaskFilters): Promise<TaskFilters> {
  if (filters.groups == null) return filters;
  const groups = await substituteUserTokens(normalizeFilterGroups(filters.groups) as any[], user);
  assertFilterGroupsSupported(groups, TASK_FILTER_COLUMNS, !!filters.strict);
  return { ...filters, groups };
}

/** The Tasks list's own filter for these groups, for the export of a view (exports.ts). */
export async function taskListWhere(user: TenantUser, groups: unknown) {
  return buildWhere(user, await resolveTaskFilterGroups(user, { groups }));
}

const TASK_SORTS: Record<string, string> = {
  title: "title",
  dueAt: '"dueAt"',
  priority: "case upper(priority) when 'URGENT' then 4 when 'HIGH' then 3 when 'MEDIUM' then 2 when 'LOW' then 1 else 0 end",
  status: "status",
  owner: '(select lower(coalesce(u.name, u.email)) from "User" u where u.id = "Task"."ownerId")',
  createdAt: '"createdAt"',
};
function taskOrderBy(user: TenantUser, sort?: TaskFilters["sort"]) {
  // Sorted by what this person sees of the title: the order would give a hidden number away, digit by digit.
  const expression = sort?.id === "title" ? `lower(${searchableText(user as any, "title", '"Task"."leadId"')})` : sort?.id ? TASK_SORTS[sort.id] : undefined;
  const fallback = '"dueAt" asc nulls last, "createdAt" desc, id asc';
  return expression ? `${expression} ${sort!.desc ? "desc" : "asc"} nulls last, ${fallback}` : fallback;
}

export type BulkTaskInput = {
  ids?: string[];
  status?: TaskInput["status"];
  ownerId?: string | null;
  dueAt?: string | null;
  reminderAt?: string | null;
};

export const TASK_COLUMNS =
  'id, "tenantId", title, description, status, priority, "ownerId", "createdBy", "leadId", "opportunityId", "activityId", "dueAt", "reminderAt", "completedAt", "completedBy", metadata, "parentTaskId", "requireCompletionNote", "completionNote", "recurrenceRule", "seriesId", "escalateAfterMinutes", "escalateToUserId", "slaTarget", "firstActionAt", "firstActionSlaTarget", "slaStatus", "queueId", "queuedAt", "claimedBy", "claimedAt", "createdAt", "updatedAt"';


async function getTeamForTenant(tenantId: string, teamId: string) {
  return queryOne<any>('select id, name, "leadId" from "Team" where "tenantId"::text = $1 and id::text = $2', [tenantId, teamId]);
}

// A queue action is supervisor-level if the caller has TEAM/ALL record access (the existing
// recordAccess levels already used everywhere else in this app) or is the queue team's own
// lead -- there's no separate "tasks" permission module (confirmed: Role only has
// leads/opportunities/activities/admin/integrations), so this reuses recordAccess rather
// than inventing a new permission axis.
function isQueueSupervisor(user: TenantUser, team: { leadId?: string | null } | null) {
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  if (permissions?.recordAccess === "ALL" || permissions?.recordAccess === "TEAM") return true;
  return !!team?.leadId && team.leadId === user.id;
}

async function isQueueMember(user: TenantUser, teamId: string) {
  return !!user.tenantId && (await teamIdsOfUser(user.tenantId, user.id)).has(String(teamId));
}

// The quick views of the Tasks page, each written once: for the list itself and for the numbers on its tabs.
const DUE_VIEWS = ["overdue", "today", "upcoming", "completed"] as const;
const TASK_VIEWS = ["open", ...DUE_VIEWS] as const;
function taskViewSql(view: (typeof TASK_VIEWS)[number], values: unknown[], today?: { start: string; end: string }): string {
  if (view === "open") return "status in ('OPEN', 'IN_PROGRESS')";
  if (view === "completed") return "status = 'COMPLETED'";
  if (view === "today") {
    if (!today) throw new Error("TASK_TODAY_RANGE_REQUIRED");
    values.push(today.start, today.end);
    return `"dueAt" >= $${values.length - 1} and "dueAt" < $${values.length} and status not in ('COMPLETED', 'CANCELLED')`;
  }
  values.push(new Date().toISOString());
  return `"dueAt" ${view === "overdue" ? "<" : ">="} $${values.length} and status not in ('COMPLETED', 'CANCELLED')`;
}

// `today`: the workspace's today (getTenantTodayRange), needed for the "due today" filter.
export function buildWhere(user: TenantUser, filters: TaskFilters = {}, today?: { start: string; end: string }) {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (!user.tenantId) clauses.push("false");
  else {
    values.push(user.tenantId);
    clauses.push(`"tenantId" = $${values.length}`);
  }
  // Own / Team / All record access, shared with the task export (record-scope.ts).
  applyTaskScopeClause(clauses, values, user, user.tenantId ? 1 : null);
  for (const [key, column] of [
    ["status", "status"],
    ["priority", "priority"],
    ["ownerId", "ownerId"],
    ["leadId", "leadId"],
    ["opportunityId", "opportunityId"],
    ["activityId", "activityId"],
  ] as const) {
    const value = filters[key];
    if (value && value !== "ALL") {
      values.push(value);
      clauses.push(`"${column}" = $${values.length}`);
    }
  }

  if (filters.groups) {
    // A title is free text: a filter on it follows the search box's rules (hidden numbers, emails, the lead's name).
    const shown = freeTextFilters(user as any, TASK_FILTER_COLUMNS, filters.groups, { title: { leadId: '"Task"."leadId"' } });
    buildGroupedFilterClause(clauses, values, shown.groups, shown.columns);
  }
  if (filters.open) clauses.push(taskViewSql("open", values));
  const search = filters.q?.trim();
  // Digits in a title or description can be a number this person may not see.
  if (search && mayBeHiddenNumber(user as any, search)) clauses.push("false");
  else if (search) {
    values.push(`%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`);
    clauses.push(`(${searchableText(user as any, "title", '"Task"."leadId"')} ilike $${values.length} or ${searchableText(user as any, "coalesce(description, '')", '"Task"."leadId"')} ilike $${values.length})`);
  }

  if (filters.due && DUE_VIEWS.includes(filters.due)) clauses.push(taskViewSql(filters.due, values, today));

  return { sql: `where ${clauses.join(" and ")}`, values };
}

// Whether the lead has a number that can be dialled, for "Call" in a list. The number itself isn't sent:
// the server dials from the record.
const LEAD_CAN_BE_CALLED = `(coalesce(phone, '') <> '' and "phoneReviewReason" is null) as "canBeCalled"`;

async function rowsByIds(table: string, columns: string, ids: string[], tenantId?: string | null) {
  if (!ids.length) return [];
  return query<any>(
    `select ${columns} from "${table}" where id = any($1::text[])${tenantId ? ' and "tenantId" = $2' : ""}`,
    tenantId ? [ids, tenantId] : [ids],
  );
}

// The activity a task is about, only when this person can open that activity itself (27 Dec 2026).
async function linkedActivityRows(user: TenantUser, ids: string[]) {
  if (!ids.length || !canUseModule(user as any, "activities", "read")) return [];
  const where = activityWhere(user as any, null);
  const rows = await query<any>(`select id, notes, outcome, "typeId", "leadId", "opportunityId" from "Activity" ${where.sql} and id = any($${where.values.length + 1}::text[])`, [...where.values, ids]);
  // Its links are only for deciding what may be read; the task doesn't show them.
  return (await withReadableNotes(user, rows)).map(({ leadId: _lead, opportunityId: _opportunity, ...row }) => row);
}

async function hydrate(user: TenantUser, tasks: any[]) {
  const userIds = [...new Set(tasks.flatMap((task) => [task.ownerId, task.createdBy, task.completedBy]).filter(Boolean))];
  const leadIds = [...new Set(tasks.map((task) => task.leadId).filter(Boolean))];
  const opportunityIds = [...new Set(tasks.map((task) => task.opportunityId).filter(Boolean))];
  const activityIds = [...new Set(tasks.map((task) => task.activityId).filter(Boolean))];
  const taskIds = tasks.map((task) => task.id);
  const parentTaskIds = [...new Set(tasks.map((task) => task.parentTaskId).filter(Boolean))];
  const [users, leads, opportunities, linkedActivities, parentTasks, checklistItems, dependencies, subtaskCounts] = await Promise.all([
    // Of this workspace only (audit Jan 2027, AUTHZ-04).
    rowsByIds("User", "id, name, email", userIds, user.tenantId),
    rowsByIds("Lead", "id, name, email, company, " + LEAD_CAN_BE_CALLED, leadIds, user.tenantId),
    rowsByIds("Opportunity", 'id, title, amount, "opportunityTypeId"', opportunityIds, user.tenantId),
    linkedActivityRows(user, activityIds),
    rowsByIds("Task", "id, title, status", parentTaskIds, user.tenantId),
    taskIds.length
      ? query<any>(
          'select "taskId", id, "itemOrder", title, "isDone", "completedAt", "completedBy" from "TaskChecklistItem" where "tenantId" = $1 and "taskId" = any($2::text[]) order by "itemOrder" asc',
          [user.tenantId, taskIds],
        )
      : Promise.resolve([]),
    taskIds.length
      ? query<any>(
          `select dep."taskId", dep."blockedByTaskId", blocker.title as "blockedByTitle", blocker.status as "blockedByStatus"
           from "TaskDependency" dep
           join "Task" blocker on blocker.id = dep."blockedByTaskId"
           where dep."tenantId" = $1 and dep."taskId" = any($2::text[])`,
          [user.tenantId, taskIds],
        )
      : Promise.resolve([]),
    taskIds.length
      ? query<{ parentTaskId: string; count: number }>(
          'select "parentTaskId", count(*)::int as count from "Task" where "tenantId" = $1 and "parentTaskId" = any($2::text[]) group by "parentTaskId"',
          [user.tenantId, taskIds],
        )
      : Promise.resolve([]),
  ]);
  const userMap = new Map(users.map((row) => [row.id, row]));
  const leadMap = new Map(leads.map((row) => [row.id, row]));
  const opportunityMap = new Map(opportunities.map((row) => [row.id, row]));
  const activityMap = new Map((linkedActivities).map((row) => [row.id, row]));
  const parentTaskMap = new Map(parentTasks.map((row) => [row.id, row]));
  const checklistByTask = new Map<string, any[]>();
  for (const item of checklistItems) {
    const list = checklistByTask.get(item.taskId) ?? [];
    list.push(item);
    checklistByTask.set(item.taskId, list);
  }
  const dependenciesByTask = new Map<string, any[]>();
  for (const dep of dependencies) {
    const list = dependenciesByTask.get(dep.taskId) ?? [];
    list.push(dep);
    dependenciesByTask.set(dep.taskId, list);
  }
  // A task that waits for another, or is part of one, names it only to someone who can open that one too.
  const openTasks = await openTaskIds(user as any, [...parentTaskIds, ...dependencies.map((dep) => dep.blockedByTaskId)]);
  const subtaskCountMap = new Map(subtaskCounts.map((row) => [row.parentTaskId, row.count]));

  // The records' field rules apply here too, and to what people and the CRM wrote in the task: a hidden
  // number or email, and the lead's own name where that is hidden (23 Dec 2026). A linked record this person
  // can't open isn't named at all.
  return closeLinkedRecords(user as any, tasks.map((task) => {
    const blockedBy = dependenciesByTask.get(task.id) ?? [];
    const leadName = task.leadId ? leadMap.get(task.leadId)?.name : null;
    const text = <T extends string | null | undefined>(value: T) => hideLeadInText(user as any, value, leadName);
    const parent = task.parentTaskId ? parentTaskMap.get(task.parentTaskId) : null;
    const named = (id: string, title: string) => (openTasks.has(id) ? { title: text(title) } : { title: CLOSED_TASK, closed: true });
    return {
      ...task,
      title: text(task.title),
      description: text(task.description),
      completionNote: text(task.completionNote),
      owner: userMap.get(task.ownerId) ?? null,
      creator: userMap.get(task.createdBy) ?? null,
      lead: task.leadId ? maskLinkedLead(user as any, leadMap.get(task.leadId) ?? null) : null,
      opportunity: task.opportunityId ? maskLinkedOpportunity(user as any, opportunityMap.get(task.opportunityId) ?? null) : null,
      activity: task.activityId ? maskLinkedActivity(user as any, activityMap.get(task.activityId) ?? null) : null,
      parentTask: parent ? { ...parent, ...named(parent.id, parent.title) } : null,
      subtaskCount: subtaskCountMap.get(task.id) ?? 0,
      checklist: (checklistByTask.get(task.id) ?? []).map((item) => ({ ...item, title: text(item.title) })),
      blockedBy: blockedBy.map((dep) => ({ taskId: dep.blockedByTaskId, ...named(dep.blockedByTaskId, dep.blockedByTitle), status: dep.blockedByStatus })),
      isBlocked: blockedBy.some((dep) => dep.blockedByStatus !== "COMPLETED" && dep.blockedByStatus !== "CANCELLED"),
    };
  }));
}

// The reply to a change: the saved row, with its text as this person may see it.
async function shownTask<T extends Record<string, any>>(user: TenantUser, task: T): Promise<T> {
  const lead = task.leadId && isFieldHidden(user as any, "leads", "name") ? (await rowsByIds("Lead", "id, name", [task.leadId], user.tenantId))[0] : null;
  const text = (value: string | null | undefined) => hideLeadInText(user as any, value, lead?.name);
  return { ...task, title: text(task.title), description: text(task.description), completionNote: text(task.completionNote) };
}

async function rawTask(user: TenantUser, id: string) {
  if (!user.tenantId) return null;
  const where = buildWhere(user);
  return queryOne<any>(`select ${TASK_COLUMNS} from "Task" ${where.sql} and id = $${where.values.length + 1} limit 1`, where.values.concat([id]));
}

export async function listTasksForTenant(user: TenantUser, filters: TaskFilters = {}) {
  if (!user.tenantId) return [];
  filters = await resolveTaskFilterGroups(user, filters);
  const where = buildWhere(user, filters, filters.due === "today" ? await getTenantTodayRange(user.tenantId) : undefined);
  const tasks = await query<any>(
    `select ${TASK_COLUMNS} from "Task" ${where.sql} order by "dueAt" asc nulls last, "createdAt" desc limit 500`,
    where.values,
  );
  return hydrate(user, tasks);
}

// One page plus the total (UI/UX plan Phase 2): the list above stops at 500 rows, which the
// Tasks page used to show as if it were everything.
export async function listTasksPageForTenant(user: TenantUser, filters: TaskFilters = {}, page = 1, limit = 25) {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 25, 1), 200);
  const safePage = Math.max(Math.trunc(page) || 1, 1);
  if (!user.tenantId) return { data: [], meta: { total: 0, page: safePage, limit: safeLimit, last_page: 1 } };
  filters = await resolveTaskFilterGroups(user, filters);
  const where = buildWhere(user, filters, filters.due === "today" ? await getTenantTodayRange(user.tenantId) : undefined);
  const [countRows, rows] = await Promise.all([
    query<{ total: number }>(`select count(*)::int as total from "Task" ${where.sql}`, where.values),
    query<any>(
      `select ${TASK_COLUMNS} from "Task" ${where.sql} order by ${taskOrderBy(user, filters.sort)} limit ${safeLimit} offset ${(safePage - 1) * safeLimit}`,
      where.values,
    ),
  ]);
  const total = Number(countRows?.[0]?.total ?? 0);
  return { data: await hydrate(user, rows ?? []), meta: { total, page: safePage, limit: safeLimit, last_page: Math.max(1, Math.ceil(total / safeLimit)) } };
}

/**
 * The numbers on the Tasks page's tabs (FE-09): for each quick view the total the list above gives with the same
 * filters, in one question to the database. The view that is open doesn't narrow them.
 */
export async function countTasksForTenant(user: TenantUser, filters: TaskFilters = {}) {
  const none = { open: 0, overdue: 0, today: 0, upcoming: 0, completed: 0, all: 0 };
  if (!user.tenantId) return none;
  const { sql, values } = buildWhere(user, await resolveTaskFilterGroups(user, { ...filters, open: false, due: null }));
  const today = await getTenantTodayRange(user.tenantId);
  const columns = TASK_VIEWS.map((view) => `count(*) filter (where ${taskViewSql(view, values, today)})::int as "${view}"`);
  const [row] = await query<typeof none>(`select ${columns.join(", ")}, count(*)::int as "all" from "Task" ${sql}`, values);
  return { ...none, ...row };
}

export async function getTaskForTenant(user: TenantUser, id: string) {
  const task = await rawTask(user, id);
  if (!task) return null;
  return (await hydrate(user, [task]))[0] ?? null;
}

async function audit(user: TenantUser, action: string, taskId: string, before: unknown, after: unknown, diff: unknown) {
  await execute(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
     values ($1, $2, $3, $4, 'TASK', $5, $6, $7, $8, $9, $10)`,
    [randomUUID(), user.tenantId, user.id, action, taskId, before, after, diff, auditMetadataFor(user as any), new Date().toISOString()],
  );
}

async function emitTaskAutomation(user: TenantUser, action: "CREATED" | "UPDATED" | "COMPLETED" | "REMINDER" | "OVERDUE", task: Record<string, any>) {
  // Which AI app or public entry a task goes back to is for the CRM itself, not for webhooks, apps and steps.
  const { aiOrigin: _aiOrigin, entryOrigin: _entryOrigin, ...metadata } = (task.metadata ?? {}) as Record<string, unknown>;
  const baseRecord = {
    ...task,
    ...(task.metadata ? { metadata } : {}),
    taskId: task.id,
    leadId: task.leadId ?? null,
    opportunityId: task.opportunityId ?? null,
    activityId: task.activityId ?? null,
  };
  const suffix = action === "CREATED" ? "CREATED" : action === "COMPLETED" ? "COMPLETED" : action === "REMINDER" ? "REMINDER" : action === "OVERDUE" ? "OVERDUE" : "UPDATED";
  if (task.opportunityId) {
    await runAutomationsForEvent(user, `TASK_${suffix}_ON_OPPORTUNITY`, "TASK", task.id, baseRecord).catch(() => undefined);
  }
  if (task.leadId) {
    await runAutomationsForEvent(user, `TASK_${suffix}_ON_LEAD`, "TASK", task.id, baseRecord).catch(() => undefined);
  }
  // Gap checklist Module 16's app event bus, "task" event domain -- previously undelivered
  // since no automation-trigger-equivalent hook existed for Task at the time of that pass;
  // confirmed real now (this function), so wired the same way ACTIVITY_CREATED/ACTIVITY_UPDATED
  // already were. Collapsed to CREATED/UPDATED for the external bus (COMPLETED/REMINDER/OVERDUE
  // all count as UPDATED here) -- the internal automation-trigger granularity above is
  // unchanged, this only affects what an installed app/webhook subscriber sees.
  const busEventType = action === "CREATED" ? "TASK_CREATED" : "TASK_UPDATED";
  await enqueueWebhookEvent(user.tenantId, busEventType, baseRecord).catch(() => undefined);
  await enqueueAppEvent(user.tenantId, busEventType, baseRecord).catch(() => undefined);
  // Event-based NBA refresh (gap checklist: "worker job... plus event-based refresh on
  // lead/opportunity/activity/task/communication/scoring changes") -- one shared helper
  // covers every task event type (create/update/complete/reminder/overdue) at once, since
  // they all funnel through this function. Dynamic import: next-best-action.ts already
  // imports createTaskForTenant from this file, so a static import back would be circular.
  const { refreshNextBestActionsForRecord } = await import("@/lib/server/next-best-action");
  if (task.opportunityId) await refreshNextBestActionsForRecord(user, "OPPORTUNITY", task.opportunityId).catch(() => undefined);
  if (task.leadId) await refreshNextBestActionsForRecord(user, "LEAD", task.leadId).catch(() => undefined);
}

// Task's own version of Activity.defaultSLA -- unlike that one (confirmed dormant: stored
// per activity type but never consumed to set a target anywhere), this is actually wired up:
// looked up by priority at creation time and used to compute real slaTarget/firstActionSlaTarget
// values that the completion/update path and the SLA breach worker job both act on.
async function computeSlaTargets(tenantId: string, priority: string, dueAt: string | null, createdAtMs: number) {
  const policy = await getActiveTaskSlaPolicyForPriority(tenantId, priority).catch(() => null);
  const firstActionSlaTarget = policy?.firstActionMinutes
    ? new Date(createdAtMs + policy.firstActionMinutes * 60 * 1000).toISOString()
    : null;
  // The due date IS the completion SLA target when one is set; otherwise fall back to the
  // policy's completion-minutes offset from creation.
  const slaTarget = dueAt || (policy?.completionMinutes ? new Date(createdAtMs + policy.completionMinutes * 60 * 1000).toISOString() : null);
  return { firstActionSlaTarget, slaTarget };
}

// Round-2 plan C6: a task linked to an opportunity also belongs to that opportunity's lead, so
// it shows on the lead and refreshes the lead's recommended actions.
async function leadIdForOpportunity(tenantId: string, opportunityId: string | null | undefined) {
  if (!opportunityId) return null;
  const row = await queryOne<{ leadId: string | null }>('select "leadId" from "Opportunity" where "tenantId" = $1 and id = $2 limit 1', [tenantId, opportunityId]);
  return row?.leadId ?? null;
}

export async function createTaskForTenant(user: TenantUser, input: TaskInput) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  if (!input.title?.trim()) throw new Error("TASK_TITLE_REQUIRED");
  const title = input.title.trim();
  input = await withWorkspaceTimes(user.tenantId, input, ["dueAt", "reminderAt"]);
  if (!input.leadId && input.opportunityId) input = { ...input, leadId: await leadIdForOpportunity(user.tenantId, input.opportunityId) };
  const now = new Date().toISOString();
  const queueId = input.queueId || null;
  const team = queueId ? await getTeamForTenant(user.tenantId, queueId) : null;
  const explicitOwner = !!input.ownerId;
  // Creating straight into a queue with no explicit owner leaves it unclaimed -- ownerId
  // falls back to the queue's team lead (a real, visible "responsible party") rather than
  // loosening Task.ownerId's NOT NULL constraint for a "nobody yet" state.
  const ownerId = input.ownerId || (queueId ? (team?.leadId || user.id) : user.id);
  const claimedBy = queueId && explicitOwner ? ownerId : null;
  const dueAt = input.dueAt || null;
  const { firstActionSlaTarget, slaTarget } = await computeSlaTargets(user.tenantId, input.priority ?? "MEDIUM", dueAt, Date.now());
  const task = await queryOne<any>(
    `insert into "Task" (id, "tenantId", title, description, status, priority, "ownerId", "createdBy", "leadId", "opportunityId", "activityId", "dueAt", "reminderAt", "completedAt", "completedBy", metadata, "parentTaskId", "requireCompletionNote", "completionNote", "recurrenceRule", "seriesId", "escalateAfterMinutes", "escalateToUserId", "slaTarget", "firstActionSlaTarget", "slaStatus", "queueId", "queuedAt", "claimedBy", "claimedAt", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $31)
     returning ${TASK_COLUMNS}`,
    [
      randomUUID(),
      user.tenantId,
      title,
      input.description || null,
      input.status ?? "OPEN",
      input.priority ?? "MEDIUM",
      ownerId,
      user.id,
      input.leadId || null,
      input.opportunityId || null,
      input.activityId || null,
      dueAt,
      input.reminderAt || null,
      input.status === "COMPLETED" ? now : null,
      input.status === "COMPLETED" ? user.id : null,
      input.metadata ?? {},
      input.parentTaskId || null,
      input.requireCompletionNote ?? false,
      input.completionNote || null,
      input.recurrenceRule ?? null,
      input.seriesId || null,
      input.escalateAfterMinutes ?? null,
      input.escalateToUserId || null,
      slaTarget,
      firstActionSlaTarget,
      slaTarget ? "PENDING" : null,
      queueId,
      queueId ? now : null,
      claimedBy,
      claimedBy ? now : null,
      now,
    ],
  );
  if (!task) throw new Error("TASK_INSERT_FAILED");
  await audit(user, "CREATE", task.id, null, task, null);
  await emitTaskAutomation(user, "CREATED", task);
  return shownTask(user, task);
}

function computeNextOccurrenceDueAt(rule: RecurrenceRule, task: any): Date | null {
  const anchorSource = rule.anchor === "COMPLETION_DATE" || !task.dueAt ? new Date() : new Date(task.dueAt);
  const next = new Date(anchorSource);
  if (rule.frequency === "DAILY") next.setUTCDate(next.getUTCDate() + 1);
  else if (rule.frequency === "WEEKLY") next.setUTCDate(next.getUTCDate() + 7);
  else if (rule.frequency === "MONTHLY") next.setUTCMonth(next.getUTCMonth() + 1);
  else return null;
  if (rule.endDate && next.getTime() > new Date(rule.endDate).getTime()) return null;
  return next;
}

// Spawns the next occurrence of a recurring Task. Not cron-polled -- called synchronously
// right when the current occurrence is completed or explicitly skipped, matching how
// everyday task apps handle "repeat" (the next occurrence appears the moment you finish
// this one, not on a schedule scan).
async function advanceTaskRecurrence(user: TenantUser, task: any) {
  const rule = task.recurrenceRule as RecurrenceRule | null;
  if (!rule?.frequency) return null;
  if (typeof rule.occurrencesRemaining === "number" && rule.occurrencesRemaining <= 1) return null;

  const nextDueAt = computeNextOccurrenceDueAt(rule, task);
  if (!nextDueAt) return null;

  const reminderOffsetMs = task.reminderAt && task.dueAt ? new Date(task.dueAt).getTime() - new Date(task.reminderAt).getTime() : null;
  const nextReminderAt = reminderOffsetMs !== null ? new Date(nextDueAt.getTime() - reminderOffsetMs) : null;
  const seriesId = task.seriesId || task.id;
  const nextRule: RecurrenceRule = typeof rule.occurrencesRemaining === "number"
    ? { ...rule, occurrencesRemaining: rule.occurrencesRemaining - 1 }
    : rule;

  return createTaskForTenant(user, {
    title: task.title,
    description: task.description,
    priority: task.priority,
    ownerId: task.ownerId,
    leadId: task.leadId,
    opportunityId: task.opportunityId,
    activityId: task.activityId,
    dueAt: nextDueAt.toISOString(),
    reminderAt: nextReminderAt ? nextReminderAt.toISOString() : null,
    requireCompletionNote: task.requireCompletionNote,
    escalateAfterMinutes: task.escalateAfterMinutes,
    escalateToUserId: task.escalateToUserId,
    recurrenceRule: nextRule,
    seriesId,
  });
}

export async function skipTaskOccurrenceForTenant(user: TenantUser, id: string) {
  const existing = await rawTask(user, id);
  if (!existing) return null;
  const cancelled = await updateTaskForTenant(user, id, { status: "CANCELLED" });
  if (!cancelled) return null;
  const nextTask = existing.recurrenceRule ? await advanceTaskRecurrence(user, existing) : null;
  return { task: cancelled, nextTask };
}

// Append-only breach audit -- the unique(tenantId, taskId, breachType) constraint makes this
// naturally idempotent (a task can only breach FIRST_ACTION or COMPLETION once each), so
// both the real-time call sites below and the periodic worker scan can safely call this
// without needing their own separate "already logged?" check.
async function logTaskSlaBreach(task: any, breachType: "FIRST_ACTION" | "COMPLETION") {
  const first = await queryOne<{ id: string }>(
    `insert into "TaskSlaBreach" (id, "tenantId", "taskId", "breachType", "ownerId", "breachedAt", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $6)
     on conflict ("tenantId", "taskId", "breachType") do nothing
     returning id`,
    [randomUUID(), task.tenantId, task.id, breachType, task.ownerId, new Date().toISOString()],
  ).catch(() => null);
  // Told once per breach: the scheduled job used to tell them again every minute (found 25 Dec 2026).
  if (first && task.escalateToUserId) {
    await createUserNotification({
      tenantId: task.tenantId,
      userId: task.escalateToUserId,
      title: "Task SLA breached",
      message: `"${task.title}" missed its ${breachType === "FIRST_ACTION" ? "first-action" : "completion"} SLA.`,
      data: { taskId: task.id, breachType, leadId: task.leadId, opportunityId: task.opportunityId },
      category: "TASKS",
    }).catch(() => undefined);
  }
}

async function assertCanCompleteTask(user: TenantUser, existing: any, input: TaskInput) {
  const requireNote = input.requireCompletionNote ?? existing.requireCompletionNote;
  const note = input.completionNote !== undefined ? input.completionNote : existing.completionNote;
  if (requireNote && !note?.trim()) throw new Error("TASK_COMPLETION_NOTE_REQUIRED");

  const blockers = await query<{ status: string }>(
    `select blocker.status
     from "TaskDependency" dep
     join "Task" blocker on blocker.id = dep."blockedByTaskId"
     where dep."tenantId" = $1 and dep."taskId" = $2`,
    [user.tenantId, existing.id],
  );
  const incomplete = blockers.some((row) => row.status !== "COMPLETED" && row.status !== "CANCELLED");
  if (incomplete) throw new Error("TASK_BLOCKED_BY_INCOMPLETE_DEPENDENCY");
}

function buildDiff(before: Record<string, any>, after: Record<string, any>) {
  const result: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of Object.keys(after)) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      result[key] = { before: before[key] ?? null, after: after[key] ?? null };
    }
  }
  return Object.keys(result).length ? result : null;
}

// Text sent back by someone who saw "[number hidden]" or "[name hidden]" in it keeps the stored words.
async function withHiddenTextRestored(user: TenantUser, existing: any, input: TaskInput): Promise<TaskInput> {
  const next = { ...input };
  let leadName: string | null = null;
  for (const key of ["title", "description", "completionNote"] as const) {
    const value = next[key];
    if (typeof value !== "string") continue;
    const restored = restoreContactsInText(user as any, existing[key], value);
    if (restored.includes(HIDDEN_NAME) && existing.leadId && isFieldHidden(user as any, "leads", "name")) {
      leadName ??= ((await queryOne<{ name: string | null }>('select name from "Lead" where id = $1 and "tenantId" = $2', [existing.leadId, user.tenantId]))?.name ?? "").trim();
    }
    next[key] = restoreLeadNameInText(user, restored, leadName);
  }
  return next;
}

/** "[name hidden]" becomes the lead's name again, unless that would show the name to the person saving. */
export function restoreLeadNameInText(user: TenantUser, text: string, leadName: string | null | undefined): string {
  if (!leadName || !text.includes(HIDDEN_NAME)) return text;
  const named = text.replaceAll(HIDDEN_NAME, () => leadName);
  return hideLeadInText(user as any, named, leadName) === hideLeadInText(user as any, text, leadName) ? named : text;
}

export async function updateTaskForTenant(user: TenantUser, id: string, rawInput: TaskInput) {
  const existing = await rawTask(user, id);
  if (!existing) return null;
  const input = await withWorkspaceTimes(user.tenantId, await withHiddenTextRestored(user, existing, rawInput), ["dueAt", "reminderAt"]);
  const wasCompleted = existing.status === "COMPLETED";
  const nextStatus = input.status ?? existing.status;
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { updatedAt: now };
  if (input.title !== undefined) {
    if (!input.title.trim()) throw new Error("TASK_TITLE_REQUIRED");
    patch.title = input.title.trim();
  }
  if (input.description !== undefined) patch.description = input.description || null;
  if (input.status !== undefined) patch.status = input.status;
  if (input.priority !== undefined) patch.priority = input.priority;
  if (input.ownerId !== undefined) patch.ownerId = input.ownerId || user.id;
  if (input.leadId !== undefined) patch.leadId = input.leadId || null;
  if (input.opportunityId !== undefined) {
    patch.opportunityId = input.opportunityId || null;
    if (input.opportunityId && input.leadId === undefined && !existing.leadId) patch.leadId = await leadIdForOpportunity(user.tenantId!, input.opportunityId);
  }
  if (input.activityId !== undefined) patch.activityId = input.activityId || null;
  if (input.dueAt !== undefined) patch.dueAt = input.dueAt || null;
  if (input.reminderAt !== undefined) patch.reminderAt = input.reminderAt || null;
  if (input.metadata !== undefined) patch.metadata = input.metadata ?? {};
  if (input.parentTaskId !== undefined) patch.parentTaskId = input.parentTaskId || null;
  if (input.requireCompletionNote !== undefined) patch.requireCompletionNote = input.requireCompletionNote;
  if (input.completionNote !== undefined) patch.completionNote = input.completionNote || null;
  if (input.recurrenceRule !== undefined) patch.recurrenceRule = input.recurrenceRule ?? null;
  if (input.escalateAfterMinutes !== undefined) patch.escalateAfterMinutes = input.escalateAfterMinutes ?? null;
  if (input.escalateToUserId !== undefined) patch.escalateToUserId = input.escalateToUserId || null;
  // Due-based SLA targets track a rescheduled due date; policy-derived targets (no dueAt at
  // creation time) are left alone since there's no new anchor to recompute from here.
  if (input.dueAt !== undefined && !wasCompleted && existing.slaTarget && existing.dueAt) {
    patch.slaTarget = input.dueAt || existing.slaTarget;
  }
  // Any update to an untouched task counts as the "first action" -- simpler and more honest
  // than trying to distinguish a real triage action from a routine field edit.
  const capturingFirstAction = !existing.firstActionAt;
  if (capturingFirstAction) patch.firstActionAt = now;
  if (!wasCompleted && nextStatus === "COMPLETED") {
    await assertCanCompleteTask(user, existing, input);
    patch.completedAt = now;
    patch.completedBy = user.id;
    if (existing.slaTarget) {
      patch.slaStatus = new Date(now).getTime() > new Date(existing.slaTarget).getTime() ? "BREACHED" : "MET";
    }
  }
  if (wasCompleted && nextStatus !== "COMPLETED") {
    patch.completedAt = null;
    patch.completedBy = null;
    patch.slaStatus = existing.slaTarget ? "PENDING" : null;
  }

  const columns = Object.keys(patch);
  const values = columns.map((column) => patch[column]);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  values.push(user.tenantId, id);
  const task = await queryOne<any>(
    `update "Task" set ${assignments} where "tenantId" = $${values.length - 1} and id = $${values.length} returning ${TASK_COLUMNS}`,
    values,
  );
  if (!task) return null;
  await audit(user, "UPDATE", task.id, existing, task, buildDiff(existing, task));
  const justCompleted = !wasCompleted && nextStatus === "COMPLETED";
  await emitTaskAutomation(user, justCompleted ? "COMPLETED" : "UPDATED", task);
  if (justCompleted && task.recurrenceRule) await advanceTaskRecurrence(user, task).catch(() => undefined);
  // "Completion rate" (gap checklist: "NBA analytics") -- a task spawned from an accepted NBA
  // recommendation (next-best-action.ts's executeRecommendation) carries the link in
  // metadata.recommendationId; finishing it here is the real completion signal that
  // recommendation was waiting for. Dynamic import: next-best-action.ts already imports
  // createTaskForTenant from this file, so a static import back would be circular.
  if (justCompleted && task.metadata?.recommendationId) {
    const { completeLinkedRecommendation } = await import("@/lib/server/next-best-action");
    await completeLinkedRecommendation(user, task.metadata.recommendationId).catch(() => undefined);
  }
  if (capturingFirstAction && task.firstActionSlaTarget && new Date(now).getTime() > new Date(task.firstActionSlaTarget).getTime()) {
    await logTaskSlaBreach(task, "FIRST_ACTION").catch(() => undefined);
  }
  if (justCompleted && task.slaStatus === "BREACHED") {
    await logTaskSlaBreach(task, "COMPLETION").catch(() => undefined);
  }
  return shownTask(user, task);
}

export async function bulkUpdateTasksForTenant(user: TenantUser, input: BulkTaskInput) {
  const ids = Array.isArray(input.ids) ? [...new Set(input.ids.filter(Boolean))] : [];
  if (!ids.length) return { updated: [], skipped: 0 };

  const updated = [];
  for (const id of ids) {
    try {
      const task = await updateTaskForTenant(user, id, {
        status: input.status,
        ownerId: input.ownerId,
        dueAt: input.dueAt,
        reminderAt: input.reminderAt,
      });
      if (task) updated.push(task);
    } catch {
      // A guard (completion note required, blocked by an incomplete dependency, etc.)
      // rejected this one task -- skip it and keep processing the rest of the batch
      // rather than aborting the whole bulk action.
    }
  }
  return { updated: await hydrate(user, updated), skipped: ids.length - updated.length };
}

// Queue tasks are visible to any member of the queue's team regardless of recordAccess --
// browsing a shared team queue is a distinct, permitted action, not the same as "my own
// records" (the record-access scope in buildWhere, which stays untouched for every other read).
async function rawQueueTask(user: TenantUser, taskId: string) {
  if (!user.tenantId) return null;
  return queryOne<any>(
    `select ${TASK_COLUMNS} from "Task" where "tenantId" = $1 and id = $2 and "queueId" is not null limit 1`,
    [user.tenantId, taskId],
  );
}

export async function addTaskToQueueForTenant(user: TenantUser, taskId: string, queueId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const existing = await rawTask(user, taskId);
  if (!existing) throw new Error("TASK_NOT_FOUND");
  const team = await getTeamForTenant(user.tenantId, queueId);
  if (!team) throw new Error("QUEUE_NOT_FOUND");
  const now = new Date().toISOString();
  const ownerId = team.leadId || existing.ownerId;
  const task = await queryOne<any>(
    `update "Task" set "queueId" = $1, "queuedAt" = $2, "claimedBy" = null, "claimedAt" = null, "ownerId" = $3, "updatedAt" = $2
     where "tenantId" = $4 and id = $5 returning ${TASK_COLUMNS}`,
    [queueId, now, ownerId, user.tenantId, taskId],
  );
  if (!task) throw new Error("TASK_NOT_FOUND");
  await audit(user, "UPDATE", task.id, existing, task, buildDiff(existing, task));
  await emitTaskAutomation(user, "UPDATED", task);
  return shownTask(user, task);
}

export async function claimTaskForTenant(user: TenantUser, taskId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const existing = await rawQueueTask(user, taskId);
  if (!existing) throw new Error("TASK_NOT_FOUND");
  if (existing.claimedBy) throw new Error("TASK_ALREADY_CLAIMED");
  const team = await getTeamForTenant(user.tenantId, existing.queueId);
  const isMember = await isQueueMember(user, existing.queueId);
  if (!isMember && !isQueueSupervisor(user, team)) throw new Error("FORBIDDEN");

  const now = new Date().toISOString();
  const task = await queryOne<any>(
    `update "Task" set "claimedBy" = $1, "claimedAt" = $2, "ownerId" = $1, "updatedAt" = $2
     where "tenantId" = $3 and id = $4 returning ${TASK_COLUMNS}`,
    [user.id, now, user.tenantId, taskId],
  );
  if (!task) throw new Error("TASK_NOT_FOUND");
  await audit(user, "UPDATE", task.id, existing, task, buildDiff(existing, task));
  await emitTaskAutomation(user, "UPDATED", task);
  return shownTask(user, task);
}

export async function unclaimTaskForTenant(user: TenantUser, taskId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const existing = await rawQueueTask(user, taskId);
  if (!existing) throw new Error("TASK_NOT_FOUND");
  if (!existing.claimedBy) throw new Error("TASK_NOT_CLAIMED");
  const team = await getTeamForTenant(user.tenantId, existing.queueId);
  const isSelf = existing.claimedBy === user.id;
  if (!isSelf && !isQueueSupervisor(user, team)) throw new Error("FORBIDDEN");

  const now = new Date().toISOString();
  const ownerId = team?.leadId || existing.ownerId;
  const task = await queryOne<any>(
    `update "Task" set "claimedBy" = null, "claimedAt" = null, "ownerId" = $1, "updatedAt" = $2
     where "tenantId" = $3 and id = $4 returning ${TASK_COLUMNS}`,
    [ownerId, now, user.tenantId, taskId],
  );
  if (!task) throw new Error("TASK_NOT_FOUND");
  await audit(user, "UPDATE", task.id, existing, task, buildDiff(existing, task));
  await emitTaskAutomation(user, "UPDATED", task);
  return shownTask(user, task);
}

// Supervisor-only: assigns a specific queued task to a specific teammate, as opposed to
// claimTaskForTenant (always self) or autoBalanceQueueForTenant (system-picked across all
// unclaimed tasks). The target must actually belong to the queue's team so reassignment
// can't be used to hand a task to an unrelated user by mistake.
export async function reassignQueueTaskForTenant(user: TenantUser, taskId: string, targetUserId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const existing = await rawQueueTask(user, taskId);
  if (!existing) throw new Error("TASK_NOT_FOUND");
  const team = await getTeamForTenant(user.tenantId, existing.queueId);
  if (!isQueueSupervisor(user, team)) throw new Error("FORBIDDEN");
  const targetIsMember = targetUserId === team?.leadId || (await isQueueMember({ id: targetUserId, tenantId: user.tenantId }, existing.queueId));
  if (!targetIsMember) throw new Error("TARGET_NOT_QUEUE_MEMBER");

  const now = new Date().toISOString();
  const task = await queryOne<any>(
    `update "Task" set "claimedBy" = $1, "claimedAt" = $2, "ownerId" = $1, "updatedAt" = $2
     where "tenantId" = $3 and id = $4 returning ${TASK_COLUMNS}`,
    [targetUserId, now, user.tenantId, taskId],
  );
  if (!task) throw new Error("TASK_NOT_FOUND");
  await audit(user, "UPDATE", task.id, existing, task, buildDiff(existing, task));
  await emitTaskAutomation(user, "UPDATED", task);
  return shownTask(user, task);
}

export async function listQueueTasksForTenant(user: TenantUser, queueId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const team = await getTeamForTenant(user.tenantId, queueId);
  if (!team) throw new Error("QUEUE_NOT_FOUND");
  const isMember = await isQueueMember(user, queueId);
  if (!isMember && !isQueueSupervisor(user, team)) throw new Error("FORBIDDEN");

  const tasks = await query<any>(
    `select ${TASK_COLUMNS} from "Task"
     where "tenantId" = $1 and "queueId"::text = $2 and status not in ('COMPLETED', 'CANCELLED')
     order by ("claimedBy" is null) desc, "queuedAt" asc nulls last, "createdAt" asc
     limit 500`,
    [user.tenantId, queueId],
  );
  return hydrate(user, tasks);
}

// Workload balancing: distributes every currently-unclaimed task in a queue across that
// team's active members, oldest task first, always to whichever member currently has the
// fewest open tasks -- the same load-based comparison distribution-engine.ts already uses
// for Lead/Opportunity assignment (countOpenAssignments), applied to Task instead. People outside their
// Agent capacity hours or over a limit are passed over while someone else is free.
export async function autoBalanceQueueForTenant(user: TenantUser, queueId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const team = await getTeamForTenant(user.tenantId, queueId);
  if (!team) throw new Error("QUEUE_NOT_FOUND");
  if (!isQueueSupervisor(user, team)) throw new Error("FORBIDDEN");

  const members = await query<any>(
    `select u.id from "User" u
     where u."tenantId" = $1 and ${inTeamsSql("u", "$1", "$2")} and coalesce(u.status::text, 'ACTIVE') = 'ACTIVE' and u."deletedAt" is null`,
    [user.tenantId, [queueId]],
  );
  const memberIds = members.map((member: any) => member.id);
  if (!memberIds.length) return { assigned: [], remainingUnclaimed: 0 };

  const unclaimedTasks = await query<any>(
    `select ${TASK_COLUMNS} from "Task"
     where "tenantId" = $1 and "queueId"::text = $2 and "claimedBy" is null and status not in ('COMPLETED', 'CANCELLED')
     order by "queuedAt" asc nulls last, "createdAt" asc`,
    [user.tenantId, queueId],
  );
  if (!unclaimedTasks.length) return { assigned: [], remainingUnclaimed: 0 };

  const openCountRows = await query<any>(
    `select "ownerId" from "Task" where "tenantId" = $1 and "ownerId" = any($2::text[]) and status not in ('COMPLETED', 'CANCELLED')`,
    [user.tenantId, memberIds],
  );
  const openCounts = new Map(memberIds.map((id: string) => [id, 0]));
  for (const row of openCountRows) openCounts.set(row.ownerId, (openCounts.get(row.ownerId) ?? 0) + 1);

  const limits = await loadAgentLimits(user.tenantId, memberIds);
  const now = new Date().toISOString();
  const assigned = [];
  for (const existing of unclaimedTasks) {
    const [nextMemberId] = limits.free([...openCounts.entries()], ([id]) => id).sort((a, b) => a[1] - b[1])[0];
    const task = await queryOne<any>(
      `update "Task" set "claimedBy" = $1, "claimedAt" = $2, "ownerId" = $1, "updatedAt" = $2
       where "tenantId" = $3 and id = $4 returning ${TASK_COLUMNS}`,
      [nextMemberId, now, user.tenantId, existing.id],
    );
    if (!task) continue;
    openCounts.set(nextMemberId, (openCounts.get(nextMemberId) ?? 0) + 1);
    limits.addOpenTask(nextMemberId);
    await audit(user, "UPDATE", task.id, existing, task, buildDiff(existing, task));
    await emitTaskAutomation(user, "UPDATED", task);
    assigned.push(await shownTask(user, task));
  }
  return { assigned, remainingUnclaimed: unclaimedTasks.length - assigned.length };
}

export async function getQueueHealthForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  const isBroadSupervisor = permissions?.recordAccess === "ALL" || permissions?.recordAccess === "TEAM";

  const teams = await query<any>('select id, name, "leadId" from "Team" where "tenantId"::text = $1', [user.tenantId]);
  const visibleTeams = isBroadSupervisor ? teams : teams.filter((team: any) => team.leadId === user.id);
  if (!visibleTeams.length) return [];

  const teamIds = visibleTeams.map((team: any) => team.id);
  const tasks = await query<any>(
    `select "queueId", "claimedBy", "queuedAt", "createdAt", "slaStatus"
     from "Task" where "tenantId" = $1 and "queueId"::text = any($2::text[]) and status not in ('COMPLETED', 'CANCELLED')`,
    [user.tenantId, teamIds],
  );

  const now = Date.now();
  const statsByTeam = new Map(
    visibleTeams.map((team: any) => [
      String(team.id),
      { teamId: team.id, teamName: team.name, totalQueued: 0, unclaimed: 0, slaBreaches: 0, totalAgeMinutes: 0, oldestAgeMinutes: 0 },
    ]),
  );

  for (const task of tasks) {
    const stat = statsByTeam.get(String(task.queueId));
    if (!stat) continue;
    stat.totalQueued += 1;
    if (!task.claimedBy) stat.unclaimed += 1;
    if (task.slaStatus === "BREACHED") stat.slaBreaches += 1;
    const ageMinutes = (now - new Date(task.queuedAt || task.createdAt).getTime()) / 60000;
    stat.totalAgeMinutes += ageMinutes;
    stat.oldestAgeMinutes = Math.max(stat.oldestAgeMinutes, ageMinutes);
  }

  return [...statsByTeam.values()]
    .map(({ totalAgeMinutes, ...stat }) => ({
      ...stat,
      avgAgeMinutes: stat.totalQueued > 0 ? Math.round(totalAgeMinutes / stat.totalQueued) : 0,
      oldestAgeMinutes: Math.round(stat.oldestAgeMinutes),
    }))
    .sort((a, b) => b.unclaimed - a.unclaimed);
}

export async function replaceTaskChecklistForTenant(user: TenantUser, taskId: string, items: Array<{ title: string; isDone?: boolean }>) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const existing = await rawTask(user, taskId);
  if (!existing) throw new Error("TASK_NOT_FOUND");

  await execute('delete from "TaskChecklistItem" where "tenantId" = $1 and "taskId" = $2', [user.tenantId, taskId]);
  const now = new Date().toISOString();
  let order = 0;
  for (const item of items) {
    if (!item.title?.trim()) continue;
    order += 1;
    await execute(
      `insert into "TaskChecklistItem" (id, "tenantId", "taskId", "itemOrder", title, "isDone", "completedAt", "completedBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [
        randomUUID(),
        user.tenantId,
        taskId,
        order,
        item.title.trim(),
        item.isDone ?? false,
        item.isDone ? now : null,
        item.isDone ? user.id : null,
        now,
      ],
    );
  }
  return getTaskForTenant(user, taskId);
}

export async function toggleTaskChecklistItemForTenant(user: TenantUser, taskId: string, itemId: string, isDone: boolean) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  // Only on a task this user can see (it used to accept any task id in the tenant).
  if (!(await rawTask(user, taskId))) throw new Error("TASK_NOT_FOUND");
  const now = new Date().toISOString();
  const updated = await queryOne<any>(
    `update "TaskChecklistItem"
     set "isDone" = $1, "completedAt" = $2, "completedBy" = $3, "updatedAt" = $4
     where "tenantId" = $5 and "taskId" = $6 and id = $7
     returning id`,
    [isDone, isDone ? now : null, isDone ? user.id : null, now, user.tenantId, taskId, itemId],
  );
  if (!updated) throw new Error("CHECKLIST_ITEM_NOT_FOUND");
  return getTaskForTenant(user, taskId);
}

// Replaces the full set of "blocked by" tasks for a Task. Self-reference is rejected by the
// DB check constraint; a lightweight reverse-edge check here catches the simplest two-task
// cycle (A blocks B while B already blocks A) without needing full graph traversal for what
// is expected to be a small, same-record dependency graph in practice.
export async function setTaskDependenciesForTenant(user: TenantUser, taskId: string, blockedByTaskIds: string[]) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const existing = await rawTask(user, taskId);
  if (!existing) throw new Error("TASK_NOT_FOUND");

  const uniqueIds = [...new Set(blockedByTaskIds.filter((id) => id && id !== taskId))];
  if (uniqueIds.length) {
    // A blocking task must be one this user can see too. One the task already waits for stays, also when they
    // can't open it: the window sends it back with the others.
    const already = new Set((await query<{ blockedByTaskId: string }>('select "blockedByTaskId" from "TaskDependency" where "tenantId" = $1 and "taskId" = $2', [user.tenantId, taskId]) ?? []).map((row) => row.blockedByTaskId));
    const added = uniqueIds.filter((id) => !already.has(id));
    const where = buildWhere(user);
    const visible = added.length ? await query<{ id: string }>(`select id from "Task" ${where.sql} and id = any($${where.values.length + 1}::text[])`, where.values.concat([added])) : [];
    if ((visible ?? []).length !== added.length) throw new Error("TASK_NOT_FOUND");
    const reverse = await query<{ taskId: string }>(
      'select "taskId" from "TaskDependency" where "tenantId" = $1 and "taskId" = any($2::text[]) and "blockedByTaskId" = $3',
      [user.tenantId, uniqueIds, taskId],
    );
    if (reverse.length) throw new Error("TASK_DEPENDENCY_CYCLE");
  }

  await execute('delete from "TaskDependency" where "tenantId" = $1 and "taskId" = $2', [user.tenantId, taskId]);
  const now = new Date().toISOString();
  for (const blockedByTaskId of uniqueIds) {
    await execute(
      `insert into "TaskDependency" (id, "tenantId", "taskId", "blockedByTaskId", "createdBy", "createdAt")
       values ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), user.tenantId, taskId, blockedByTaskId, user.id, now],
    );
  }
  return getTaskForTenant(user, taskId);
}

export async function deleteTaskForTenant(user: TenantUser, id: string) {
  const existing = await rawTask(user, id);
  if (!existing) return null;
  await execute('delete from "Task" where "tenantId" = $1 and id = $2', [user.tenantId, id]);
  await audit(user, "DELETE", id, existing, null, null);
  return existing;
}

// The scheduled jobs below work on rows of every workspace; each row is handled as its own workspace.
const inWorkspace = <T>(tenantId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);
/** The AI app that last set this task, or whose change made an automation add it: what its time starts waits for a person (SVC-10). */
const originOfTask = (task: { id: string; tenantId: string; metadata?: { aiOrigin?: unknown } | null }) => aiOriginOfRecord(task.tenantId, "TASK", task.id, readAiOrigin(task.metadata?.aiOrigin));
/** The entry without a code that made it, until a person changes it (ATK-03). No look for any other task. */
const entryOfTask = async (task: { id: string; tenantId: string; metadata?: { entryOrigin?: unknown } | null }) => {
  const entry = readEntryOrigin(task.metadata?.entryOrigin);
  return entry && entryOriginOfRecord(task.tenantId, "TASK", task.id, entry);
};

// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers due
// tasks across every tenant at once (per-task updates further down keep the ordinary
// query()/execute() path in this pass -- see plan doc's noted bounded scope for this category).
export async function processDueTaskReminders(now = new Date()) {
  const tasks = await queryAsSystem<any>(
    `select ${TASK_COLUMNS} from "Task"
     where status not in ('COMPLETED', 'CANCELLED') and "reminderAt" <= $1
     order by "reminderAt" asc
     limit 100`,
    [now.toISOString()],
  );
  const processed: Array<{ taskId: string }> = [];
  // The due time in the owner's workspace zone (the worker runs in UTC); one lookup per workspace per run.
  const zones = new Map<string, string>();
  const zoneFor = async (tenantId: string) => {
    if (!zones.has(tenantId)) zones.set(tenantId, await getTenantTimeZone(tenantId));
    return zones.get(tenantId)!;
  };
  for (const task of tasks) {
    await inWorkspace(task.tenantId, async () => {
      // reminderFiredAt is kept (unlike overdue's own emitted-flag) because
      // processTaskReminderEscalations needs to know when the clock for escalation started.
      // Runs can overlap: whoever clears the reminder sends it.
      const claimed = await queryOne(
        `update "Task" set "reminderAt" = null, metadata = coalesce(metadata, '{}'::jsonb) || $1::jsonb, "updatedAt" = $2 where id = $3 and "reminderAt" <= $2 returning id`,
        [{ reminderFiredAt: now.toISOString() }, now.toISOString(), task.id]);
      if (!claimed) return;
      await withEntryOrigin(await entryOfTask(task), async () => withAiOrigin(await originOfTask(task), () => emitTaskAutomation({ id: task.ownerId, tenantId: task.tenantId }, "REMINDER", task)));
      // Reminders always notify the owner directly -- previously a reminder only fired an
      // automation event, so a tenant with no "notify_user" automation configured got no
      // notification of any kind. This delivers over the existing Postgres LISTEN/NOTIFY ->
      // SSE pipeline with no extra plumbing.
      if (task.ownerId) {
        await createUserNotification({
          tenantId: task.tenantId,
          userId: task.ownerId,
          title: "Task reminder",
          message: `Reminder: "${task.title}"${task.dueAt ? ` is due ${formatTenantDateTime(task.dueAt, await zoneFor(task.tenantId))}` : ""}.`,
          data: { taskId: task.id, leadId: task.leadId, opportunityId: task.opportunityId },
          category: "TASKS",
        }).catch(() => undefined);
      }
      processed.push({ taskId: task.id });
    });
  }
  return { processed };
}

// WP07 (F04): BACKGROUND_JOB, disposition B -- same reasoning as processDueTaskReminders above.
export async function processTaskReminderEscalations(now = new Date()) {
  const tasks = await queryAsSystem<any>(
    `select ${TASK_COLUMNS} from "Task"
     where status not in ('COMPLETED', 'CANCELLED')
       and "escalateAfterMinutes" is not null
       and "escalateToUserId" is not null
       and coalesce(metadata->>'reminderFiredAt', '') <> ''
       and coalesce(metadata->>'escalationSentAt', '') = ''
       -- Only those whose waiting time is over. Skipping the others afterwards let 100 long waits block everyone's.
       and case when metadata->>'reminderFiredAt' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$'
             then (metadata->>'reminderFiredAt')::timestamptz + make_interval(mins => "escalateAfterMinutes") <= $1 else false end
     order by "updatedAt" asc
     limit 100`,
    [now.toISOString()],
  );
  const processed: Array<{ taskId: string; breachType?: string }> = [];
  for (const task of tasks) {
    await inWorkspace(task.tenantId, async () => {
      const claimed = await queryOne(
        `update "Task" set metadata = coalesce(metadata, '{}'::jsonb) || $1::jsonb, "updatedAt" = $2 where id = $3 and coalesce(metadata->>'escalationSentAt', '') = '' returning id`,
        [{ escalationSentAt: now.toISOString() }, now.toISOString(), task.id]);
      if (!claimed) return;
      await createUserNotification({
        tenantId: task.tenantId,
        userId: task.escalateToUserId,
        title: "Task reminder escalation",
        message: `"${task.title}" is still not complete since its reminder fired.`,
        data: { taskId: task.id, ownerId: task.ownerId, leadId: task.leadId, opportunityId: task.opportunityId },
        category: "TASKS",
      }).catch(() => undefined);
      processed.push({ taskId: task.id });
    });
  }
  return { processed };
}

// WP07 (F04): BACKGROUND_JOB, disposition B -- same reasoning as processDueTaskReminders above.
export async function processOverdueTaskAutomations(now = new Date()) {
  const tasks = await queryAsSystem<any>(
    `select ${TASK_COLUMNS} from "Task"
     where status not in ('COMPLETED', 'CANCELLED')
       and "dueAt" <= $1
       and coalesce(metadata->>'overdueAutomationEmittedAt', '') = ''
       and "tenantId" in (select id from "Tenant" where status = 'ACTIVE')
     order by "dueAt" asc
     limit 100`,
    [now.toISOString()],
  );
  const processed: Array<{ taskId: string; breachType?: string }> = [];
  for (const task of tasks) {
    await inWorkspace(task.tenantId, async () => {
      const metadata = {
        ...(task.metadata ?? {}),
        overdueAutomationEmittedAt: now.toISOString(),
      };
      const claimed = await queryOne(
        `update "Task" set metadata = coalesce(metadata, '{}'::jsonb) || $1::jsonb, "updatedAt" = $2 where id = $3 and coalesce(metadata->>'overdueAutomationEmittedAt', '') = '' returning id`,
        [{ overdueAutomationEmittedAt: now.toISOString() }, now.toISOString(), task.id]);
      if (!claimed) return;
      await withEntryOrigin(await entryOfTask(task), async () => withAiOrigin(await originOfTask(task), () => emitTaskAutomation({ id: task.ownerId, tenantId: task.tenantId }, "OVERDUE", { ...task, metadata, overdue: true })));
      processed.push({ taskId: task.id });
    });
  }
  return { processed };
}

// Catches breaches updateTaskForTenant's real-time checks can't see: a task that silently
// blows past its target without anyone ever touching or completing it. Real-time detection
// (in updateTaskForTenant) fires the moment a user acts; this scan fires for tasks nobody
// acts on at all. slaStatus flips to BREACHED here too so a stale "PENDING" badge doesn't
// keep showing on a task that has, in fact, already missed its target.
// WP07 (F04): BACKGROUND_JOB, disposition B -- same reasoning as processDueTaskReminders above.
export async function processTaskSlaBreaches(now = new Date()) {
  const nowIso = now.toISOString();
  const firstActionMissed = await queryAsSystem<any>(
    `select ${TASK_COLUMNS} from "Task"
     where status not in ('COMPLETED', 'CANCELLED')
       and "firstActionAt" is null
       and "firstActionSlaTarget" is not null
       and "firstActionSlaTarget" <= $1
       and not exists (select 1 from "TaskSlaBreach" b where b."tenantId" = "Task"."tenantId" and b."taskId" = "Task".id and b."breachType" = 'FIRST_ACTION')
     order by "firstActionSlaTarget" asc
     limit 100`,
    [nowIso],
  );
  const processed: Array<{ taskId: string; breachType?: string }> = [];
  for (const task of firstActionMissed) {
    await inWorkspace(task.tenantId, async () => {
      await logTaskSlaBreach(task, "FIRST_ACTION");
      processed.push({ taskId: task.id, breachType: "FIRST_ACTION" });
    });
  }

  const overdueOpen = await queryAsSystem<any>(
    `select ${TASK_COLUMNS} from "Task"
     where status not in ('COMPLETED', 'CANCELLED')
       and "slaTarget" is not null
       and "slaTarget" <= $1
       and "slaStatus" is distinct from 'BREACHED'
     order by "slaTarget" asc
     limit 100`,
    [nowIso],
  );
  for (const task of overdueOpen) {
    await inWorkspace(task.tenantId, async () => {
      await execute('update "Task" set "slaStatus" = $1, "updatedAt" = $2 where id = $3', ["BREACHED", nowIso, task.id]);
      await logTaskSlaBreach(task, "COMPLETION");
      processed.push({ taskId: task.id, breachType: "COMPLETION" });
    });
  }
  return { processed };
}
