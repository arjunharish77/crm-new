import { query, queryOne } from "@/lib/db/query";
import { TICKET_PRIORITIES, type CategoryConfig, type TicketPriority, type TicketQuestion } from "@/lib/internal-tickets/category";
import {
  ENDED_STATUSES, TICKET_STATUSES, ticketCode, WORKING_STATUSES,
  type TicketAnswer, type TicketDetail, type TicketFile, type TicketList, type TicketListItem, type TicketPerson, type TicketStatus, type TicketSummary, type TicketTab,
} from "@/lib/internal-tickets/types";
import { applyFilterCondition } from "@/lib/query-filters";
import { mayBeHiddenNumber, searchableText } from "@/lib/server/list-filters";
import { applyLinkedRecordClause, canOpenCase } from "@/lib/server/case-access";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { getApplication } from "@/lib/repositories/applications-postgres";
import { canRaiseTickets, canReassignTickets, ticketHandlingSql, ticketScopeSql, ticketTeamSql, ticketViewer, type TicketUser, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { answerHidden } from "@/lib/server/internal-tickets/answers";
import { getCategory, nameSql } from "@/lib/server/internal-tickets/categories";
import { leadCard } from "@/lib/server/internal-tickets/lead-card";
import { describeLinks } from "@/lib/server/internal-tickets/links";
import { ticketRefs } from "@/lib/server/internal-tickets/messages";
import { raiserHasLeft, ticketRights } from "@/lib/server/internal-tickets/rights";
import { newForSql, openTicketFor, personNames, TICKET_COLUMNS, type TicketRow } from "@/lib/server/internal-tickets/store";
import { canOpenLinked } from "@/lib/server/open-links";
import { hideContactsInText, hideContactsInValue } from "@/lib/server/record-privacy";
import { recordRealtimeRef } from "@/lib/server/realtime-record-refs";

// Reading tickets: the list with its tabs and filters, the counts, and one ticket. Every query goes through
// ticketScopeSql, so a person only ever finds, counts or opens what is theirs to open.

const quoted = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
const ENDED = quoted(ENDED_STATUSES);
const WORKING = quoted(WORKING_STATUSES);
export const LATE_SQL = `(t.status in (${WORKING}) and t."solveDueAt" is not null and t."solveDueAt" <= now())`;

/** Tickets this person is personally in: what the number on the menu counts. Found by their own indexes, so a workspace with many tickets doesn't slow it down. `$1` is the workspace. */
function personalSql(viewer: TicketViewer, values: unknown[]): string {
  const me = `$${values.push(viewer.id)}`;
  const mine = (column: string) => `select x.id from "InternalTicket" x where x."tenantId" = $1 and x."${column}" = ${me}`;
  return `t.id in (${mine("raiserId")} union ${mine("raisedForId")} union ${mine("handlerId")}
    union select x.id from "InternalTicket" x where x."tenantId" = $1 and x.status = 'WAITING_APPROVAL' and ${me} = any(x."approverIds")
    union select f."ticketId" from "InternalTicketFollower" f join "InternalTicket" x on x.id = f."ticketId" where f."tenantId" = $1 and f."userId" = ${me} and x."visibility" <> 'PRIVATE'
    union select r."ticketId" from "InternalTicketRead" r where r."tenantId" = $1 and r."userId" = ${me} and r.mentioned)`;
}
/** Something this person may see and hasn't: a team note never makes it true for the raiser. Goes with the scope clause. */
function unreadSql(viewer: TicketViewer, values: unknown[]): string {
  const personal = personalSql(viewer, values);
  const handling = ticketHandlingSql(viewer, values);
  const me = `$${values.push(viewer.id)}`;
  return `(${personal} and ${newForSql(me, handling)})`;
}

function tabSql(viewer: TicketViewer, values: unknown[], tab: TicketTab): string | null {
  const me = () => `$${values.push(viewer.id)}`;
  if (tab === "raised") { const id = me(); return `(t."raiserId" = ${id} or t."raisedForId" = ${id})`; }
  if (tab === "assigned") return `t."handlerId" = ${me()}`;
  if (tab === "approvals") return `(t.status = 'WAITING_APPROVAL' and ${me()} = any(t."approverIds"))`;
  if (tab === "following") return `exists (select 1 from "InternalTicketFollower" f where f."ticketId" = t.id and f."userId" = ${me()})`;
  if (tab === "team") {
    const team = `(t."visibility" <> 'PRIVATE' and t."openedAt" is not null and ${ticketTeamSql(viewer, values)})`;
    return viewer.namedCategoryIds.length ? `(${team} or (t."visibility" = 'PRIVATE' and t."categoryId" = any($${values.push(viewer.namedCategoryIds)}::text[])))` : team;
  }
  return null;
}

export type TicketFilters = {
  /** Only these, for a file of the ticked rows. */
  ids?: readonly string[] | null;
  tab?: TicketTab; state?: "open" | "closed" | null; status?: string | null; categoryId?: string | null; handlerId?: string | null; raiserId?: string | null; priority?: string | null;
  q?: string | null; late?: boolean; unread?: boolean; from?: string | null; to?: string | null;
  leadId?: string | null; opportunityId?: string | null; applicationId?: string | null; caseId?: string | null;
  /** { questionId: value }, with a category. */
  answers?: Record<string, unknown> | null;
  sort?: { id: string; desc: boolean } | null; page?: number; limit?: number;
};

const SORTS: Record<string, string> = {
  number: `t."number"`, subject: "lower(t.subject)", createdAt: `t."createdAt"`, lastActivityAt: `t."lastActivityAt"`, solveDueAt: `case when t.status in (${WORKING}) then t."solveDueAt" end`,
  priority: `array_position(array[${quoted(TICKET_PRIORITIES)}], t.priority)`, status: `array_position(array[${quoted(TICKET_STATUSES)}], t.status)`,
};
const whole = (value: unknown, fallback: number) => (Number.isFinite(Number(value)) && value !== null && value !== "" ? Math.trunc(Number(value)) : fallback);
const isDay = (value?: string | null): value is string => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);

