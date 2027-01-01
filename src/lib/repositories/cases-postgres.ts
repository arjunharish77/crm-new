import { commentDeliveries, type CommentEvents } from "@/lib/case-comment-delivery";
import { randomUUID } from "crypto";
import { heldMessageColumn, TEXT_LEFT_OUT } from "@/lib/server/merged-fields";
import { canUseModule } from "@/lib/module-access";
import { addressSpellings } from "@/lib/lead-identity";
import { execute, query, queryOne, queryAsSystem, type Queryable } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { PhoneValidationError } from "@/lib/phone";
import { tenantPhoneForStorage } from "@/lib/server/phone";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { DatabaseError } from "@/lib/db/errors";
import { assertModuleEnabled, isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { loadAgentLimits } from "@/lib/server/agent-limits";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { aiAuditMark, aiOriginOfRecord, withAiOrigin } from "@/lib/server/ai-origin";
import { entryAuditMark, entryOriginOfRecord, withEntryOrigin } from "@/lib/server/entry-origin";
import { createUserNotification } from "@/lib/server/notifications";
import { enqueueWebhookEvent, type WebhookEventType } from "@/lib/server/webhook-outbox";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
import { lockDefaultOf } from "@/lib/server/one-default";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { requesterFromLead, type CaseCreateOptions } from "@/lib/case-defaults";
import { actorUserId, isSystemActor } from "@/lib/server/system-actor";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { applyFilterCondition } from "@/lib/query-filters";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { applyCaseRecordClause, applyCaseScopeClause, canOpenEveryCase, caseAccessReasons, openableLinkedLead, type CaseAccessUser } from "@/lib/server/case-access";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { hideContactsInText, isFieldHidden, maskCaseForUser, restoreContactsInText, visibleAddress } from "@/lib/server/record-privacy";
import { mayBeHiddenNumber, searchableText } from "@/lib/server/list-filters";
import { auditMetadataFor, userIdForWrite, type ChangeSource } from "@/lib/change-source";
import { openRecordIds } from "@/lib/server/open-links";
import { personName } from "@/lib/person-name";
import { UserError } from "@/lib/user-error";

// Gap checklist Module 16's app event bus, "case" event domain -- previously undelivered since
// no automation-trigger-equivalent hook existed for Case at the time of that pass; confirmed
// real now (this file's own runAutomationsForEvent calls), so wired the same way
// ACTIVITY_CREATED/ACTIVITY_UPDATED already were. Reuses the exact same event name Case's own
// internal automation triggers already use at each call site below (not collapsed to a coarser
// CREATED/UPDATED pair) -- Case's internal vocabulary is already a fixed, bounded, meaningful
// set (9 names), so an external subscriber gets the same real granularity automations do.
async function emitCaseBusEvent(tenantId: string | null, eventType: WebhookEventType, payload: Record<string, unknown>) {
  await enqueueWebhookEvent(tenantId, eventType, payload).catch(() => undefined);
  await enqueueAppEvent(tenantId, eventType, payload).catch(() => undefined);
}

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
};

export async function assertServiceDeskEnabled(user: TenantUser) {
  const tenantId = requireTenantId(user);
  await assertModuleEnabled(tenantId, "SERVICE_DESK", { isPlatformAdmin: user.isPlatformAdmin });
  return tenantId;
}

function isForeignKeyViolation(error: unknown) {
  return error instanceof DatabaseError && error.code === "23503";
}

export const CASE_COLUMNS = `id, "tenantId", "caseNumber", subject, description, "typeId", "statusId", "priorityId", "queueId",
  "ownerId", "requesterName", "requesterEmail", "requesterPhone", "relatedLeadId", "relatedOpportunityId",
  "relatedPartnerId", "slaPolicyId", "firstResponseDueAt", "resolutionDueAt", "firstRespondedAt", "resolvedAt",
  "closedAt", "reopenedCount", "resolutionNotes", "slaPausedAt", "slaPausedTotalMinutes", "createdBy", "createdAt", "updatedAt"`;

// ─── Tenant bootstrap: seeds sensible starter config the first time a tenant touches the
// Service Desk module, mirroring seedDefaultOpportunityType's "new tenant needs at least
// one usable config row" convention -- but lazy (on first access) rather than only at
// tenant-creation time, since this module ships after many tenants already exist. Guarded
// on CaseType existing at all so it only ever runs once. Several people opening the module for the first time together wait
// for each other, so the list is made once; all of it or nothing.
export async function ensureCaseDefaultsForTenant(tenantId: string) {
  const seeded = (client?: Queryable) => queryOne<{ id: string }>('select id from "CaseType" where "tenantId" = $1 limit 1', [tenantId], client);
  if (await seeded()) return;
  await withTransaction({ id: "", tenantId }, async (client) => {
    await lockDefaultOf(client, "case-status", tenantId);
    if (!(await seeded(client))) await addCaseDefaults(tenantId, client);
  });
}

async function addCaseDefaults(tenantId: string, client: Queryable) {
  const now = new Date().toISOString();
  // A workspace that deleted its last case type keeps the lists it has, with their defaults.
  const has = async (table: "CaseStatus" | "CasePriority" | "CaseQueue" | "CaseSlaPolicy") =>
    !!(await queryOne<{ id: string }>(`select id from "${table}" where "tenantId" = $1 and "isDefault" = true limit 1`, [tenantId], client));
  const hasStatus = await has("CaseStatus"), hasPriority = await has("CasePriority");

  await execute(
    `insert into "CaseType" (id, "tenantId", name, description, "order", "isActive", "createdAt", "updatedAt")
     values ($1, $2, 'General Inquiry', null, 0, true, $3, $3)
     on conflict ("tenantId", "name") do nothing`,
    [randomUUID(), tenantId, now],
    client,
  );

  const statuses: Array<[string, string, number, boolean, boolean]> = [
    ["Open", "OPEN", 0, true, false],
    ["In Progress", "PENDING", 1, false, false],
    ["Resolved", "RESOLVED", 2, false, true],
    ["Closed", "CLOSED", 3, false, true],
  ];
  for (const [name, category, order, isDefault, isClosedStatus] of statuses) {
    await execute(
      `insert into "CaseStatus" (id, "tenantId", name, category, "order", "isDefault", "isClosedStatus", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       on conflict ("tenantId", "name") do nothing`,
      [randomUUID(), tenantId, name, category, order, isDefault && !hasStatus, isClosedStatus, now],
      client,
    );
  }

  const priorities: Array<[string, number, string, boolean]> = [
    ["Low", 1, "#94a3b8", false],
    ["Medium", 2, "#60a5fa", true],
    ["High", 3, "#f59e0b", false],
    ["Urgent", 4, "#ef4444", false],
  ];
  for (const [name, level, color, isDefault] of priorities) {
    await execute(
      `insert into "CasePriority" (id, "tenantId", name, level, color, "isDefault", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $7)
       on conflict ("tenantId", "name") do nothing`,
      [randomUUID(), tenantId, name, level, color, isDefault && !hasPriority, now],
      client,
    );
  }

  await execute(
    `insert into "CaseQueue" (id, "tenantId", name, description, "isDefault", "roundRobinCursor", "createdAt", "updatedAt")
     values ($1, $2, 'General', 'Default catch-all queue', $4, -1, $3, $3)
     on conflict ("tenantId", "name") do nothing`,
    [randomUUID(), tenantId, now, !(await has("CaseQueue"))],
    client,
  );

  if (await has("CaseSlaPolicy")) return;
  await execute(
    `insert into "CaseSlaPolicy" (id, "tenantId", name, "caseTypeId", "casePriorityId", "firstResponseMinutes", "resolutionMinutes", "isDefault", "isActive", "createdAt", "updatedAt")
     values ($1, $2, 'Standard SLA', null, null, 60, 1440, true, true, $3, $3)`,
    [randomUUID(), tenantId, now],
    client,
  );
}

async function getDefaultCaseTypeId(tenantId: string, client?: Queryable) {
  const row = await queryOne<{ id: string }>('select id from "CaseType" where "tenantId" = $1 and "isActive" = true order by "order" asc limit 1', [tenantId], client);
  return row?.id ?? null;
}

async function getDefaultCaseStatusId(tenantId: string, client?: Queryable) {
  const preferred = await queryOne<{ id: string }>('select id from "CaseStatus" where "tenantId" = $1 and "isDefault" = true limit 1', [tenantId], client);
  if (preferred) return preferred.id;
  const fallback = await queryOne<{ id: string }>('select id from "CaseStatus" where "tenantId" = $1 order by "order" asc limit 1', [tenantId], client);
  return fallback?.id ?? null;
}

async function getDefaultCasePriorityId(tenantId: string, client?: Queryable) {
  const preferred = await queryOne<{ id: string }>('select id from "CasePriority" where "tenantId" = $1 and "isDefault" = true limit 1', [tenantId], client);
  if (preferred) return preferred.id;
  const fallback = await queryOne<{ id: string }>('select id from "CasePriority" where "tenantId" = $1 order by level asc limit 1', [tenantId], client);
  return fallback?.id ?? null;
}

async function isStatusClosed(tenantId: string, statusId: string | null, client?: Queryable) {
  if (!statusId) return false;
  const row = await queryOne<{ isClosedStatus: boolean }>('select "isClosedStatus" from "CaseStatus" where "tenantId" = $1 and id = $2', [tenantId, statusId], client);
  return row?.isClosedStatus ?? false;
}

