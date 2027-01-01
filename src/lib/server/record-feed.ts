import { capturedUserIds, loadCapturedValues, showCapturedValues } from "@/lib/server/capture/view";
import { plainInterestLevel } from "@/lib/call-disposition-fields";
import { aboutClosedLead, historyWithoutClosedNumbers } from "@/lib/server/closed-numbers";
import { stripCallNumberLines } from "@/lib/server/field-permissions";
import { heldMessageColumn, historyWithoutNotes, TEXT_LEFT_OUT, withReadableHistory } from "@/lib/server/merged-fields";
import { query } from "@/lib/db/query";
import { cleanSource, describeChangeSource, type ChangeActor } from "@/lib/change-source";
import { statusDisplay } from "@/lib/display/status";
import { canUseModule } from "@/lib/module-access";
import { formatPhone } from "@/lib/phone";
import { ACTIVITY_COLUMNS, buildWhere, listActivityTypesForTenant, loadDispositionOutcomes, maskActivityForUser } from "@/lib/repositories/activities-postgres";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { NOTE_COLUMNS } from "@/lib/repositories/notes-postgres";
import { assertRecordVisibleForUser } from "@/lib/server/crm";
import { CANT_OPEN_LEAD, CANT_OPEN_OPPORTUNITY, fieldValue, groupChangeEntries, loadHistoryContext, snapshotFields, toChangeEntry, type AuditRowLike, type HistoryContext } from "@/lib/server/change-history";
import { listMessageEvents } from "@/lib/server/comm-timeline";
import { loadTimelineMessages, timelineEntry } from "@/lib/server/whatsapp/timeline";
import { recordRealtimeRef } from "@/lib/server/realtime-record-refs";
import { isConnectedCall } from "@/lib/server/reports/calls/definitions";
import { entryPointLabel, latestActivityWord, timelineReason } from "@/lib/communication-timeline/events";
import { callStatusLabel, callSummary, formatCallDuration } from "@/components/records/call-words";
import type { FeedNoteItem, RecordFeedPage } from "@/components/records/feed-note";
import { ticketCode, ticketPath } from "@/lib/internal-tickets/types";
import { applyLinkedRecordClause } from "@/lib/server/case-access";
import { ticketScopeSql, ticketViewer, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { hideContactsInText } from "@/lib/server/record-privacy";
import { HOLD_HOURS } from "@/lib/entry-hold";
import { HELD_LINE_AT, HELD_LINES_SQL, heldLines, type HeldLine } from "@/lib/server/entry-held";
import type { ChangeEntry, FeedField, FeedItem } from "@/types/record-feed";

// The Activity tab: activities, notes and tombstones of one lead or
// opportunity, newest first, 25 at a time. Read-only. Everything is hydrated per page in a fixed
// number of queries (no per-item lookups).
//
// Communications P2 WP-L (spec §10): activities are ordered by their sort key,
// coalesce("activitySortAt", "createdAt"), so a client-domain email moves up when a newer eligible
// event arrives (comm-timeline.ts) while its card keeps its original time. Keyset paging on
// (sort key, id): no OFFSET, stable under inserts. Such an email's card carries its nested history
// (CommunicationMessageEvent) and a reference for the sandboxed history modal; its content is never
// read here (it exists only in the sealed snapshot). The page also carries the record's opaque
// realtime ref (realtime-record-refs.ts), returned only after the record-visibility check.
//
// Internal tickets about the record have a line when raised and one when closed. Nothing is stored for them: they are
// read with the ticket list's own rule, so only somebody who can open the ticket gets its lines. Only for a reader
// that asks (`tickets`): the timeline AI apps read doesn't. The same goes for a message or call above the daily number of
// public entries (`held`): that it waits for an admin, and that it never went out.

type FeedUser = { id: string; tenantId: string | null; role?: any; permissionTemplates?: any[] | null; teamId?: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null; recordScopeActorId?: string | null };
export type FeedEntity = "LEAD" | "OPPORTUNITY";
export type FeedOptions = { cursor?: string | null; kind?: string | null; since?: string | null; limit?: number; tickets?: boolean; held?: boolean };
type Cursor = { at: string; id: string };
type TicketLine = { id: string; number: number; subject: string; raiserId: string | null; writtenById: string | null; closedBy: string | null; createdAt: Date; closedAt: Date | null };

export const FEED_PAGE_SIZE = 25;
const CHANNEL_LABEL: Record<string, string> = { EMAIL: "Email", WHATSAPP: "WhatsApp", SMS: "SMS" };

export function encodeFeedCursor(cursor: Cursor) {
  return Buffer.from(`${cursor.at}|${cursor.id}`).toString("base64url");
}

export function decodeFeedCursor(value: string | null | undefined): Cursor | null {
  if (!value) return null;
  try {
    const [at, id] = Buffer.from(value, "base64url").toString("utf8").split("|");
    return at && id && !Number.isNaN(Date.parse(at)) ? { at, id } : null;
  } catch {
    return null;
  }
}

export function firstLine(text: string | null | undefined) {
  const line = String(text ?? "").split("\n").map((part) => part.trim()).find(Boolean);
  return line ? line.slice(0, 300) : null;
}

const CALL_PREFIXES = ["Direction:", "Provider call ID:", "From:", "To:", "Agent ID:", "Started:", "Ended:", "Duration:", "Hangup cause:", "Hangup source:", "Plivo dial leg:", "Recording available in CRM", "Recording:"];
const MESSAGE_PREFIXES = ["Subject:", "To:", "Sent by "];

// What a person wrote in the notes of a call or a sent message: the lines the CRM generated are
// shown as call/message facts instead (requirement 3: no field twice).
export function userNotes(notes: string | null | undefined, kind: "call" | "message" | null, message?: { body?: string | null } | null) {
  if (!notes) return null;
  let text = notes;
  if (kind === "message" && message?.body) {
    const body = message.body.length > 1000 ? `${message.body.slice(0, 1000)}…` : message.body;
    text = text.replace(body, "");
  }
  const prefixes = kind === "call" ? CALL_PREFIXES : kind === "message" ? MESSAGE_PREFIXES : [];
  const kept = text.split("\n").filter((line) => !prefixes.some((prefix) => line.startsWith(prefix))).join("\n").trim();
  return kept || null;
}

// The activity sort key (spec §5 index: activity_sort_at DESC, id DESC; migration 0194 indexes this expression).
export const ACTIVITY_SORT_KEY = 'coalesce("activitySortAt", "createdAt")';

export function buildFeedQuery(user: FeedUser, entityType: FeedEntity, entityId: string, options: { kind: string; cursor: Cursor | null; since: string | null; limit: number; tickets?: TicketViewer | null; held?: boolean }) {
  // Notes-only pages never use the activity scope, and an unused parameter would fail to bind.
  const scope = options.kind === "notes" ? null : buildWhere(user as any, null);
  const values: unknown[] = scope ? [...scope.values] : [];
  const p = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const record = p(entityId);
  const tenant = p(user.tenantId);
  const link = entityType === "LEAD" ? "leadId" : "opportunityId";
  const window = (at: string, id: string) =>
    `${options.since ? ` and ${at} >= ${p(options.since)}::timestamptz` : ""}${options.cursor ? ` and (${at}, ${id}) < (${p(options.cursor.at)}::timestamptz, ${p(options.cursor.id)})` : ""}`;
  const branches: string[] = [];
  if (options.kind !== "notes") {
    const type = options.kind !== "all" ? p(options.kind) : null;
    branches.push(`select 'activity' as kind, id, ${ACTIVITY_SORT_KEY} as at from "Activity" ${scope!.sql} and "${link}" = ${record}${type ? ` and "typeId" = ${type}` : ""}${window(ACTIVITY_SORT_KEY, "id")}`);
    branches.push(`select 'deleted' as kind, id, "createdAt" as at from "AuditLog" where "tenantId" = ${tenant} and action = 'DELETE' and "entityType" = 'ACTIVITY' and before->>'${link}' = ${record}${type ? ` and before->>'typeId' = ${type}` : ""}${window('"createdAt"', "id")}`);
  }
  if (options.kind === "all" || options.kind === "notes") {
    branches.push(`select 'note' as kind, id, "createdAt" as at from "Note" where "tenantId" = ${tenant} and "entityType" = '${entityType}' and "entityId" = ${record}${window('"createdAt"', "id")}`);
    branches.push(`select 'deleted' as kind, id, "createdAt" as at from "AuditLog" where "tenantId" = ${tenant} and action = 'DELETE' and "entityType" = 'NOTE' and before->>'entityType' = '${entityType}' and before->>'entityId' = ${record}${window('"createdAt"', "id")}`);
  }
  if (options.tickets) {
    const about = [`t."tenantId" = ${tenant}`, ticketScopeSql(options.tickets, values)];
    if (entityType === "OPPORTUNITY") about.push(`t."linkType" = 'OPPORTUNITY'`);
    applyLinkedRecordClause(about, values, user as any, Number(tenant.slice(1)), entityType, entityId, `t."${link}"`);
    // One ticket can have both lines, so each has an id of its own.
    const line = (kind: string, at: string, more = "") => `select '${kind}' as kind, t.id || ':${kind}' as id, ${at} as at from "InternalTicket" t where ${about.join(" and ")}${more}${window(at, `(t.id || ':${kind}')`)}`;
    branches.push(line("ticket_raised", `t."createdAt"`), line("ticket_closed", `t."closedAt"`, ` and t.status = 'CLOSED' and t."closedAt" is not null`));
  }
  if (options.held) branches.push(`select 'held' as kind, h.id, ${HELD_LINE_AT} as at from "HeldContact" h where h."tenantId" = ${tenant} and h."${link}" = ${record} and ${HELD_LINES_SQL}${window(HELD_LINE_AT, "h.id")}`);
  // `atText` keeps the database's microseconds: a cursor rounded to milliseconds would repeat or skip
  // rows that share a millisecond.
  const sql = `select kind, id, at, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "atText" from (${branches.join(" union all ")}) feed order by at desc, id desc limit ${p(options.limit + 1)}`;
  return { sql, values };
}

function iso(value: unknown) {
  return value instanceof Date ? value.toISOString() : value ? new Date(String(value)).toISOString() : null;
}

function phone(value: unknown, ctx: HistoryContext) {
  if (!value) return null;
  try { return formatPhone(value, ctx.phoneDisplayFormat, ctx.phoneCountry) || String(value); } catch { return String(value); }
}

function field(label: string, type: FeedField["type"], value: unknown, extra: Partial<FeedField> = {}): FeedField[] {
  return value === null || value === undefined || value === "" ? [] : [{ label, type, value, ...extra }];
}

function actorOf(source: unknown, userId: string | null | undefined, ctx: HistoryContext): ChangeActor {
  return describeChangeSource(cleanSource(source), userId ? ctx.users.get(userId) : null, { isAdmin: ctx.isAdmin });
}

function lastModified(row: any, ctx: HistoryContext) {
  if (!row.updatedBy && !row.updatedSource) return null;
  return { by: actorOf(row.updatedSource, row.updatedBy, ctx), at: iso(row.updatedAt)! };
}

function whoWhen(label: string, by: ChangeActor, at: string | null): FeedField[] {
  return at ? [{ label, type: "DATETIME", value: at, actor: by }] : [];
}

function historyFor(rows: AuditRowLike[], ctx: HistoryContext, entity: { type: "ACTIVITY" | "NOTE"; typeId?: string | null }): ChangeEntry[] {
  return groupChangeEntries(rows.map((row) => toChangeEntry(row, ctx, entity)).filter((entry): entry is ChangeEntry => !!entry));
}

export { callStatusLabel, callSummary, formatCallDuration };

// What a disposition's activity adds to its outcome: its notes without the "Outcome:" line.
export function dispositionNotes(notes: string | null | undefined): string | null {
  return plainInterestLevel(String(notes ?? "")).split("\n").filter((line) => !line.startsWith("Outcome: ")).join("\n").trim() || null;
}

const PINNED_LIMIT = 10;

/** Null when Internal Tickets is off, or closed to this person. */
async function ticketReader(user: FeedUser): Promise<TicketViewer | null> {
  try {
    return await ticketViewer(user as any);
  } catch (error) {
    if (error instanceof AccessDeniedError || (error instanceof Error && error.message.startsWith("MODULE_DISABLED"))) return null;
    throw error;
  }
}

export async function getRecordFeedForUser(user: FeedUser, entityType: FeedEntity, entityId: string, options: FeedOptions): Promise<RecordFeedPage> {
  await assertRecordVisibleForUser(user as any, entityType, entityId);
  if (!user.tenantId) return { items: [], nextCursor: null };
  const tenantId = user.tenantId;
  const limit = Math.min(50, Math.max(1, options.limit ?? FEED_PAGE_SIZE));
  const since = options.since && !Number.isNaN(Date.parse(options.since)) ? new Date(options.since).toISOString() : null;
  // Activities are gated per module on /api/activities; this route has no prefix, so check here.
  // Notes were never part of that module, so a role without it still sees notes.
  const kind = canUseModule(user as any, "activities", "read") ? options.kind || "all" : "notes";
  const cursor = decodeFeedCursor(options.cursor);
  // Under "All types" only, also for a role without activities, which gets notes there.
  const tickets = options.tickets && (options.kind || "all") === "all" ? await ticketReader(user) : null;
  const page = buildFeedQuery(user, entityType, entityId, { kind, cursor, since, limit, tickets, held: !!options.held && (options.kind || "all") === "all" });
  const withPinned = !cursor && !since && (kind === "all" || kind === "notes");
  const [found, pinnedNotes] = await Promise.all([
    query<{ kind: "activity" | "note" | "deleted" | "ticket_raised" | "ticket_closed" | "held"; id: string; at: string | Date; atText?: string }>(page.sql, page.values),
    withPinned
      ? query<any>(`select ${NOTE_COLUMNS} from "Note" where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3 and "isPinned" order by "createdAt" desc, id desc limit ${PINNED_LIMIT}`, [tenantId, entityType, entityId])
      : [],
  ]);
  const rows = found.slice(0, limit);
  const ids = (kind: string) => rows.filter((row) => row.kind === kind).map((row) => row.id);
  const activityIds = ids("activity");
  const noteIds = [...new Set([...ids("note"), ...pinnedNotes.map((note) => note.id)])];
  const tombstoneIds = ids("deleted");
  const ticketIds = [...ids("ticket_raised"), ...ids("ticket_closed")].map((id) => id.split(":")[0]);

  const [activities, notes, deletedRows, audits, calls, messages, customValues, types, ticketRows, captures, held] = await Promise.all([
    query<any>(`select ${ACTIVITY_COLUMNS}, "latestEventAt", "latestEventType", "activitySortAt" from "Activity" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, activityIds]),
    query<any>(`select ${NOTE_COLUMNS} from "Note" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, noteIds]),
    query<AuditRowLike>(`select id, action, "entityType", "entityId", before, after, diff, metadata, "userId", "createdAt" from "AuditLog" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, tombstoneIds]),
    query<AuditRowLike>(
      `select id, action, "entityType", "entityId", before, after, diff, metadata, "userId", "createdAt" from "AuditLog"
        where "tenantId" = $1 and action in ('UPDATE', 'AUTOMATION_UPDATE')
          and (("entityType" = 'ACTIVITY' and "entityId" = any($2::text[])) or ("entityType" = 'NOTE' and "entityId" = any($3::text[])))
        order by "createdAt" desc, id desc`,
      [tenantId, activityIds, noteIds],
    ),
    query<any>(`select id, "activityId"::text as "activityId", direction, "fromNumber", "toNumber", duration, "ringSeconds", ("recordingUrl" is not null and ("recordingExpiresAt" is null or "recordingExpiresAt" > now())) as recorded, "agentId", status from "TelephonyCallLog" where "tenantId" = $1 and "activityId"::text = any($2::text[])`, [tenantId, activityIds]),
    query<any>(`select id, "activityId", channel, recipient, subject, body, status, dispatcher, "deliveryState", "senderIdentityId", "entryPoint", error, "acceptedAt", "snapshotId", ${heldMessageColumn(user as any, '"CommunicationOutbox"')}
      from "CommunicationOutbox" where "tenantId" = $1 and "activityId" = any($2::text[])`, [tenantId, activityIds]),
    loadCustomFieldValues(tenantId, "ACTIVITY", activityIds),
    listActivityTypesForTenant(user as any),
    tickets
      ? query<TicketLine>(`select id, "number", subject, "raiserId", "writtenById", "closedBy", "createdAt", "closedAt" from "InternalTicket" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, ticketIds])
      : [],
    loadCapturedValues(tenantId, activityIds),
    heldLines(tenantId, ids("held")),
  ]);

  const tombstones = await withReadableHistory(user as any, deletedRows);

  // WhatsApp messages have an entry each; what it shows is read from the message. An opportunity has those sent from it.
  const whatsApp = await loadTimelineMessages(user as never, tenantId, { type: entityType, id: entityId }, activityIds);

  // Client-domain emails (WP-J rows): their nested history and sender, in two fixed queries.
  const commMessages = messages.filter((row) => row.dispatcher === "COMM_SERVICE");
  const commIds = commMessages.map((row) => row.id);
  const [eventsByMessage, senders] = await Promise.all([
    listMessageEvents((sql, values) => query<any>(sql, values), tenantId, commIds),
    query<{ id: string; name: string | null; address: string }>(`select id, name, address from "SenderIdentity" where "tenantId" = $1 and id = any($2::text[])`,
      [tenantId, [...new Set(commMessages.map((row) => row.senderIdentityId).filter(Boolean))]]),
  ]);
  const typeById = new Map((types as any[]).map((type) => [type.id, type]));
  const isDisposition = (activity: any) => typeById.get(activity.typeId)?.systemKey === "CALL_DISPOSITION";
  const dispositionOutcomes = await loadDispositionOutcomes(tenantId, activities.filter(isDisposition));
  const senderById = new Map(senders.map((row) => [row.id, row]));

  const userIds = [
    ...activities.flatMap((row) => [row.createdBy, row.updatedBy]),
    ...[...notes, ...pinnedNotes].flatMap((row) => [row.authorId, row.updatedBy]),
    ...tombstones.flatMap((row: any) => [row.before?.createdBy, row.before?.authorId]),
    ...calls.map((row) => row.agentId),
    ...ticketRows.flatMap((row) => [row.raiserId, row.closedBy]),
    ...capturedUserIds(captures.values()),
    ...held.map((line) => line.decidedBy),
  ].filter(Boolean);
  const recordIds = activities.flatMap((row) => [row.leadId, row.opportunityId]).filter(Boolean);
  const ctx = await loadHistoryContext(user, [...audits, ...tombstones], { userIds, recordIds });

  const callByActivity = new Map(calls.map((row) => [row.activityId, row]));
  const messageByActivity = new Map(messages.map((row) => [row.activityId, row]));
  // Activities about a lead whose phone and email this person may not have: both stay out of them (closed-numbers.ts).
  const closed = await aboutClosedLead(user as any, activities);
  const closedIds = new Set(activities.filter((_, index) => closed[index]).map((row) => row.id));
  const auditsByEntity = new Map<string, AuditRowLike[]>();
  for (const row of await historyWithoutClosedNumbers(user as any, audits)) auditsByEntity.set(row.entityId, [...(auditsByEntity.get(row.entityId) ?? []), row]);
  const leadHidden = ctx.hidden("LEAD", null);
  const contextLink = entityType === "LEAD" ? "leadId" : "opportunityId";

  const commMessageFields = (message: any, activity: any, leadClosed: boolean): FeedField[] => {
    const sender = message.senderIdentityId ? senderById.get(message.senderIdentityId) : null;
    return [
      ...field("Channel", "TEXT", "Email"),
      ...field("From", "TEXT", sender ? (sender.name ? `${sender.name} <${sender.address}>` : sender.address) : null),
      ...(leadClosed || leadHidden.has("email") ? [] : field("To", "TEXT", message.recipient)),
      ...field(message.heldBack ? "Message" : "Subject", "TEXT", message.subject),
      ...field("Delivery status", "TEXT", statusDisplay("delivery", activity.outcome ?? message.status).label),
      ...field("Latest activity", "TEXT", activity.latestEventType ? latestActivityWord(activity.latestEventType) : null),
      ...field("Accepted for delivery", "DATETIME", iso(message.acceptedAt)),
      ...field("Sent by", "TEXT", entryPointLabel(message.entryPoint)),
      ...field("Reason", "TEXT", ["FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"].includes(message.status) ? timelineReason(message.error) : null),
    ];
  };

  // Messages and notes as this person may read them.
  // One that shows a field hidden from them has a sentence instead of its words (merged-fields.ts); the notes
  // and saved changes of its activity repeat those words, except on the Communications path.
  const heldNotes = new Set<string>();
  for (const row of messages) {
    if (!row.heldBack) continue;
    row.subject = row.dispatcher === "COMM_SERVICE" ? TEXT_LEFT_OUT : null;
    row.body = TEXT_LEFT_OUT;
    if (row.dispatcher !== "COMM_SERVICE") heldNotes.add(row.activityId);
  }
  for (const id of heldNotes) auditsByEntity.set(id, (auditsByEntity.get(id) ?? []).map((row) => ({ ...row, before: historyWithoutNotes(row.before), after: historyWithoutNotes(row.after), diff: historyWithoutNotes(row.diff) })));
  for (const row of messages) { row.subject = ctx.clean(row.subject); row.body = ctx.clean(row.body); row.error = ctx.clean(row.error); }
  for (const row of notes.concat(pinnedNotes)) row.content = ctx.clean(row.content);

  /** The other record an activity belongs to. */
  const recordLinks = (activity: { leadId?: string | null; opportunityId?: string | null }): FeedItem["links"] => {
    const links: FeedItem["links"] = [];
    if (activity.leadId && contextLink !== "leadId") {
      const hidden = ctx.hiddenRecords.has(activity.leadId);
      links.push({ label: hidden && !ctx.records.has(activity.leadId) ? CANT_OPEN_LEAD : `Lead: ${ctx.records.get(activity.leadId) ?? "open"}`, href: hidden ? null : `/dashboard/leads/${activity.leadId}` });
    }
    if (activity.opportunityId && contextLink !== "opportunityId") {
      const hidden = ctx.hiddenRecords.has(activity.opportunityId);
      links.push({ label: hidden ? CANT_OPEN_OPPORTUNITY : `Opportunity: ${ctx.records.get(activity.opportunityId) ?? "open"}`, href: hidden ? null : `/dashboard/opportunities/${activity.opportunityId}` });
    }
    return links;
  };

  const activityItem = (raw: any, sortAt: string | null): FeedItem => {
    const chatMessage = whatsApp.byActivity.get(raw.id);
    if (chatMessage) {
      const entry = timelineEntry(user as never, chatMessage, whatsApp.canRead);
      const type = typeById.get(raw.typeId);
      return {
        id: raw.id, kind: "activity", entity: "ACTIVITY", at: iso(chatMessage.occurredAt)!, icon: type?.icon ?? null, color: type?.color ?? null, title: type?.name ?? "WhatsApp",
        outcome: entry.outcome, excerpt: entry.excerpt, addedBy: entry.by, details: entry.details, links: recordLinks(raw), lastModified: null, history: [],
        ...(entry.whatsapp ? { whatsapp: entry.whatsapp } : {}),
      };
    }
    const leadClosed = closedIds.has(raw.id);
    const activity = maskActivityForUser(user as any, { ...raw, ...(leadClosed ? { notes: stripCallNumberLines(raw.notes) } : {}), ...(heldNotes.has(raw.id) ? { notes: null } : {}), outcomeLabel: dispositionOutcomes.get(raw.id) ?? null, customFields: customValues.get(raw.id) ?? {} });
    const type = typeById.get(activity.typeId);
    const call = callByActivity.get(activity.id);
    const message = messageByActivity.get(activity.id);
    const comm = message?.dispatcher === "COMM_SERVICE" ? message : null;
    const disposition = isDisposition(activity);
    const written = userNotes(activity.notes, call ? "call" : message ? "message" : null, comm ? null : message);
    const notes = disposition && activity.outcomeLabel ? dispositionNotes(written) : written;
    const agent = call?.agentId ? ctx.users.get(call.agentId)?.name ?? null : null;
    // Its activity says "Queued" until there is an answer (SVC-01).
    const waiting = message && !comm && message.status === "UNKNOWN_ACCEPTANCE" ? statusDisplay("delivery", message.status) : null;
    const outcome = waiting ?? (activity.outcomeLabel ? { label: activity.outcomeLabel, tone: "neutral" }
      : activity.outcome ? statusDisplay(message ? "delivery" : "outcome", activity.outcome)
        : call ? (callStatusLabel(call.status) ? { label: callStatusLabel(call.status)!, tone: "neutral" } : null) : null);
    const added = actorOf(activity.createdSource, activity.createdBy, ctx);
    const modified = lastModified(activity, ctx);
    const custom = Object.entries(activity.customFields ?? {}).flatMap(([key, value]) => {
      const resolved = fieldValue("ACTIVITY", `customFields.${key}`, value, ctx, activity.typeId);
      return resolved && resolved.value !== null ? [{ label: resolved.label, type: resolved.type, value: resolved.value }] : [];
    });
    const sla = activity.slaStatus && activity.slaStatus !== "PENDING" ? statusDisplay("sla", activity.slaStatus).label : null;
    const links = recordLinks(activity);
    const captured = captures.get(activity.id);
    const passed = captured ? showCapturedValues(captured, ctx, { leadClosed }) : [];
    return {
      id: activity.id,
      kind: "activity",
      entity: "ACTIVITY",
      at: iso(activity.createdAt)!,
      icon: type?.icon ?? null,
      color: type?.color ?? null,
      // A call reads "Outgoing call · 3 min 20 s", then its status in words (23 Dec 2026).
      title: call ? callSummary(call) : disposition ? "Disposition" : type?.name ?? "Activity",
      outcome,
      // An email's compact entry says its subject (owner, 25 Dec 2026). A client-domain email keeps its subject
      // on its own record from that day on; older ones have it only inside the sealed copy.
      excerpt: comm ? comm.subject || null : message ? message.subject || firstLine(message.body) : firstLine(notes) ?? (agent ? `With ${agent}` : null),
      addedBy: added,
      // Only when an event moved the card (the browser groups by it; the card keeps its own time).
      ...(sortAt && Math.floor(Date.parse(sortAt)) !== Date.parse(iso(activity.createdAt)!) ? { sortAt: new Date(Date.parse(sortAt)).toISOString() } : {}),
      ...(comm ? {
        message: {
          ref: comm.id,
          latest: raw.latestEventType && raw.latestEventAt ? { type: raw.latestEventType, label: latestActivityWord(raw.latestEventType), at: iso(raw.latestEventAt)! } : null,
          events: eventsByMessage.get(comm.id) ?? [],
          hasContent: !!comm.snapshotId,
        },
      } : {}),
      ...(call?.recorded && isConnectedCall(call) ? { recording: { callId: String(call.id), incoming: String(call.direction ?? "").toUpperCase() === "INBOUND" } } : {}),
      ...(passed.length ? { capture: passed } : {}),
      details: [
        ...field("Notes", "LONG_TEXT", notes),
        ...(comm ? commMessageFields(comm, activity, leadClosed) : message ? [
          ...field("Channel", "TEXT", CHANNEL_LABEL[String(message.channel).toUpperCase()] ?? message.channel),
          ...(leadClosed || leadHidden.has("email") || leadHidden.has("phone") ? [] : field("To", "TEXT", message.recipient)),
          ...field("Subject", "TEXT", message.subject),
          ...field("Message", "LONG_TEXT", message.body),
          ...field("Delivery status", "TEXT", statusDisplay("delivery", message.status).label),
        ] : []),
        ...(call ? [
          ...field("Direction", "TEXT", call.direction ? String(call.direction).charAt(0) + String(call.direction).slice(1).toLowerCase() : null),
          ...(leadClosed || leadHidden.has("phone") ? [] : [...field("From", "TEXT", phone(call.fromNumber, ctx)), ...field("To", "TEXT", phone(call.toNumber, ctx))]),
          ...field("Agent", "TEXT", agent),
          ...field("Duration", "DURATION", call.duration ?? null),
          ...field("Ring time", "DURATION", call.ringSeconds ?? null),
        ] : []),
        ...field("Due", "DATETIME", iso(activity.dueAt)),
        ...field("Completed", "DATETIME", iso(activity.completedAt)),
        ...field("SLA", "TEXT", sla),
        ...field("SLA target", "DATETIME", sla ? iso(activity.slaTarget) : null),
        ...field("Repeats", "TEXT", activity.isRecurring ? activity.recurrenceRule || "Yes" : null),
        ...custom,
        ...whoWhen("Added", added, iso(activity.createdAt)),
        ...(modified ? whoWhen("Last modified", modified.by, modified.at) : []),
      ],
      links,
      lastModified: modified,
      // A call's details above are always its latest state, so the dialler's own updates to it are
      // left out of its history; people's edits (notes, custom fields) stay (review, 21 Dec 2026).
      history: call
        ? historyFor(auditsByEntity.get(activity.id) ?? [], ctx, { type: "ACTIVITY", typeId: activity.typeId }).filter((entry) => entry.by.isPerson)
        : historyFor(auditsByEntity.get(activity.id) ?? [], ctx, { type: "ACTIVITY", typeId: activity.typeId }),
      ...(type && !type.isSystem && !call && !message ? {
        edit: {
          typeId: activity.typeId, leadId: activity.leadId ?? null, opportunityId: activity.opportunityId ?? null, outcome: activity.outcome ?? null,
          notes: activity.notes ?? null, dueAt: iso(activity.dueAt) ?? null, customFields: activity.customFields ?? {},
        },
      } : {}),
    };
  };

  const noteItem = (note: any): FeedNoteItem => {
    const added = actorOf(null, note.authorId, ctx);
    const modified = lastModified(note, ctx);
    return {
      id: note.id, kind: "note", entity: "NOTE", at: iso(note.createdAt)!, icon: "StickyNote", color: null, title: "Note",
      outcome: note.isPinned ? { label: "Pinned", tone: "info" } : null,
      excerpt: firstLine(note.content),
      addedBy: added,
      details: [...field("Note", "LONG_TEXT", note.content), ...whoWhen("Added", added, iso(note.createdAt)), ...(modified ? whoWhen("Last modified", modified.by, modified.at) : [])],
      links: [],
      lastModified: modified,
      history: historyFor(auditsByEntity.get(note.id) ?? [], ctx, { type: "NOTE" }),
      note: { content: note.content ?? "", isPinned: !!note.isPinned, canEdit: note.authorId === user.id },
    };
  };

  const tombstoneItem = (row: AuditRowLike): FeedItem => {
    const isNote = row.entityType === "NOTE";
    const before = row.before ?? {};
    const type = isNote ? null : typeById.get(before.typeId);
    const deletedBy = toChangeEntry(row, ctx, { type: isNote ? "NOTE" : "ACTIVITY", typeId: before.typeId ?? null })?.by ?? actorOf(null, row.userId, ctx);
    const last = snapshotFields(before, ctx, { type: isNote ? "NOTE" : "ACTIVITY", typeId: before.typeId ?? null });
    const text = last.find((change) => change.field === (isNote ? "content" : "notes"))?.after as string | undefined;
    return {
      id: row.id, kind: "deleted", entity: isNote ? "NOTE" : "ACTIVITY", at: iso(row.createdAt)!,
      icon: "Trash2", color: null, title: `${isNote ? "Note" : type?.name ?? "Activity"} deleted`, outcome: null,
      excerpt: firstLine(text),
      addedBy: deletedBy,
      details: [
        ...last.map((change) => ({ label: change.label, type: change.type, value: change.after })),
        ...whoWhen("Added", actorOf(null, before.authorId ?? before.createdBy, ctx), iso(before.createdAt)),
      ],
      links: [], lastModified: null, history: [],
    };
  };

  const ticketItem = (ticket: TicketLine, id: string, closed: boolean): FeedItem => {
    const code = ticketCode(ticket.number);
    const subject = ticket.writtenById === user.id ? ticket.subject : hideContactsInText(user as any, ticket.subject);
    const by: ChangeActor = closed && !ticket.closedBy ? { text: "Closed by itself", href: null, kind: "SYSTEM", isPerson: false } : actorOf(null, closed ? ticket.closedBy : ticket.raiserId, ctx);
    const at = iso(closed ? ticket.closedAt : ticket.createdAt)!;
    return {
      id, kind: "ticket", entity: "TICKET", at, icon: "Ticket", color: null,
      title: closed ? `Internal ticket ${code} was closed` : `${ticket.raiserId ? by.text : "Someone who left"} raised internal ticket ${code}`,
      outcome: null, excerpt: subject, addedBy: by, details: field("Subject", "TEXT", subject),
      links: [{ label: `Open ticket ${code}`, href: ticketPath(ticket.id) }], lastModified: null, history: [],
    };
  };

  const heldItem = (line: HeldLine): FeedItem => {
    const isCall = line.kind === "CALL", isWaiting = line.state === "WAITING", at = iso(line.decidedAt ?? line.createdAt)!;
    const why = line.state === "EXPIRED" ? `nobody decided within ${HOLD_HOURS} hours` : line.state === "DROPPED" ? (line.decidedBy ? "an admin dropped it" : line.note ?? "it was dropped") : line.note ?? "something went wrong";
    const by: ChangeActor = line.decidedBy ? actorOf(null, line.decidedBy, ctx) : { text: "The CRM", href: null, kind: "SYSTEM", isPerson: false };
    return {
      id: line.id, kind: "held", entity: "HELD", at, icon: "Hourglass", color: null,
      title: isWaiting ? `${isCall ? "A call" : "A message"} waits for an admin` : isCall ? "A call wasn't made" : "A message wasn't sent",
      outcome: null, excerpt: isWaiting ? `${line.what}. The daily limit for public entries was reached.` : `${line.what}: ${why}.`, addedBy: by,
      details: [
        ...field(isCall ? "Call" : "Message", "TEXT", line.what), ...field("Started by", "TEXT", line.by), ...field(line.source === "FORM" ? "Form" : "Portal", "TEXT", line.from),
        ...field("Waiting since", "DATETIME", iso(line.createdAt)), ...(isWaiting ? field("Dropped if nobody decides by", "DATETIME", iso(line.expiresAt)) : field("Reason", "TEXT", `${why[0]!.toUpperCase()}${why.slice(1)}`)),
      ],
      links: [], lastModified: null, history: [],
    };
  };

  const heldById = new Map(held.map((line) => [line.id, line]));
  const ticketById = new Map(ticketRows.map((row) => [row.id, row]));
  const activityById = new Map(activities.map((row) => [row.id, row]));
  const noteById = new Map(notes.map((row) => [row.id, row]));
  const tombstoneById = new Map(tombstones.map((row) => [row.id, row]));
  const items = rows.flatMap((row): FeedNoteItem[] => {
    if (row.kind === "activity" && activityById.has(row.id)) return [activityItem(activityById.get(row.id), row.atText ?? iso(row.at))];
    if (row.kind === "note" && noteById.has(row.id)) return [noteItem(noteById.get(row.id))];
    if (row.kind === "deleted" && tombstoneById.has(row.id)) return [tombstoneItem(tombstoneById.get(row.id)!)];
    if (row.kind === "ticket_raised" || row.kind === "ticket_closed") {
      const ticket = ticketById.get(row.id.split(":")[0]);
      return ticket ? [ticketItem(ticket, row.id, row.kind === "ticket_closed")] : [];
    }
    if (row.kind === "held" && heldById.has(row.id)) return [heldItem(heldById.get(row.id)!)];
    return [];
  });
  const last = rows[rows.length - 1];
  return {
    items,
    ...(withPinned ? { pinned: pinnedNotes.map(noteItem) } : {}),
    nextCursor: found.length > limit && last ? encodeFeedCursor({ at: last.atText ?? iso(last.at)!, id: last.id }) : null,
    realtime: { ref: recordRealtimeRef(tenantId, entityType, entityId) },
  };
}