/** `where` for this person's tickets under these filters, with its values from $1. */
export async function ticketWhere(viewer: TicketViewer, filters: TicketFilters): Promise<{ sql: string; values: unknown[] }> {
  const { user, tenantId } = viewer;
  const values: unknown[] = [tenantId];
  const bind = (value: unknown) => `$${values.push(value)}`;
  const clauses = [`t."tenantId" = $1`];
  clauses.push(ticketScopeSql(viewer, values));
  if (filters.ids) clauses.push(`t.id = any(${bind([...filters.ids])}::text[])`);
  const tab = filters.tab ? tabSql(viewer, values, filters.tab) : null;
  if (tab) clauses.push(tab);
  if (filters.state === "open") clauses.push(`t.status not in (${ENDED})`);
  else if (filters.state === "closed") clauses.push(`t.status in (${ENDED})`);
  const statuses = (filters.status ?? "").split(",").filter((status) => (TICKET_STATUSES as readonly string[]).includes(status));
  if (statuses.length) clauses.push(`t.status = any(${bind(statuses)}::text[])`);
  else if (filters.status) clauses.push("false");
  if (filters.categoryId) clauses.push(`t."categoryId" = ${bind(filters.categoryId)}`);
  if (filters.priority) clauses.push(`t.priority = ${bind(filters.priority)}`);
  if (filters.handlerId === "none") clauses.push(`t."handlerId" is null`);
  else if (filters.handlerId) clauses.push(`t."handlerId" = ${bind(filters.handlerId === "me" ? viewer.id : filters.handlerId)}`);
  if (filters.raiserId) { const id = bind(filters.raiserId === "me" ? viewer.id : filters.raiserId); clauses.push(`(t."raiserId" = ${id} or t."raisedForId" = ${id})`); }
  if (filters.late) clauses.push(LATE_SQL);
  if (filters.unread) clauses.push(unreadSql(viewer, values));
  if (isDay(filters.from) || isDay(filters.to)) {
    applyFilterCondition(clauses, values, "createdAt", "between", [isDay(filters.from) ? filters.from : "1970-01-01", isDay(filters.to) ? filters.to : "2999-12-31"], "date", await getTenantTimeZone(tenantId), `t."createdAt"`);
  }
  // The tabs on a record: only for someone who can open the record itself, with the ones merged into it.
  if (filters.leadId) applyLinkedRecordClause(clauses, values, user as any, 1, "LEAD", filters.leadId, `t."leadId"`);
  if (filters.opportunityId) {
    clauses.push(`t."linkType" = 'OPPORTUNITY'`);
    applyLinkedRecordClause(clauses, values, user as any, 1, "OPPORTUNITY", filters.opportunityId, `t."opportunityId"`);
  }
  if (filters.applicationId) clauses.push((await getApplication(user as any, filters.applicationId).catch(() => null)) ? `t."applicationId" = ${bind(filters.applicationId)}` : "false");
  if (filters.caseId) clauses.push((await canOpenCase(user as any, filters.caseId)) ? `t."caseId" = ${bind(filters.caseId)}` : "false");
  const search = filters.q?.trim().slice(0, 200);
  if (search) {
    const number = /^(?:#|it-?\s*)?(\d{1,9})$/i.exec(search)?.[1];
    const ways: string[] = [];
    if (number) ways.push(`t."number" = ${bind(Number(number))}`);
    // Something that may be a number hidden from this person isn't looked for in the words.
    if (!mayBeHiddenNumber(user as any, search)) ways.push(`${searchableText(user as any, "t.subject")} ilike ${bind(`%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`)}`);
    clauses.push(ways.length ? `(${ways.join(" or ")})` : "false");
  }
  if (filters.categoryId && filters.answers && Object.keys(filters.answers).length) {
    const questions = (await getCategory(tenantId, filters.categoryId))?.config.questions ?? [];
    for (const [id, value] of Object.entries(filters.answers).slice(0, 20)) {
      if (value === null || value === undefined || value === "") continue;
      const question = questions.find((entry) => entry.id === id);
      if (!question || question.type === "FILE" || answerHidden(user, question) || (["TEXT", "NUMBER"].includes(question.type) && mayBeHiddenNumber(user as any, String(value)))) { clauses.push("false"); continue; }
      // The ticket keeps the question as it was: it may start from a hidden detail there, though it no longer does here.
      const before = await query<{ leadField: string }>(`select distinct q ->> 'leadField' as "leadField" from "InternalTicket" t cross join lateral jsonb_array_elements(t.questions) q where t."tenantId" = $1 and t."categoryId" = $2 and q ->> 'id' = $3 and q ->> 'leadField' is not null`, [tenantId, filters.categoryId, id]);
      const closed = before.map((entry) => entry.leadField).filter((leadField) => answerHidden(user, { leadField }));
      if (closed.length) clauses.push(`not exists (select 1 from jsonb_array_elements(t.questions) q where q ->> 'id' = ${bind(id)}::text and q ->> 'leadField' = any(${bind(closed)}::text[]))`);
      const stored = `(t.answers ->> ${bind(id)}::text)`;
      if (question.type === "TEXT") clauses.push(`${searchableText(user as any, stored)} ilike ${bind(`%${String(value).slice(0, 200).replace(/[\\%_]/g, (match) => `\\${match}`)}%`)}`);
      else clauses.push(`${stored} = ${bind(question.type === "NUMBER" ? String(Number(value)) : String(value))}::text`);
    }
  }
  return { sql: `where ${clauses.join(" and ")}`, values };
}

const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);
type ListRow = TicketRow & { categoryName: string; teamName: string | null; unread: boolean; handling: boolean };
const LIST_COLUMNS = `${TICKET_COLUMNS}, (select c.name from "InternalTicketCategory" c where c.id = t."categoryId") as "categoryName",
  case t."queueKind" when 'TEAM' then (select x.name from "Team" x where x."tenantId" = $1 and x.id::text = t."queueId") when 'GROUP' then (select x.name from "SalesGroup" x where x."tenantId" = $1 and x.id = t."queueId") end as "teamName"`;