// Picks the most specific active SLA policy for a type+priority combination: a policy
// scoped to both wins over one scoped to just one, which wins over a tenant-wide default
// (both fields null). A policy whose non-null field doesn't match is disqualified outright.
async function resolveSlaPolicyForCase(tenantId: string, typeId: string, priorityId: string, client?: Queryable) {
  const policies = await query<any>('select * from "CaseSlaPolicy" where "tenantId" = $1 and "isActive" = true', [tenantId], client);
  let best: any = null;
  let bestScore = -1;
  for (const policy of policies) {
    if (policy.caseTypeId && policy.caseTypeId !== typeId) continue;
    if (policy.casePriorityId && policy.casePriorityId !== priorityId) continue;
    const score = (policy.caseTypeId ? 1 : 0) + (policy.casePriorityId ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = policy;
    }
  }
  return best;
}

async function nextCaseNumber(tenantId: string, client: TransactionClient) {
  // Advisory lock scoped to this transaction serializes concurrent case creates for the
  // same tenant, same shape as the round-robin cursor race fix in distribution-engine.ts --
  // without it, two concurrent creates could both read the same max(caseNumber) and collide
  // on the unique ("tenantId", "caseNumber") constraint.
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [`case-number:${tenantId}`]);
  const row = await queryOne<{ next: number }>('select coalesce(max("caseNumber"), 0) + 1 as next from "Case" where "tenantId" = $1', [tenantId], client);
  return row?.next ?? 1;
}

async function assignFromQueueRoundRobin(tenantId: string, queueId: string, client: TransactionClient) {
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [`case-queue:${queueId}`]);
  // The cursor is a place in this list, so the list keeps one order.
  const members = await query<{ userId: string }>('select "userId" from "CaseQueueMembership" where "tenantId" = $1 and "queueId" = $2 order by "createdAt", "userId"', [tenantId, queueId], client);
  if (members.length === 0) return null;

  const queueRow = await queryOne<{ roundRobinCursor: number }>('select "roundRobinCursor" from "CaseQueue" where "tenantId" = $1 and id = $2', [tenantId, queueId], client);
  const cursor = queueRow?.roundRobinCursor ?? -1;
  // Agent capacity (agent-limits.ts): the next member who is free, or simply the next one when nobody is.
  const limits = await loadAgentLimits(tenantId, members.map((member) => member.userId), client);
  const inTurn = members.map((_, step) => (cursor + 1 + step) % members.length);
  const nextIndex = limits.free(inTurn, (index) => members[index].userId)[0];
  await execute('update "CaseQueue" set "roundRobinCursor" = $1, "updatedAt" = $2 where "tenantId" = $3 and id = $4', [nextIndex, new Date().toISOString(), tenantId, queueId], client);
  return members[nextIndex].userId;
}

async function writeCaseAuditLog(
  client: Queryable | undefined,
  tenantId: string,
  user: TenantUser,
  action: string,
  caseId: string,
  before: unknown,
  after: unknown,
) {
  // AuditLog.userId must be a real User. System work (inbound messages, worker jobs) is
  // recorded against the case owner, else the workspace's first active user, and marked as
  // done by the system (the same rule as app writes and message activities).
  let userId: string | null = isSystemActor(user) ? null : user.id;
  // What it was made with, when it wasn't the person alone (their AI app, an AI agent, an API key).
  let metadata: Record<string, unknown> | null = auditMetadataFor(user as { changeSource?: ChangeSource | null });
  const ai = aiAuditMark((user as { changeSource?: ChangeSource | null }).changeSource);
  if (ai) metadata = { ...metadata, ...ai };
  const entry = entryAuditMark();
  if (entry) metadata = { ...metadata, ...entry };
  if (!userId) {
    const fallback = await queryOne<{ id: string }>(
      `select coalesce(
         (select u.id from "Case" c join "User" u on u.id = c."ownerId" and u."tenantId" = c."tenantId" where c."tenantId" = $1 and c.id = $2),
         (select id from "User" where "tenantId" = $1 and "deletedAt" is null order by "createdAt" asc limit 1)) as id`,
      [tenantId, caseId], client,
    );
    if (!fallback?.id) return;
    userId = fallback.id;
    metadata = { ...metadata, actor: "SYSTEM" };
  }
  await execute(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
     values ($1, $2, $3, $4, 'CASE', $5, $6, $7, null, $8, $9)`,
    [randomUUID(), tenantId, userId, action, caseId, before, after, metadata, new Date().toISOString()],
    client,
  );
}

// ─── Case CRUD ──────────────────────────────────────────────────────────────────────────

export type CaseFilters = {
  // Only these, for a file of the ticked rows.
  ids?: readonly string[] | null;
  statusId?: string | null;
  priorityId?: string | null;
  // An id, or "none" for cases without one; ownerId also takes "me".
  queueId?: string | null;
  ownerId?: string | null;
  typeId?: string | null;
  // The owner's team. Matches nothing for someone who may not filter by team.
  teamId?: string | null;
  // "open" (no closed date) or "closed"; anything else is no filter.
  state?: string | null;
  // The first and last day it was created, YYYY-MM-DD in the workspace's time zone.
  createdFrom?: string | null;
  createdTo?: string | null;
  // Cases linked to this lead or opportunity; blank means no filter.
  leadId?: string | null;
  opportunityId?: string | null;
  // Only cases past a due date that hasn't been met: what the SLA job calls a breach (processCaseSlaEscalations).
  late?: boolean;
  // Free text: matches the subject, the requester's name or email, or the case number ("#42" or "42").
  q?: string | null;
  sort?: { id: string; desc: boolean } | null;
  page?: number;
  limit?: number;
};

// Whitelisted sort columns; anything else is newest first. Statuses, priorities and queues sort by
// the workspace's own order, not by id.
const CASE_SORTS: Record<string, string> = {
  caseNumber: '"caseNumber"',
  statusId: '(select s."order" from "CaseStatus" s where s.id = "Case"."statusId")',
  priorityId: '(select p.level from "CasePriority" p where p.id = "Case"."priorityId")',
  queueId: '(select lower(q.name) from "CaseQueue" q where q.id = "Case"."queueId")',
  ownerId: '(select lower(coalesce(u.name, u.email)) from "User" u where u.id = "Case"."ownerId")',
  resolutionDueAt: '"resolutionDueAt"',
  createdAt: '"createdAt"',
};

function wholeNumber(value: number | undefined, fallback: number) {
  return Number.isFinite(value) ? Math.trunc(value as number) : fallback;
}

// Only the cases this person can open (case-access.ts), under these filters. Placeholders from $1.
async function caseListWhere(user: TenantUser, tenantId: string, filters: CaseFilters): Promise<{ clauses: string[]; values: unknown[] }> {
  const clauses = ['"tenantId" = $1'];
  const values: unknown[] = [tenantId];
  applyCaseScopeClause(clauses, values, user as CaseAccessUser, 1);
  for (const [column, value] of [
    ['"statusId"', filters.statusId],
    ['"priorityId"', filters.priorityId],
    ['"queueId"', filters.queueId],
    ['"ownerId"', filters.ownerId === "me" ? user.id : filters.ownerId],
    ['"typeId"', filters.typeId],
  ] as const) {
    if (value === "none") clauses.push(`${column} is null`);
    else if (value) {
      values.push(value);
      clauses.push(`${column} = $${values.length}`);
    }
  }

  if (filters.ids) { values.push([...filters.ids]); clauses.push(`id = any($${values.length}::text[])`); }
  if (filters.teamId) {
    if (canFilterByOwnerTeam(user)) {
      values.push(filters.teamId);
      clauses.push(`"ownerId" in (select owner.id from "User" owner where owner."tenantId" = $1 and owner."teamId"::text = $${values.length})`);
    } else clauses.push("false");
  }
  if (filters.state === "open") clauses.push('"closedAt" is null');
  else if (filters.state === "closed") clauses.push('"closedAt" is not null');
  if (filters.late) {
    clauses.push(`"slaPausedAt" is null and "statusId" in (select open.id from "CaseStatus" open where open."tenantId" = $1 and open."isClosedStatus" = false)
      and (("firstRespondedAt" is null and "firstResponseDueAt" <= now()) or ("resolvedAt" is null and "resolutionDueAt" <= now()))`);
  }
  const isDay = (value?: string | null): value is string => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (isDay(filters.createdFrom) || isDay(filters.createdTo)) {
    const days = [isDay(filters.createdFrom) ? filters.createdFrom : "1970-01-01", isDay(filters.createdTo) ? filters.createdTo : "2999-12-31"];
    applyFilterCondition(clauses, values, "createdAt", "between", days, "date", await getTenantTimeZone(tenantId));
  }

  const leadId = filters.leadId?.trim();
  if (leadId) applyCaseRecordClause(clauses, values, user as CaseAccessUser, 1, "LEAD", leadId);
  const opportunityId = filters.opportunityId?.trim();
  if (opportunityId) applyCaseRecordClause(clauses, values, user as CaseAccessUser, 1, "OPPORTUNITY", opportunityId);

  const search = filters.q?.trim();
  if (search) {
    values.push(`%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`);
    const pattern = values.length;
    const number = /^#?(\d{1,9})$/.exec(search)?.[1];
    if (number) values.push(Number(number));
    // Hidden fields aren't searched, so a search can't confirm a name, email or number (23 Dec 2026).
    const searched = [
      `$${pattern}::text is null`,
      !mayBeHiddenNumber(user as any, search) && `${searchableText(user as any, "subject")} ilike $${pattern}`,
      !isFieldHidden(user as any, "leads", "name") && `${searchableText(user as any, `coalesce("requesterName", '')`)} ilike $${pattern}`,
      !isFieldHidden(user as any, "leads", "email") && `coalesce("requesterEmail", '') ilike $${pattern}`,
      number && `"caseNumber" = $${values.length}`,
    ].filter(Boolean);
    clauses.push(`(${searched.join(" or ")})`);
  }
  return { clauses, values };
}

/** What "Select all matching" selects: the ids behind the list's own filters, `most` of them, newest first. */
export async function caseIdsForTenant(user: TenantUser, filters: CaseFilters, most: number): Promise<{ ids: string[]; truncated: boolean; cap: number }> {
  const { clauses, values } = await caseListWhere(user, await assertServiceDeskEnabled(user), filters);
  const rows = await query<{ id: string }>(`select id from "Case" where ${clauses.join(" and ")} order by "createdAt" desc, id limit $${values.length + 1}`, [...values, most + 1]);
  return { ids: rows.slice(0, most).map((row) => row.id), truncated: rows.length > most, cap: most };
}

export async function listCasesForTenant(user: TenantUser, filters: CaseFilters = {}) {
  const tenantId = await assertServiceDeskEnabled(user);
  const { clauses, values } = await caseListWhere(user, tenantId, filters);
  const page = Math.max(1, wholeNumber(filters.page, 1));
  const limit = Math.min(200, Math.max(1, wholeNumber(filters.limit, 25)));
  const offset = (page - 1) * limit;
  const sortColumn = filters.sort && Object.hasOwn(CASE_SORTS, filters.sort.id) ? CASE_SORTS[filters.sort.id] : null;
  const orderBy = sortColumn ? `${sortColumn} ${filters.sort!.desc ? "desc" : "asc"} nulls last, "createdAt" desc, id` : '"createdAt" desc, id';

  const [data, totalRow] = await Promise.all([
    query<any>(
      `select ${CASE_COLUMNS} from "Case" where ${clauses.join(" and ")} order by ${orderBy} limit $${values.length + 1} offset $${values.length + 2}`,
      [...values, limit, offset],
    ),
    queryOne<{ count: number }>(`select count(*)::int as count from "Case" where ${clauses.join(" and ")}`, values),
  ]);

  return { data: data.map((row: any) => maskCaseForUser(user as any, row)), meta: { total: totalRow?.count ?? 0, page, limit } };
}

// What was sent or came in around this case, to say of each comment whether it reached the requester.
/** The portal a case came from, when the person can read its answers there (src/lib/server/portals/messages.ts). */
const casePortal = (tenantId: string, caseId: string) => queryOne<{ name: string; askedAt: Date }>(`select p.name, m."createdAt" as "askedAt" from "PortalMessage" m join "Portal" p on p."tenantId" = m."tenantId" and p.id = m."portalId" where m."tenantId" = $1 and m."caseId" = $2 and m."from" = 'PERSON' order by m."createdAt" limit 1`, [tenantId, caseId]);

async function commentEvents(tenantId: string, row: { id: string; relatedLeadId: string | null }, askedOnPortalAt: Date | null): Promise<CommentEvents> {
  const message = `o."createdBy" as by, o.status, o."createdAt" from "CommunicationOutbox" o where o."tenantId" = $1`;
  const [received, macroMessages, approvals, leadEmails] = await Promise.all([
    query<{ commentId: string }>(`select "commentId" from "CaseInboundMessage" where "tenantId" = $1 and "caseId" = $2 and "commentId" is not null union all select "caseMessageId" from "PortalMessage" where "tenantId" = $1 and "caseId" = $2 and "from" = 'PERSON' and "caseMessageId" is not null`, [tenantId, row.id]),
    query<any>(`select ${message} and o."entityType" = 'CASE' and o."entityId" = $2 and o."sourceType" = 'CASE_MACRO' and o."sourceId" is not null order by o."createdAt"`, [tenantId, row.id]),
    query<any>(`select "requestedBy" as by, status, "createdAt" from "PrivilegedActionRequest" where "tenantId" = $1 and "targetType" = 'CASE' and "targetId" = $2 and "actionType" = 'CASE_MACRO_EXTERNAL_REPLY' order by "createdAt"`, [tenantId, row.id]),
    row.relatedLeadId
      ? query<any>(`select ${message} and o."entityType" = 'LEAD' and o."entityId" = $2 and o.channel = 'EMAIL' and o."createdBy" in (select "authorId" from "CaseComment" where "tenantId" = $1 and "caseId" = $3 and not "isInternal") order by o."createdAt"`, [tenantId, row.relatedLeadId, row.id])
      : [],
  ]);
  return { received: received.map((item) => item.commentId), macroMessages, approvals, leadEmails, askedOnPortalAt };
}

// Null for a missing case and for one this person can't open. `viewerAccess` says why they can
// open it, `openLeadId` is the lead to link to (the surviving one after a merge; null when they
// can't open it).
export async function getCaseForTenant(user: TenantUser, id: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  const clauses = ['"tenantId" = $1', "id = $2"];
  const values: unknown[] = [tenantId, id];
  applyCaseScopeClause(clauses, values, user as CaseAccessUser, 1);
  const row = await queryOne<any>(`select ${CASE_COLUMNS} from "Case" where ${clauses.join(" and ")} limit 1`, values);
  if (!row) return null;

  const [viewerAccess, openLead, portal, comments, assignmentLog] = await Promise.all([
    caseAccessReasons(user as CaseAccessUser, row),
    openableLinkedLead(user as CaseAccessUser, row.relatedLeadId),
    casePortal(tenantId, id),
    query<any>('select id, "tenantId", "caseId", "authorId", body, "isInternal", "createdAt" from "CaseComment" where "tenantId" = $1 and "caseId" = $2 order by "createdAt" asc', [tenantId, id]),
    query<any>('select id, "tenantId", "caseId", "assignedToId", "assignedById", "queueId", reason, "assignedAt" from "CaseAssignmentLog" where "tenantId" = $1 and "caseId" = $2 order by "assignedAt" desc', [tenantId, id]),
  ]);

  const deliveries = comments.some((comment) => !comment.isInternal) ? commentDeliveries(comments as any[], await commentEvents(tenantId, row, portal?.askedAt ?? null)) : null;
  const told = comments.map((comment) => ({ ...comment, delivery: deliveries?.get(comment.id) ?? null }));
  return maskCaseForUser(user as any, { ...row, comments: told, assignmentLog, viewerAccess, openLeadId: openLead?.id ?? null, portalName: portal?.name ?? null });
}

export type CreateCaseInput = {
  subject: string;
  description?: string | null;
  typeId?: string | null;
  priorityId?: string | null;
  statusId?: string | null;
  queueId?: string | null;
  ownerId?: string | null;
  requesterName?: string | null;
  requesterEmail?: string | null;
  requesterPhone?: string | null;
  relatedLeadId?: string | null;
  relatedOpportunityId?: string | null;
  relatedPartnerId?: string | null;
};

// Best effort: E.164 when the requester's number parses, the trimmed text when it doesn't (an
// inbound SMS/WhatsApp sender can be a short code).
export async function caseRequesterPhone(tenantId: string, value: unknown, client?: Queryable) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  try {
    return (await tenantPhoneForStorage(tenantId, text, client)) ?? text;
  } catch (error) {
    // Only a number that can't be read; a database failure is not a short code.
    if (!(error instanceof PhoneValidationError)) throw error;
    return text;
  }
}

// User-initiated creates only (the API route): a lead or opportunity the caller can't open is
// refused, with the same error for "missing" and "hidden". System callers (automations, inbound
// email) skip this: they run as a workspace actor and createCaseForTenant must keep working.
export async function assertCaseLinksVisible(user: TenantUser, input: Pick<CreateCaseInput, "relatedLeadId" | "relatedOpportunityId">) {
  // The role's level for the module too, which the record's own function leaves to its route (27 Dec 2026).
  if (input.relatedLeadId && (!canUseModule(user as any, "leads", "read") || !(await getLeadForTenant(user, input.relatedLeadId).catch(() => null)))) throw new Error("CASE_LINK_NOT_ACCESSIBLE");
  if (input.relatedOpportunityId && (!canUseModule(user as any, "opportunities", "read") || !(await getOpportunityForTenant(user, input.relatedOpportunityId).catch(() => null)))) throw new Error("CASE_LINK_NOT_ACCESSIBLE");
}

// Also for the API route only: a case with no owner, no queue and no lead is for admins alone, so
// someone else creating one would lose it on saving. They become its owner instead.
export async function withCreatorAsOwnerIfUnreachable(user: TenantUser, input: CreateCaseInput): Promise<CreateCaseInput> {
  if (input.ownerId || input.queueId || canOpenEveryCase(user as CaseAccessUser)) return input;
  let leadId = input.relatedLeadId || null;
  if (!leadId && input.relatedOpportunityId) {
    leadId = (await getOpportunityForTenant(user, input.relatedOpportunityId).catch(() => null))?.leadId ?? null;
  }
  if (leadId && (await openableLinkedLead(user as CaseAccessUser, leadId))) return input;
  return { ...input, ownerId: user.id };
}

// A chosen type, priority, status, queue or owner must be this workspace's: ids are global keys, and the
// database only checks that the row exists. Inactive types are not refused: an inbound address may still
// default to one, and losing that email is worse.
async function assertOwnChoices(tenantId: string, input: Partial<Record<"typeId" | "priorityId" | "statusId" | "queueId" | "ownerId", string | null>>) {
  for (const [table, id] of [["CaseType", input.typeId], ["CasePriority", input.priorityId], ["CaseStatus", input.statusId], ["CaseQueue", input.queueId], ["User", input.ownerId]] as const) {
    if (id && !(await queryOne(`select id from "${table}" where "tenantId" = $1 and id = $2`, [tenantId, id]))) throw new Error("CASE_CONFIG_INVALID");
  }
}

export async function createCaseForTenant(user: TenantUser, rawInput: CreateCaseInput) {
  let input = rawInput;
  const tenantId = await assertServiceDeskEnabled(user);
  if (!input.subject?.trim()) throw new Error("CASE_SUBJECT_REQUIRED");

  await ensureCaseDefaultsForTenant(tenantId);

  const typeId = input.typeId || (await getDefaultCaseTypeId(tenantId));
  const priorityId = input.priorityId || (await getDefaultCasePriorityId(tenantId));
  const statusId = input.statusId || (await getDefaultCaseStatusId(tenantId));
  if (!typeId || !priorityId || !statusId) throw new Error("CASE_CONFIG_MISSING");
  await assertOwnChoices(tenantId, input);

  // An opportunity's case is also its lead's case, and the lead is the requester unless someone
  // else was named. Lookups use the caller's record access and field masking; a record the caller
  // can't see fills nothing (the ids are kept as given).
  if (input.relatedOpportunityId && !input.relatedLeadId) {
    const opportunity = await getOpportunityForTenant(user, input.relatedOpportunityId).catch(() => null);
    if (opportunity?.leadId) input = { ...input, relatedLeadId: opportunity.leadId };
  }
  if (input.relatedLeadId && !input.requesterName?.trim()) {
    const lead = canUseModule(user as any, "leads", "read") ? await getLeadForTenant(user, input.relatedLeadId).catch(() => null) : null;
    input = requesterFromLead(input, lead);
  }

  const created = await withTransaction(user, async (client) => {
    const caseNumber = await nextCaseNumber(tenantId, client);
    const slaPolicy = await resolveSlaPolicyForCase(tenantId, typeId, priorityId, client);
    const now = new Date();
    const nowIso = now.toISOString();
    const firstResponseDueAt = slaPolicy ? new Date(now.getTime() + slaPolicy.firstResponseMinutes * 60_000).toISOString() : null;
    const resolutionDueAt = slaPolicy ? new Date(now.getTime() + slaPolicy.resolutionMinutes * 60_000).toISOString() : null;

    const explicitOwnerId = input.ownerId || null;
    const queueId = input.queueId || null;
    const ownerId = explicitOwnerId || (queueId ? await assignFromQueueRoundRobin(tenantId, queueId, client) : null);

    const id = randomUUID();
    const row = await queryOne<any>(
      `insert into "Case" (
        id, "tenantId", "caseNumber", subject, description, "typeId", "statusId", "priorityId", "queueId", "ownerId",
        "requesterName", "requesterEmail", "requesterPhone", "relatedLeadId", "relatedOpportunityId", "relatedPartnerId",
        "slaPolicyId", "firstResponseDueAt", "resolutionDueAt", "reopenedCount", "createdBy", "createdAt", "updatedAt"
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,0,$20,$21,$21)
      returning ${CASE_COLUMNS}`,
      [
        id, tenantId, caseNumber, input.subject.trim(), input.description || null, typeId, statusId, priorityId, queueId, ownerId,
        input.requesterName || null, input.requesterEmail || null, await caseRequesterPhone(tenantId, input.requesterPhone, client),
        input.relatedLeadId || null, input.relatedOpportunityId || null, input.relatedPartnerId || null,
        slaPolicy?.id ?? null, firstResponseDueAt, resolutionDueAt, actorUserId(user), nowIso,
      ],
      client,
    );
    if (!row) throw new Error("CASE_INSERT_FAILED");

    if (ownerId) {
      await execute(
        `insert into "CaseAssignmentLog" (id, "tenantId", "caseId", "assignedToId", "assignedById", "queueId", reason, "assignedAt")
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), tenantId, id, ownerId, explicitOwnerId ? actorUserId(user) : null, queueId, explicitOwnerId ? "Assigned at creation" : "Queue round robin", nowIso],
        client,
      );
    }

    await writeCaseAuditLog(client, tenantId, user, "CREATE", id, null, row);
    return row;
  });

  await runAutomationsForEvent(user, "CASE_CREATED", "CASE", created.id, created).catch(() => undefined);
  await emitCaseBusEvent(user.tenantId, "CASE_CREATED", created);
  if (created.ownerId) {
    await runAutomationsForEvent(user, "CASE_ASSIGNED", "CASE", created.id, created).catch(() => undefined);
    await emitCaseBusEvent(user.tenantId, "CASE_ASSIGNED", created);
  }

  return created;
}