async function toItems(viewer: TicketViewer, rows: ListRow[]): Promise<TicketListItem[]> {
  const [names, links] = await Promise.all([
    personNames(viewer.tenantId, rows.flatMap((row) => [row.raiserId, row.raisedForId, row.handlerId])),
    describeLinks(viewer.user, viewer.tenantId, rows),
  ]);
  const person = (id: string | null): TicketPerson | null => (id ? { id, name: names.get(id) ?? "Someone who left" } : null);
  const now = Date.now();
  return rows.map((row, index) => {
    const working = WORKING_STATUSES.includes(row.status);
    return {
      id: row.id, number: row.number, code: ticketCode(row.number), subject: row.writtenById === viewer.id ? row.subject : hideContactsInText(viewer.user as any, row.subject),
      status: row.status, priority: row.priority, category: { id: row.categoryId, name: row.categoryName }, visibility: row.visibility,
      raiser: person(row.raiserId), raisedFor: person(row.raisedForId), handler: person(row.handlerId), team: row.teamName, link: links[index],
      solveDueAt: working ? iso(row.solveDueAt) : null, late: working && !!row.solveDueAt && new Date(row.solveDueAt).getTime() <= now,
      reopenCount: row.reopenCount, unread: row.unread, handling: row.handling, createdAt: iso(row.createdAt)!, lastActivityAt: iso(row.lastActivityAt)!, resolvedAt: iso(row.resolvedAt), closedAt: iso(row.closedAt),
    };
  });
}