export type UpdateCaseInput = Partial<{
  subject: string;
  description: string | null;
  typeId: string;
  priorityId: string;
  statusId: string;
  queueId: string | null;
  resolutionNotes: string | null;
}>;

export async function updateCaseForTenant(user: TenantUser, id: string, input: UpdateCaseInput) {
  const tenantId = await assertServiceDeskEnabled(user);
  const existing = await queryOne<any>(`select ${CASE_COLUMNS} from "Case" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, id]);
  if (!existing) return null;
  await assertOwnChoices(tenantId, { typeId: input.typeId, priorityId: input.priorityId, queueId: input.queueId });

  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of ["subject", "description", "typeId", "priorityId", "queueId", "resolutionNotes"] as const) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  // Someone who saw "[number hidden]" in the text sends that back: the stored number stays.
  for (const key of ["subject", "description", "resolutionNotes"] as const) {
    if (typeof patch[key] === "string") patch[key] = restoreContactsInText(user as any, existing[key], patch[key] as string);
  }

  let statusEventType: string | null = null;
  if (input.statusId !== undefined && input.statusId !== existing.statusId) {
    const newStatus = await queryOne<any>('select * from "CaseStatus" where "tenantId" = $1 and id = $2', [tenantId, input.statusId]);
    if (!newStatus) throw new Error("CASE_STATUS_NOT_FOUND");
    const wasClosed = await isStatusClosed(tenantId, existing.statusId);
    patch.statusId = input.statusId;
    if (newStatus.isClosedStatus) {
      // From one closed status to another, the time it was solved stays.
      patch.resolvedAt = (wasClosed && existing.resolvedAt) || new Date().toISOString();
      patch.closedAt = new Date().toISOString();
      statusEventType = "CASE_RESOLVED";
    } else {
      // An open case isn't solved: its deadline counts again, and closing it later sets a new time. Also for
      // a case that kept its old time from a reopening before 27 Dec 2026.
      patch.resolvedAt = null;
      patch.closedAt = null;
      if (wasClosed) patch.reopenedCount = Number(existing.reopenedCount ?? 0) + 1;
      statusEventType = wasClosed ? "CASE_REOPENED" : "CASE_STATUS_CHANGED";
    }
  }

  const columns = Object.keys(patch);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const updated = await queryOne<any>(
    `update "Case" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning ${CASE_COLUMNS}`,
    [...columns.map((column) => patch[column]), tenantId, id],
  );
  if (!updated) return null;

  await writeCaseAuditLog(undefined, tenantId, user, "UPDATE", id, existing, updated);
  const busEventType = (statusEventType ?? "CASE_UPDATED") as WebhookEventType;
  await runAutomationsForEvent(user, busEventType, "CASE", id, updated).catch(() => undefined);
  await emitCaseBusEvent(user.tenantId, busEventType, updated);

  return updated;
}

export async function addCommentToCase(user: TenantUser, caseId: string, input: { body: string; isInternal?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  const body = input.body?.trim();
  if (!body) throw new Error("CASE_COMMENT_BODY_REQUIRED");

  const existing = await queryOne<any>(`select ${CASE_COLUMNS} from "Case" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, caseId]);
  if (!existing) return null;

  const isInternal = input.isInternal !== false;
  const now = new Date().toISOString();
  const comment = await queryOne<any>(
    `insert into "CaseComment" (id, "tenantId", "caseId", "authorId", body, "isInternal", "createdAt")
     values ($1,$2,$3,$4,$5,$6,$7)
     returning id, "tenantId", "caseId", "authorId", body, "isInternal", "createdAt"`,
    // What the requester wrote on a portal isn't any colleague's.
    [randomUUID(), tenantId, caseId, (user as { changeSource?: ChangeSource | null }).changeSource?.kind === "PORTAL" ? null : actorUserId(user), body, isInternal, now],
  );
  if (!comment) throw new Error("CASE_COMMENT_INSERT_FAILED");

  // A comment that isn't an internal note counts as the first reply, though saving it sends nothing: the
  // person may have answered by phone (owner, 27 Dec 2026). The case page says both. An internal note never counts,
  // and nor does what no colleague wrote: the requester's next message, an automation's or an AI agent's comment.
  if (!isInternal && !existing.firstRespondedAt && userIdForWrite(user)) {
    await execute('update "Case" set "firstRespondedAt" = $1, "updatedAt" = $1 where "tenantId" = $2 and id = $3', [now, tenantId, caseId], undefined);
  }

  await runAutomationsForEvent(user, "CASE_COMMENTED", "CASE", caseId, { ...existing, comment }).catch(() => undefined);
  await emitCaseBusEvent(user.tenantId, "CASE_COMMENTED", { ...existing, comment });
  return comment;
}