export async function listTickets(user: TicketUser, filters: TicketFilters = {}): Promise<TicketList> {
  const viewer = await ticketViewer(user);
  const { sql, values } = await ticketWhere(viewer, filters);
  const page = Math.min(1_000_000, Math.max(1, whole(filters.page, 1)));
  const limit = Math.min(200, Math.max(1, whole(filters.limit, 25)));
  const sort = filters.sort && Object.hasOwn(SORTS, filters.sort.id) ? `${SORTS[filters.sort.id]} ${filters.sort.desc ? "desc" : "asc"} nulls last, ` : "";
  const total = await queryOne<{ count: number }>(`select count(*)::int as count from "InternalTicket" t ${sql}`, values);
  const listValues = [...values];
  const unread = unreadSql(viewer, listValues);
  const handling = ticketHandlingSql(viewer, listValues);
  const rows = await query<ListRow>(`select ${LIST_COLUMNS}, ${unread} as unread, ${handling} as handling from "InternalTicket" t ${sql} order by ${sort}t."lastActivityAt" desc, t.id limit ${limit} offset ${(page - 1) * limit}`, listValues);
  return { items: await toItems(viewer, rows), total: total?.count ?? 0, page, limit };
}

/** What "Select all matching" selects: the ids behind the list's own filters, `most` of them. */
export async function ticketIds(user: TicketUser, filters: TicketFilters, most: number): Promise<{ ids: string[]; truncated: boolean; cap: number }> {
  const { sql, values } = await ticketWhere(await ticketViewer(user), filters);
  const rows = await query<{ id: string }>(`select t.id from "InternalTicket" t ${sql} order by t."lastActivityAt" desc, t.id limit ${Math.trunc(most) + 1}`, values);
  return { ids: rows.slice(0, most).map((row) => row.id), truncated: rows.length > most, cap: most };
}

/** Everything for an export, in the list's own order. */
export async function allTickets(user: TicketUser, filters: TicketFilters, most: number): Promise<TicketListItem[]> {
  const items: TicketListItem[] = [];
  for (let page = 1; items.length < most; page++) {
    const next = await listTickets(user, { ...filters, page, limit: 200 });
    items.push(...next.items);
    if (next.items.length < 200) break;
  }
  return items.slice(0, most);
}