// Governed manual reassignment -- requires a reason, writes the real per-decision log
// (CaseAssignmentLog + AuditLog), and notifies the previous owner. Mirrors
// reassignRecordOwner in distribution-engine.ts (Priority Module 3).
export async function assignCaseToUser(user: TenantUser, caseId: string, input: { newOwnerId: string; reason: string; tellPreviousOwner?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  const reason = input.reason?.trim();
  if (!reason) throw new Error("CASE_ASSIGNMENT_REASON_REQUIRED");
  if (!input.newOwnerId) throw new Error("CASE_ASSIGNMENT_TARGET_REQUIRED");

  const existing = await queryOne<any>(`select ${CASE_COLUMNS} from "Case" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, caseId]);
  if (!existing) return null;

  const newOwner = await queryOne<any>('select id, name, email from "User" where "tenantId" = $1 and id = $2 limit 1', [tenantId, input.newOwnerId]);
  if (!newOwner) throw new Error("CASE_ASSIGNMENT_TARGET_NOT_FOUND");

  const previousOwnerId = (existing.ownerId as string | null) ?? null;
  const now = new Date().toISOString();
  const updated = await queryOne<any>(
    `update "Case" set "ownerId" = $1, "updatedAt" = $2 where "tenantId" = $3 and id = $4 returning ${CASE_COLUMNS}`,
    [newOwner.id, now, tenantId, caseId],
  );
  if (!updated) return null;

  await execute(
    `insert into "CaseAssignmentLog" (id, "tenantId", "caseId", "assignedToId", "assignedById", "queueId", reason, "assignedAt")
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [randomUUID(), tenantId, caseId, newOwner.id, actorUserId(user), existing.queueId, reason, now],
  );
  await writeCaseAuditLog(undefined, tenantId, user, "UPDATE", caseId, existing, updated);

  if (input.tellPreviousOwner !== false && previousOwnerId && previousOwnerId !== newOwner.id && previousOwnerId !== user.id) {
    await createUserNotification({
      tenantId,
      userId: previousOwnerId,
      title: "Case reassigned",
      message: `Case #${existing.caseNumber} "${existing.subject}" was reassigned to ${personName(newOwner, "another user")}. Reason: ${reason}`,
      data: { entityType: "CASE", entityId: caseId, caseId },
      category: "CASES",
    }).catch(() => undefined);
  }

  await runAutomationsForEvent(user, "CASE_ASSIGNED", "CASE", caseId, updated).catch(() => undefined);
  await emitCaseBusEvent(user.tenantId, "CASE_ASSIGNED", updated);
  return updated;
}

// ─── Settings: types, statuses, priorities, queues, SLA policies ─────────────────────────

export async function listCaseTypesForTenant(user: TenantUser) {
  const tenantId = await assertServiceDeskEnabled(user);
  await ensureCaseDefaultsForTenant(tenantId);
  return query<any>('select id, "tenantId", name, description, "order", "isActive", "createdAt", "updatedAt" from "CaseType" where "tenantId" = $1 order by "order" asc', [tenantId]);
}

export async function createCaseTypeForTenant(user: TenantUser, input: { name: string; description?: string | null; order?: number }) {
  const tenantId = await assertServiceDeskEnabled(user);
  if (!input.name?.trim()) throw new UserError("CASE_TYPE_NAME_REQUIRED", "Give the case type a name.");
  const now = new Date().toISOString();
  return queryOne<any>(
    `insert into "CaseType" (id, "tenantId", name, description, "order", "isActive", "createdAt", "updatedAt")
     values ($1,$2,$3,$4,$5,true,$6,$6) returning id, "tenantId", name, description, "order", "isActive", "createdAt", "updatedAt"`,
    [randomUUID(), tenantId, input.name.trim(), input.description || null, input.order ?? 0, now],
  );
}

export async function updateCaseTypeForTenant(user: TenantUser, id: string, input: { name?: string; description?: string | null; order?: number; isActive?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (input.name !== undefined) patch.name = input.name.trim();
  if (input.description !== undefined) patch.description = input.description;
  if (input.order !== undefined) patch.order = input.order;
  if (input.isActive !== undefined) patch.isActive = input.isActive;
  const columns = Object.keys(patch);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  return queryOne<any>(
    `update "CaseType" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning id, "tenantId", name, description, "order", "isActive", "createdAt", "updatedAt"`,
    [...columns.map((column) => patch[column]), tenantId, id],
  );
}

export async function deleteCaseTypeForTenant(user: TenantUser, id: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  try {
    await execute('delete from "CaseType" where "tenantId" = $1 and id = $2', [tenantId, id]);
  } catch (error) {
    if (isForeignKeyViolation(error)) throw new Error("CASE_TYPE_IN_USE");
    throw error;
  }
}

export async function listCaseStatusesForTenant(user: TenantUser) {
  const tenantId = await assertServiceDeskEnabled(user);
  await ensureCaseDefaultsForTenant(tenantId);
  return query<any>('select id, "tenantId", name, category, "order", "isDefault", "isClosedStatus", "createdAt", "updatedAt" from "CaseStatus" where "tenantId" = $1 order by "order" asc', [tenantId]);
}

async function clearOtherDefaultCaseStatuses(tenantId: string, client: Queryable, exceptId?: string) {
  await lockDefaultOf(client, "case-status", tenantId);
  const clauses = ['"tenantId" = $1', '"isDefault" = true'];
  const values: unknown[] = [tenantId];
  if (exceptId) {
    values.push(exceptId);
    clauses.push(`id <> $${values.length}`);
  }
  await execute(`update "CaseStatus" set "isDefault" = false where ${clauses.join(" and ")}`, values, client);
}

export async function createCaseStatusForTenant(user: TenantUser, input: { name: string; category: string; order?: number; isDefault?: boolean; isClosedStatus?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  if (!input.name?.trim()) throw new UserError("CASE_STATUS_NAME_REQUIRED", "Give the status a name.");
  const isDefault = input.isDefault === true;
  const now = new Date().toISOString();
  return withTransaction(user, async (client) => {
    if (isDefault) await clearOtherDefaultCaseStatuses(tenantId, client);
    return queryOne<any>(
      `insert into "CaseStatus" (id, "tenantId", name, category, "order", "isDefault", "isClosedStatus", "createdAt", "updatedAt")
       values ($1,$2,$3,$4,$5,$6,$7,$8,$8) returning id, "tenantId", name, category, "order", "isDefault", "isClosedStatus", "createdAt", "updatedAt"`,
      [randomUUID(), tenantId, input.name.trim(), input.category, input.order ?? 0, isDefault, input.isClosedStatus === true, now],
      client,
    );
  });
}

export async function updateCaseStatusForTenant(user: TenantUser, id: string, input: { name?: string; category?: string; order?: number; isDefault?: boolean; isClosedStatus?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of ["name", "category", "order", "isDefault", "isClosedStatus"] as const) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  const columns = Object.keys(patch);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  return withTransaction(user, async (client) => {
    if (input.isDefault === true) {
      // One that isn't there must not take the default away from the one that is.
      if (!(await queryOne('select id from "CaseStatus" where "tenantId" = $1 and id = $2', [tenantId, id], client))) return null;
      await clearOtherDefaultCaseStatuses(tenantId, client, id);
    }
    return queryOne<any>(
      `update "CaseStatus" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning id, "tenantId", name, category, "order", "isDefault", "isClosedStatus", "createdAt", "updatedAt"`,
      [...columns.map((column) => patch[column]), tenantId, id],
      client,
    );
  });
}

export async function deleteCaseStatusForTenant(user: TenantUser, id: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  try {
    await execute('delete from "CaseStatus" where "tenantId" = $1 and id = $2', [tenantId, id]);
  } catch (error) {
    if (isForeignKeyViolation(error)) throw new Error("CASE_STATUS_IN_USE");
    throw error;
  }
}

export async function listCasePrioritiesForTenant(user: TenantUser) {
  const tenantId = await assertServiceDeskEnabled(user);
  await ensureCaseDefaultsForTenant(tenantId);
  return query<any>('select id, "tenantId", name, level, color, "isDefault", "createdAt", "updatedAt" from "CasePriority" where "tenantId" = $1 order by level asc', [tenantId]);
}

// Read-only config any service-desk user may see (Cases list filters, case detail, create dialog):
// names and flags only. Admins keep the full, editable lists at the admin endpoints.
// `isMember` says whether this person is in the queue: a case they put in another queue may leave
// their own list, and the forms say so before saving.
export async function listCaseCreateOptions(user: TenantUser): Promise<Omit<CaseCreateOptions, "queues"> & { queues:Array<{ id: string; name: string; isMember: boolean }> }> {
  const tenantId = await assertServiceDeskEnabled(user);
  await ensureCaseDefaultsForTenant(tenantId);
  const types = await query<{ id: string; name: string }>('select id, name from "CaseType" where "tenantId" = $1 and "isActive" = true order by "order" asc, name', [tenantId]);
  const priorities = await query<{ id: string; name: string; level: number }>('select id, name, level from "CasePriority" where "tenantId" = $1 order by level asc', [tenantId]);
  const statuses = await query<{ id: string; name: string; category: string; isClosedStatus: boolean }>('select id, name, category, "isClosedStatus" from "CaseStatus" where "tenantId" = $1 order by "order" asc', [tenantId]);
  const queues = await query<{ id: string; name: string; isMember: boolean }>(
    `select q.id, q.name, exists (select 1 from "CaseQueueMembership" m where m."tenantId" = q."tenantId" and m."queueId" = q.id and m."userId" = $2) as "isMember"
     from "CaseQueue" q where q."tenantId" = $1 order by q.name asc`,
    [tenantId, user.id],
  );
  return { types, priorities, statuses, queues, defaultTypeId: await getDefaultCaseTypeId(tenantId), defaultPriorityId: await getDefaultCasePriorityId(tenantId) };
}

async function clearOtherDefaultCasePriorities(tenantId: string, client: Queryable, exceptId?: string) {
  await lockDefaultOf(client, "case-priority", tenantId);
  const clauses = ['"tenantId" = $1', '"isDefault" = true'];
  const values: unknown[] = [tenantId];
  if (exceptId) {
    values.push(exceptId);
    clauses.push(`id <> $${values.length}`);
  }
  await execute(`update "CasePriority" set "isDefault" = false where ${clauses.join(" and ")}`, values, client);
}

export async function createCasePriorityForTenant(user: TenantUser, input: { name: string; level?: number; color?: string | null; isDefault?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  if (!input.name?.trim()) throw new UserError("CASE_PRIORITY_NAME_REQUIRED", "Give the priority a name.");
  const isDefault = input.isDefault === true;
  const now = new Date().toISOString();
  return withTransaction(user, async (client) => {
    if (isDefault) await clearOtherDefaultCasePriorities(tenantId, client);
    return queryOne<any>(
      `insert into "CasePriority" (id, "tenantId", name, level, color, "isDefault", "createdAt", "updatedAt")
       values ($1,$2,$3,$4,$5,$6,$7,$7) returning id, "tenantId", name, level, color, "isDefault", "createdAt", "updatedAt"`,
      [randomUUID(), tenantId, input.name.trim(), input.level ?? 1, input.color || null, isDefault, now],
      client,
    );
  });
}

export async function updateCasePriorityForTenant(user: TenantUser, id: string, input: { name?: string; level?: number; color?: string | null; isDefault?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of ["name", "level", "color", "isDefault"] as const) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  const columns = Object.keys(patch);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  return withTransaction(user, async (client) => {
    if (input.isDefault === true) {
      // One that isn't there must not take the default away from the one that is.
      if (!(await queryOne('select id from "CasePriority" where "tenantId" = $1 and id = $2', [tenantId, id], client))) return null;
      await clearOtherDefaultCasePriorities(tenantId, client, id);
    }
    return queryOne<any>(
      `update "CasePriority" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning id, "tenantId", name, level, color, "isDefault", "createdAt", "updatedAt"`,
      [...columns.map((column) => patch[column]), tenantId, id],
      client,
    );
  });
}

export async function deleteCasePriorityForTenant(user: TenantUser, id: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  try {
    await execute('delete from "CasePriority" where "tenantId" = $1 and id = $2', [tenantId, id]);
  } catch (error) {
    if (isForeignKeyViolation(error)) throw new Error("CASE_PRIORITY_IN_USE");
    throw error;
  }
}

export async function listCaseQueuesForTenant(user: TenantUser) {
  const tenantId = await assertServiceDeskEnabled(user);
  await ensureCaseDefaultsForTenant(tenantId);
  const queues = await query<any>('select id, "tenantId", name, description, "isDefault", "createdAt", "updatedAt" from "CaseQueue" where "tenantId" = $1 order by name asc', [tenantId]);
  const memberships = await query<{ queueId: string; userId: string }>('select "queueId", "userId" from "CaseQueueMembership" where "tenantId" = $1', [tenantId]);
  const membersByQueue = new Map<string, string[]>();
  for (const row of memberships) {
    membersByQueue.set(row.queueId, [...(membersByQueue.get(row.queueId) ?? []), row.userId]);
  }
  return queues.map((queue) => ({ ...queue, memberUserIds: membersByQueue.get(queue.id) ?? [] }));
}

export async function createCaseQueueForTenant(user: TenantUser, input: { name: string; description?: string | null }) {
  const tenantId = await assertServiceDeskEnabled(user);
  if (!input.name?.trim()) throw new UserError("CASE_QUEUE_NAME_REQUIRED", "Give the queue a name.");
  const now = new Date().toISOString();
  return queryOne<any>(
    `insert into "CaseQueue" (id, "tenantId", name, description, "isDefault", "roundRobinCursor", "createdAt", "updatedAt")
     values ($1,$2,$3,$4,false,-1,$5,$5) returning id, "tenantId", name, description, "isDefault", "createdAt", "updatedAt"`,
    [randomUUID(), tenantId, input.name.trim(), input.description || null, now],
  );
}

export async function updateCaseQueueForTenant(user: TenantUser, id: string, input: { name?: string; description?: string | null }) {
  const tenantId = await assertServiceDeskEnabled(user);
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (input.name !== undefined) patch.name = input.name.trim();
  if (input.description !== undefined) patch.description = input.description;
  const columns = Object.keys(patch);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  return queryOne<any>(
    `update "CaseQueue" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning id, "tenantId", name, description, "isDefault", "createdAt", "updatedAt"`,
    [...columns.map((column) => patch[column]), tenantId, id],
  );
}

export async function deleteCaseQueueForTenant(user: TenantUser, id: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  try {
    await execute('delete from "CaseQueue" where "tenantId" = $1 and id = $2', [tenantId, id]);
  } catch (error) {
    if (isForeignKeyViolation(error)) throw new Error("CASE_QUEUE_IN_USE");
    throw error;
  }
}

export async function setCaseQueueMembers(user: TenantUser, queueId: string, userIds: string[]) {
  const tenantId = await assertServiceDeskEnabled(user);
  await withTransaction(user, async (client) => {
    await execute('delete from "CaseQueueMembership" where "tenantId" = $1 and "queueId" = $2', [tenantId, queueId], client);
    for (const userId of userIds) {
      await execute(
        'insert into "CaseQueueMembership" (id, "tenantId", "queueId", "userId", "createdAt") values ($1,$2,$3,$4,$5) on conflict ("tenantId", "queueId", "userId") do nothing',
        [randomUUID(), tenantId, queueId, userId, new Date().toISOString()],
        client,
      );
    }
  });
  return listCaseQueuesForTenant(user);
}

export async function listCaseSlaPoliciesForTenant(user: TenantUser) {
  const tenantId = await assertServiceDeskEnabled(user);
  await ensureCaseDefaultsForTenant(tenantId);
  return query<any>(
    'select id, "tenantId", name, "caseTypeId", "casePriorityId", "firstResponseMinutes", "resolutionMinutes", "isDefault", "isActive", "createdAt", "updatedAt" from "CaseSlaPolicy" where "tenantId" = $1 order by "createdAt" asc',
    [tenantId],
  );
}

export async function createCaseSlaPolicyForTenant(user: TenantUser, input: { name: string; caseTypeId?: string | null; casePriorityId?: string | null; firstResponseMinutes: number; resolutionMinutes: number; isActive?: boolean }) {
  const tenantId = await assertServiceDeskEnabled(user);
  if (!input.name?.trim()) throw new UserError("CASE_SLA_POLICY_NAME_REQUIRED", "Give the SLA policy a name.");
  const now = new Date().toISOString();
  return queryOne<any>(
    `insert into "CaseSlaPolicy" (id, "tenantId", name, "caseTypeId", "casePriorityId", "firstResponseMinutes", "resolutionMinutes", "isDefault", "isActive", "createdAt", "updatedAt")
     values ($1,$2,$3,$4,$5,$6,$7,false,$8,$9,$9)
     returning id, "tenantId", name, "caseTypeId", "casePriorityId", "firstResponseMinutes", "resolutionMinutes", "isDefault", "isActive", "createdAt", "updatedAt"`,
    [randomUUID(), tenantId, input.name.trim(), input.caseTypeId || null, input.casePriorityId || null, input.firstResponseMinutes, input.resolutionMinutes, input.isActive !== false, now],
  );
}

export async function updateCaseSlaPolicyForTenant(user: TenantUser, id: string, input: Partial<{ name: string; caseTypeId: string | null; casePriorityId: string | null; firstResponseMinutes: number; resolutionMinutes: number; isActive: boolean }>) {
  const tenantId = await assertServiceDeskEnabled(user);
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of ["name", "caseTypeId", "casePriorityId", "firstResponseMinutes", "resolutionMinutes", "isActive"] as const) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  const columns = Object.keys(patch);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  return queryOne<any>(
    `update "CaseSlaPolicy" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning id, "tenantId", name, "caseTypeId", "casePriorityId", "firstResponseMinutes", "resolutionMinutes", "isDefault", "isActive", "createdAt", "updatedAt"`,
    [...columns.map((column) => patch[column]), tenantId, id],
  );
}

export async function deleteCaseSlaPolicyForTenant(user: TenantUser, id: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  await execute('delete from "CaseSlaPolicy" where "tenantId" = $1 and id = $2', [tenantId, id]);
}

// ─── SLA pause/resume (checklist item 7) ──────────────────────────────────────────────────

export async function pauseCaseSla(user: TenantUser, caseId: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  const existing = await queryOne<any>(`select ${CASE_COLUMNS} from "Case" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, caseId]);
  if (!existing) return null;
  if (existing.slaPausedAt) return existing; // already paused -- no-op, not an error

  const now = new Date().toISOString();
  const updated = await queryOne<any>(
    `update "Case" set "slaPausedAt" = $1, "updatedAt" = $1 where "tenantId" = $2 and id = $3 and "slaPausedAt" is null returning ${CASE_COLUMNS}`,
    [now, tenantId, caseId],
  );
  if (!updated) return existing; // a concurrent pause won; keep its start time
  await writeCaseAuditLog(undefined, tenantId, user, "SLA_PAUSE", caseId, existing, updated);
  await runAutomationsForEvent(user, "CASE_UPDATED", "CASE", caseId, updated).catch(() => undefined);
  await emitCaseBusEvent(user.tenantId, "CASE_UPDATED", updated);
  return updated;
}

// Shifts both due dates forward by however long the clock was actually paused, so a paused
// case doesn't accrue a false breach for time nobody was working it. Only shifts a due date
// that hasn't already been satisfied (firstRespondedAt/resolvedAt) -- nothing to protect once
// that clock has already stopped for real.
export async function resumeCaseSla(user: TenantUser, caseId: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  const existing = await queryOne<any>(`select ${CASE_COLUMNS} from "Case" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, caseId]);
  if (!existing) return null;
  if (!existing.slaPausedAt) return existing; // not paused -- no-op, not an error

  const now = new Date();
  const pausedMs = now.getTime() - new Date(existing.slaPausedAt).getTime();
  const elapsedMinutes = Math.max(0, Math.ceil(pausedMs / 60_000));

  const nextFirstResponseDueAt =
    existing.firstResponseDueAt && !existing.firstRespondedAt
      ? new Date(new Date(existing.firstResponseDueAt).getTime() + elapsedMinutes * 60_000).toISOString()
      : existing.firstResponseDueAt;
  const nextResolutionDueAt =
    existing.resolutionDueAt && !existing.resolvedAt
      ? new Date(new Date(existing.resolutionDueAt).getTime() + elapsedMinutes * 60_000).toISOString()
      : existing.resolutionDueAt;

  const nowIso = now.toISOString();
  const updated = await queryOne<any>(
    `update "Case" set "slaPausedAt" = null, "slaPausedTotalMinutes" = "slaPausedTotalMinutes" + $1,
       "firstResponseDueAt" = $2, "resolutionDueAt" = $3, "updatedAt" = $4
     where "tenantId" = $5 and id = $6 and "slaPausedAt" is not null returning ${CASE_COLUMNS}`,
    [elapsedMinutes, nextFirstResponseDueAt, nextResolutionDueAt, nowIso, tenantId, caseId],
  );
  if (!updated) return existing; // a concurrent resume already shifted the due dates
  await writeCaseAuditLog(undefined, tenantId, user, "SLA_RESUME", caseId, existing, updated);
  await runAutomationsForEvent(user, "CASE_UPDATED", "CASE", caseId, updated).catch(() => undefined);
  await emitCaseBusEvent(user.tenantId, "CASE_UPDATED", updated);
  return updated;
}

// ─── Escalation management (checklist item 8) ─────────────────────────────────────────────

// The scheduled jobs below work on rows of every workspace; each row is handled as its own workspace.
const inWorkspace = <T>(tenantId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);

// Active workspaces with the service desk on. The scheduled jobs below pick their rows from these only:
// skipping the others' rows afterwards left them in front of every run, so nobody else's were reached (BE-16).
async function serviceDeskTenants(): Promise<string[]> {
  const rows = await queryAsSystem<{ id: string }>(`select distinct t.id from "Tenant" t join "Case" c on c."tenantId" = t.id where t.status = 'ACTIVE'`);
  const on = await Promise.all(rows.map((row) => inWorkspace(row.id, () => isModuleEnabledForTenant(row.id, "SERVICE_DESK"))));
  return rows.filter((_, index) => on[index]).map((row) => row.id);
}

// Worker job (checklist item 20) -- no user/tenant scoping upfront, scans across every
// tenant. Two passes: (1) cases approaching their due date get a one-time CASE_SLA_WARNING
// automation trigger; (2) cases whose due date has actually passed get a one-time
// CASE_SLA_BREACHED trigger, and if the case's priority is high enough (level >= 3, i.e. the
// default seed's "High"/"Urgent"), a real escalation: the owner's manager (User.managerId)
// gets a Task and a notification -- this IS the "approval path for high-priority/sensitive
// cases": a manager now has a real, visible action item they must act on, rather than a
// separate formal approval-gate mechanism layered underneath it (escalation itself doesn't
// mutate anything that needs undoing the way a reassignment or an external send does, so it
// doesn't reuse the PrivilegedActionRequest mechanism the way those two do).
// Paused cases are skipped entirely from both passes -- the whole point of pausing is that the
// clock, and therefore any breach/escalation consequence of it, is stopped.
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job; both discovery
// queries below (warning/breach candidates) run across every tenant at once.
export async function processCaseSlaEscalations(limit = 200, now = new Date()) {
  const nowIso = now.toISOString();
  const tenants = await serviceDeskTenants();
  const warningThresholdIso = new Date(now.getTime() + 60 * 60_000).toISOString(); // due within the next hour

  const warningCandidates = await queryAsSystem<any>(
    `select c.* from "Case" c
     join "CaseStatus" s on s."tenantId" = c."tenantId" and s.id = c."statusId"
     where s."isClosedStatus" = false and c."slaPausedAt" is null and c."slaWarningFiredAt" is null
       and (
         (c."firstResponseDueAt" is not null and c."firstRespondedAt" is null and c."firstResponseDueAt" <= $1 and c."firstResponseDueAt" > $2)
         or (c."resolutionDueAt" is not null and c."resolvedAt" is null and c."resolutionDueAt" <= $1 and c."resolutionDueAt" > $2)
       )
       and c."tenantId" = any($4::text[])
     order by c."createdAt" asc
     limit $3`,
    [warningThresholdIso, nowIso, limit, tenants],
  );
  for (const caseRow of warningCandidates) {
    await inWorkspace(caseRow.tenantId, async () => {
      // Whoever sets the mark sends it: runs can overlap.
      if (!(await queryOne('update "Case" set "slaWarningFiredAt" = $1 where "tenantId" = $2 and id = $3 and "slaWarningFiredAt" is null returning id', [nowIso, caseRow.tenantId, caseRow.id]))) return;
      // A case an AI app made or changed last: a message its deadline sets off waits for a person (SVC-10).
      // One that an entry without a code made: the message counts against the day's number (ATK-03).
      await withEntryOrigin(await entryOriginOfRecord(caseRow.tenantId, "CASE", caseRow.id), async () => withAiOrigin(await aiOriginOfRecord(caseRow.tenantId, "CASE", caseRow.id), () => runAutomationsForEvent({ id: "system", tenantId: caseRow.tenantId }, "CASE_SLA_WARNING", "CASE", caseRow.id, caseRow))).catch(() => undefined);
      await emitCaseBusEvent(caseRow.tenantId, "CASE_SLA_WARNING", caseRow);
    });
  }

  const breachCandidates = await queryAsSystem<any>(
    `select c.* from "Case" c
     join "CaseStatus" s on s."tenantId" = c."tenantId" and s.id = c."statusId"
     where s."isClosedStatus" = false and c."slaPausedAt" is null and c."slaBreachedFiredAt" is null
       and (
         (c."firstResponseDueAt" is not null and c."firstRespondedAt" is null and c."firstResponseDueAt" <= $1)
         or (c."resolutionDueAt" is not null and c."resolvedAt" is null and c."resolutionDueAt" <= $1)
       )
       and c."tenantId" = any($3::text[])
     order by c."createdAt" asc
     limit $2`,
    [nowIso, limit, tenants],
  );

  let escalated = 0;
  for (const caseRow of breachCandidates) {
    await inWorkspace(caseRow.tenantId, async () => {
      if (!(await queryOne('update "Case" set "slaBreachedFiredAt" = $1 where "tenantId" = $2 and id = $3 and "slaBreachedFiredAt" is null returning id', [nowIso, caseRow.tenantId, caseRow.id]))) return;
      const systemUser = { id: "system", tenantId: caseRow.tenantId };
      await withEntryOrigin(await entryOriginOfRecord(caseRow.tenantId, "CASE", caseRow.id), async () => withAiOrigin(await aiOriginOfRecord(caseRow.tenantId, "CASE", caseRow.id), () => runAutomationsForEvent(systemUser, "CASE_SLA_BREACHED", "CASE", caseRow.id, caseRow))).catch(() => undefined);
      await emitCaseBusEvent(caseRow.tenantId, "CASE_SLA_BREACHED", caseRow);

      const priority = await queryOne<{ level: number }>('select level from "CasePriority" where "tenantId" = $1 and id = $2', [caseRow.tenantId, caseRow.priorityId]);
      if (priority && priority.level >= 3 && caseRow.ownerId) {
        const owner = await queryOne<{ managerId: string | null }>('select "managerId" from "User" where "tenantId" = $1 and id = $2', [caseRow.tenantId, caseRow.ownerId]);
        if (owner?.managerId) {
          await execute('update "Case" set "escalatedAt" = $1, "escalatedToId" = $2 where "tenantId" = $3 and id = $4', [nowIso, owner.managerId, caseRow.tenantId, caseRow.id]);
          await execute(
            `insert into "Task" (id, "tenantId", title, description, status, priority, "ownerId", "createdBy", "caseId", "dueAt", metadata, "createdAt", "updatedAt")
             values ($1,$2,$3,$4,'OPEN','HIGH',$5,$5,$6,$7,$8,$7,$7)`,
            [
              randomUUID(), caseRow.tenantId, `SLA breach: Case #${caseRow.caseNumber}`,
              `"${caseRow.subject}" has breached its SLA and needs manager attention.`,
              owner.managerId, caseRow.id, nowIso, { source: "SLA_ESCALATION" },
            ],
          );
          await createUserNotification({
            tenantId: caseRow.tenantId,
            userId: owner.managerId,
            title: "Case SLA breached",
            message: `Case #${caseRow.caseNumber} "${caseRow.subject}" has breached its SLA and was escalated to you.`,
            data: { entityType: "CASE", entityId: caseRow.id, caseId: caseRow.id },
          }).catch(() => undefined);
          escalated += 1;
        }
      }
    });
  }

  return { warned: warningCandidates.length, breached: breachCandidates.length, escalated };
}

// ─── Customer communication history in case context (checklist item 11) ──────────────────

// A Case's requester is free-text (requesterName/Email/Phone), only sometimes backed by a real
// Lead -- when relatedLeadId is set, the full real communication-event history for that Lead is
// used (the same data source the Lead detail page itself would show); otherwise this falls back
// to matching CommunicationOutbox rows directly by recipient address, a real if less structured
// history rather than nothing. Previous cases from the same requester are found the same way.
export async function getCaseCommunicationHistoryForTenant(user: TenantUser, caseId: string) {
  const tenantId = await assertServiceDeskEnabled(user);
  const clauses = ['"tenantId" = $1', "id = $2"];
  const values: unknown[] = [tenantId, caseId];
  applyCaseScopeClause(clauses, values, user as CaseAccessUser, 1);
  const existing = await queryOne<any>(`select ${CASE_COLUMNS} from "Case" where ${clauses.join(" and ")} limit 1`, values);
  if (!existing) return null;

  // Opening the case doesn't open its lead: what was sent to that lead shows only to those who can open it.
  const leadId = (await openableLinkedLead(user as CaseAccessUser, existing.relatedLeadId)) ? (existing.relatedLeadId as string) : null;
  let events: any[] = [];
  if (leadId) {
    const { listCommunicationEventsForTenant } = await import("@/lib/server/communications");
    events = await listCommunicationEventsForTenant(user, { entityType: "LEAD", entityId: leadId, limit: 50 });
  }

  const recipients = addressSpellings([existing.requesterEmail, existing.requesterPhone]);
  const sent = recipients.length
    ? await query<any>(
        `select id, channel, recipient, subject, status, "sentAt", "createdAt", upper("entityType") as "entityType", "entityId", ${heldMessageColumn(user as any, '"CommunicationOutbox"')} from "CommunicationOutbox"
         where "tenantId" = $1 and recipient = any($2::text[]) order by "createdAt" desc limit 200`,
        [tenantId, recipients],
      )
    : [];
  const openMessages = await messagesOfOpenRecords(user, tenantId, sent, [caseId, leadId]);
  const outbox = openMessages.slice(0, 50);

  const suppressions = recipients.length
    ? await query<any>(`select channel, address, reason from "CommunicationSuppression" where "tenantId" = $1 and address = any($2::text[])`, [tenantId, recipients])
    : [];
  const consent = leadId
    ? await query<any>(`select channel, status from "CommunicationConsent" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId])
    : [];

  const previousClauses = [
    '"tenantId" = $1',
    "id <> $2",
    '(($3::text is not null and lower(btrim("requesterEmail")) = lower(btrim($3))) or ($4::text is not null and "requesterPhone" = $4))',
  ];
  const previousValues: unknown[] = [tenantId, caseId, existing.requesterEmail || null, existing.requesterPhone || null];
  applyCaseScopeClause(previousClauses, previousValues, user as CaseAccessUser, 1);
  const previousCases = await query<any>(
    `select id, "caseNumber", subject, "statusId", "createdAt" from "Case" where ${previousClauses.join(" and ")} order by "createdAt" desc limit 10`,
    previousValues,
  );

  return {
    events,
    // Says on the page that there may be more, without saying what.
    leftOut: (!!existing.relatedLeadId && !leadId) || openMessages.length < sent.length,
    outbox: outbox.map(({ heldBack, entityType: _type, entityId: _record, ...row }) => ({ ...row, recipient: visibleAddress(user as any, row.recipient), subject: heldBack ? TEXT_LEFT_OUT : hideContactsInText(user as any, row.subject) })),
    suppressions: suppressions.map((row) => ({ ...row, address: visibleAddress(user as any, row.address) })),
    consent,
    previousCases: previousCases.map((row) => maskCaseForUser(user as any, row)),
  };
}

// Messages found by the requester's address can belong to any record. Only the ones of a record this person can
// open, or of no record; of any other kind of record for those who open every case.
async function messagesOfOpenRecords(user: TenantUser, tenantId: string, rows: any[], known: Array<string | null>) {
  const ids = (type: string) => rows.filter((row) => row.entityType === type).map((row) => row.entityId as string);
  const caseIds = ids("CASE");
  const caseClauses = ['"tenantId" = $1', "id = any($2::text[])"];
  const caseValues: unknown[] = [tenantId, caseIds];
  applyCaseScopeClause(caseClauses, caseValues, user as CaseAccessUser, 1);
  const [leads, opportunities, cases] = await Promise.all([
    openRecordIds(user as any, "LEAD", ids("LEAD")),
    openRecordIds(user as any, "OPPORTUNITY", ids("OPPORTUNITY")),
    caseIds.length ? query<{ id: string }>(`select id from "Case" where ${caseClauses.join(" and ")}`, caseValues) : [],
  ]);
  const open = new Set([...leads, ...opportunities, ...cases.map((row) => row.id), ...known]);
  const everyCase = canOpenEveryCase(user as CaseAccessUser);
  return rows.filter((row) => !row.entityId || open.has(row.entityId) || (everyCase && !["LEAD", "OPPORTUNITY", "CASE"].includes(row.entityType)));
}

// Worker job (checklist item 20's "stale/unassigned queue alerts"): tells every member of a queue about
// its cases that have had no owner for longer than a threshold, once per case and day. The notification
// itself is the mark; it used to be sent again on every run, i.e. every minute (found 25 Dec 2026).
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers stale
// unassigned cases across every tenant at once.
// `limit` counts notifications, one for each case and queue member. Workspaces take turns, so a large
// backlog in one doesn't keep the others waiting.
export async function alertStaleUnassignedCases(staleHours = 24, limit = 2000) {
  const thresholdIso = new Date(Date.now() - staleHours * 60 * 60_000).toISOString();
  // People whose account is off or who muted cases get no notification, so they must not come back either.
  const due = await queryAsSystem<{ id: string; tenantId: string; caseNumber: number; subject: string; queueName: string; userId: string }>(
    `select c.id, c."tenantId", c."caseNumber", c.subject, q.name as "queueName", u.id as "userId" from "Case" c
     join "CaseStatus" s on s."tenantId" = c."tenantId" and s.id = c."statusId"
     join "CaseQueue" q on q."tenantId" = c."tenantId" and q.id = c."queueId"
     join "CaseQueueMembership" m on m."tenantId" = c."tenantId" and m."queueId" = c."queueId"
     join "User" u on u.id = m."userId" and u."tenantId" = c."tenantId" and u."deletedAt" is null and u.status = 'ACTIVE'
       and not coalesce((u.preferences -> 'notifications' -> 'mutedCategories') @> '["CASES"]'::jsonb, false)
     where c."tenantId" = any($1::text[]) and s."isClosedStatus" = false and c."ownerId" is null and c."createdAt" <= $2
       and not exists (select 1 from "Notification" n where n."userId" = u.id and n."createdAt" > now() - interval '24 hours'
         and n.data->>'event' = 'CASE_UNASSIGNED' and n.data->>'caseId' = c.id)
     order by row_number() over (partition by c."tenantId" order by c."createdAt" asc, c.id, u.id), c."tenantId" limit $3`,
    [await serviceDeskTenants(), thresholdIso, limit],
  );
  for (const row of due) {
    await inWorkspace(row.tenantId, async () => {
      await createUserNotification({
        tenantId: row.tenantId,
        userId: row.userId,
        title: "Unassigned case needs attention",
        message: `Case #${row.caseNumber} "${row.subject}" in ${row.queueName} has been unassigned for over ${staleHours}h.`,
        data: { event: "CASE_UNASSIGNED", entityType: "CASE", entityId: row.id, caseId: row.id },
        category: "CASES",
      }).catch(() => undefined);
    });
  }
  const alerted = new Set(due.map((row) => row.id)).size;
  return { staleFound: alerted, alerted };
}