export async function ticketSummary(user: TicketUser): Promise<TicketSummary> {
  const viewer = await ticketViewer(user);
  const values: unknown[] = [viewer.tenantId];
  const scope = ticketScopeSql(viewer, values);
  const count = (condition: string) => `count(*) filter (where ${condition})::int`;
  const tab = (name: TicketTab) => count(tabSql(viewer, values, name)!);
  const row = await queryOne<Record<string, number>>(
    `select ${tab("raised")} as raised, ${tab("assigned")} as assigned, ${tab("approvals")} as approvals, ${tab("team")} as team, ${tab("following")} as following from "InternalTicket" t where t."tenantId" = $1 and t.status not in (${ENDED}) and ${scope}`, values);
  const unreadValues: unknown[] = [viewer.tenantId];
  const unreadScope = ticketScopeSql(viewer, unreadValues);
  const unread = await queryOne<{ count: number }>(`select count(*)::int as count from "InternalTicket" t where t."tenantId" = $1 and ${unreadScope} and ${unreadSql(viewer, unreadValues)}`, unreadValues);
  return {
    unread: unread?.count ?? 0,
    tabs: { raised: row?.raised ?? 0, assigned: row?.assigned ?? 0, approvals: row?.approvals ?? 0, team: row?.team ?? 0, following: row?.following ?? 0 },
    canRaise: canRaiseTickets(user), canReassign: canReassignTickets(user), isAdmin: viewer.admin,
    refs: { list: recordRealtimeRef(viewer.tenantId, "TICKET", "list"), mine: recordRealtimeRef(viewer.tenantId, "TICKET", `user:${viewer.id}`) },
  };
}

/** What the list's filters offer: only categories and people of tickets this person can open. */
export async function ticketFilterChoices(user: TicketUser) {
  const viewer = await ticketViewer(user);
  const values: unknown[] = [viewer.tenantId];
  const scope = ticketScopeSql(viewer, values);
  const [categories, people] = await Promise.all([
    query<{ id: string; name: string; config: any }>(`select c.id, c.name, c."config" from "InternalTicketCategory" c where c."tenantId" = $1 and exists (select 1 from "InternalTicket" t where t."tenantId" = $1 and t."categoryId" = c.id and ${scope}) order by c."position", lower(c.name)`, values),
    query<TicketPerson & { handles: boolean; raises: boolean }>(
      `with mine as (select t."handlerId", t."raiserId", t."raisedForId" from "InternalTicket" t where t."tenantId" = $1 and ${scope})
       select u.id, ${nameSql} as name, exists (select 1 from mine where "handlerId" = u.id) as handles, exists (select 1 from mine where "raiserId" = u.id or "raisedForId" = u.id) as raises
         from "User" u where u."tenantId" = $1 and u.id in (select "handlerId" from mine union select "raiserId" from mine union select "raisedForId" from mine) order by lower(${nameSql})`, values),
  ]);
  const questionsOf = (config: any): TicketQuestion[] => (Array.isArray(config?.questions) ? config.questions : []);
  return {
    categories: categories.map((category) => ({ id: category.id, name: category.name, questions: questionsOf(category.config).filter((question) => question.type !== "FILE" && !answerHidden(user, question)).map(({ id, label, type, options }) => ({ id, label, type, options: options ?? [] })) })),
    handlers: people.filter((person) => person.handles).map(({ id, name }) => ({ id, name })),
    raisers: people.filter((person) => person.raises).map(({ id, name }) => ({ id, name })),
  };
}
export type TicketFilterChoices = Awaited<ReturnType<typeof ticketFilterChoices>>;

/** One ticket with everything its page shows apart from the chat. */
export async function readTicketDetail(user: TicketUser, id: string): Promise<TicketDetail> {
  const viewer = await ticketViewer(user);
  const { tenantId } = viewer;
  const { row, sides, category } = await openTicketFor(viewer, id);
  const config: CategoryConfig = category.config;
  const listValues: unknown[] = [tenantId, id];
  const [[listRow], files, followers, followUpRows, raiserLeft] = await Promise.all([
    query<ListRow>(`select ${LIST_COLUMNS}, ${unreadSql(viewer, listValues)} as unread from "InternalTicket" t where t."tenantId" = $1 and t.id = $2`, listValues),
    query<TicketFile & { questionId: string }>(`select id, filename, "contentType", "byteSize", "questionId" from "InternalTicketFile" where "tenantId" = $1 and "ticketId" = $2 and "questionId" is not null order by "createdAt", id`, [tenantId, id]),
    query<TicketPerson>(`select u.id, ${nameSql} as name from "InternalTicketFollower" f join "User" u on u.id = f."userId" where f."tenantId" = $1 and f."ticketId" = $2 order by lower(${nameSql})`, [tenantId, id]),
    relatedTickets(viewer, row),
    raiserHasLeft(row),
  ]);
  const [item] = await toItems(viewer, [listRow]);
  const names = await personNames(tenantId, [...row.approverIds, row.approvalDecidedBy, row.resolvedBy]);
  const person = (personId: string | null): TicketPerson | null => (personId ? { id: personId, name: names.get(personId) ?? "Someone who left" } : null);
  // Their own words are shown as they wrote them.
  const mine = row.writtenById === viewer.id;
  const answers: TicketAnswer[] = row.questions.map((question: TicketQuestion) => {
    const hidden = !mine && answerHidden(user, question);
    const value = row.answers[question.id] ?? null;
    return {
      questionId: question.id, label: question.label, type: question.type, hidden,
      value: hidden ? null : mine ? value : hideContactsInValue(user as any, value),
      files: files.filter((file) => file.questionId === question.id).map(({ questionId: _question, ...file }) => file),
    };
  });
  // The few lead details an admin chose, for the people who handle or approve it and can't open the lead. Not for the
  // raiser, who could otherwise look into a lead by raising a ticket about an opportunity or a case of it.
  const needsCard = !!row.leadId && row.leadShown && !sides.raiser && (sides.handling || sides.approver) && !(await canOpenLinked(user as any, "LEAD", row.leadId));
  const working = WORKING_STATUSES.includes(row.status);
  return {
    ...item, handling: sides.handling, teamNotes: config.teamNotes, questions: row.questions, answers,
    leadCard: needsCard ? await leadCard(user, tenantId, row.leadId!, config.leadCardFields) : [],
    approval: row.approverIds.length ? { waiting: row.status === "WAITING_APPROVAL", approvers: row.approverIds.map((entry) => person(entry)!), askedAt: iso(row.approvalAskedAt), decidedAt: iso(row.approvalDecidedAt), decidedBy: person(row.approvalDecidedBy) } : null,
    firstReplyDueAt: working && row.status !== "WAITING_RAISER" && !row.firstRepliedAt ? iso(row.firstReplyDueAt) : null, firstRepliedAt: iso(row.firstRepliedAt), solveMinutesLeft: row.status === "WAITING_RAISER" ? row.solveMinutesLeft : null,
    resolution: row.resolvedAt ? { note: row.resolvedBy === viewer.id ? row.resolutionNote ?? "" : hideContactsInText(user as any, row.resolutionNote ?? ""), at: iso(row.resolvedAt)!, by: person(row.resolvedBy), closesAt: iso(row.closeAt) } : null,
    closedByItself: row.status === "CLOSED" && !row.closedBy, reopenUntil: iso(row.reopenUntil),
    followers: row.visibility === "PRIVATE" ? [] : followers, ...followUpRows,
    can: ticketRights(viewer, row, sides, config, raiserLeft), refs: ticketRefs(tenantId, id),
  };
}

/** The ticket this one follows up, and the ones that follow this one: only those this person can open. */
async function relatedTickets(viewer: TicketViewer, row: TicketRow): Promise<Pick<TicketDetail, "followUpOf" | "followUps">> {
  const values: unknown[] = [viewer.tenantId, row.id, row.followUpOfId];
  const found = await query<{ id: string; number: number; subject: string; status: TicketStatus; followUpOfId: string | null }>(
    `select t.id, t."number", t.subject, t.status, t."followUpOfId" from "InternalTicket" t where t."tenantId" = $1 and (t."followUpOfId" = $2 or t.id = $3) and ${ticketScopeSql(viewer, values)} order by t."number"`, values);
  const shown = found.map((ticket) => ({ id: ticket.id, code: ticketCode(ticket.number), subject: hideContactsInText(viewer.user as any, ticket.subject), status: ticket.status }));
  const before = shown.find((ticket) => ticket.id === row.followUpOfId);
  return { followUpOf: before ? { id: before.id, code: before.code, subject: before.subject } : null, followUps: shown.filter((ticket) => ticket.id !== row.followUpOfId) };
}

export type { TicketPriority };
