import { randomUUID } from "crypto";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { minutesForPriority, type CategoryConfig, type TicketPriority, type TicketVisibility, type WorkingHours } from "@/lib/internal-tickets/category";
import { textToMessageDoc, type MessageDoc } from "@/lib/internal-tickets/message-doc";
import type { TicketEvent, TicketLinkType, TicketStatus } from "@/lib/internal-tickets/types";
import { ticketSides, type TicketSides, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { ACTIVE_STAFF_SQL, categoryPeople, getCategory, nameSql, ticketWorkingHours, type CategoryRow } from "@/lib/server/internal-tickets/categories";
import { cleanInput } from "@/lib/server/internal-tickets/clean";
import { ticketNotFound } from "@/lib/server/internal-tickets/errors";
import { ticketRun } from "@/lib/server/internal-tickets/run";
import { shareOut } from "@/lib/server/internal-tickets/share-out";
import type { TicketAlert } from "@/lib/server/internal-tickets/notify";
import { addWorkingMinutes, workingMinutesBetween } from "@/lib/server/internal-tickets/working-time";

// The stored ticket and the steps several changes share: writing a line in the chat, opening it to its team,
// and its deadlines. Used by raise.ts, actions.ts, messages.ts and jobs.ts, always inside their transaction.

export type TicketRow = {
  id: string; tenantId: string; number: number; categoryId: string; subject: string; status: TicketStatus; priority: TicketPriority; visibility: TicketVisibility;
  raiserId: string | null; raisedForId: string | null; writtenById: string | null; handlerId: string | null; wantedHandlerId: string | null; previousHandlerId: string | null; queueKind: "CATEGORY" | "TEAM" | "GROUP"; queueId: string | null; openedAt: Date | null;
  questions: any[]; answers: Record<string, any>;
  linkType: TicketLinkType | null; leadId: string | null; opportunityId: string | null; applicationId: string | null; caseId: string | null; leadShown: boolean; followUpOfId: string | null;
  approverIds: string[]; approvalAskedAt: Date | null; approvalRemindedAt: Date | null; approvalDecidedAt: Date | null; approvalDecidedBy: string | null;
  firstReplyMinutes: number | null; solveMinutes: number | null; firstReplyDueAt: Date | null; firstRepliedAt: Date | null; solveDueAt: Date | null; solveMinutesLeft: number | null; waitingSince: Date | null; waitedSeconds: number;
  firstReplyWarnedAt: Date | null; firstReplyMissedAt: Date | null; solveWarnedAt: Date | null; solveMissedAt: Date | null; wasLate: boolean;
  resolvedAt: Date | null; resolvedBy: string | null; resolutionNote: string | null; closeAt: Date | null; closedAt: Date | null; closedBy: string | null; reopenUntil: Date | null; reopenCount: number;
  createdAt: Date; lastActivityAt: Date;
};
export const TICKET_COLUMNS = `t.id, t."tenantId", t."number", t."categoryId", t.subject, t.status, t.priority, t.visibility, t."raiserId", t."raisedForId", t."writtenById", t."handlerId", t."wantedHandlerId", t."previousHandlerId", t."queueKind", t."queueId", t."openedAt",
  t.questions, t.answers, t."linkType", t."leadId", t."opportunityId", t."applicationId", t."caseId", t."leadShown", t."followUpOfId",
  t."approverIds", t."approvalAskedAt", t."approvalRemindedAt", t."approvalDecidedAt", t."approvalDecidedBy",
  t."firstReplyMinutes", t."solveMinutes", t."firstReplyDueAt", t."firstRepliedAt", t."solveDueAt", t."solveMinutesLeft", t."waitingSince", t."waitedSeconds",
  t."firstReplyWarnedAt", t."firstReplyMissedAt", t."solveWarnedAt", t."solveMissedAt", t."wasLate",
  t."resolvedAt", t."resolvedBy", t."resolutionNote", t."closeAt", t."closedAt", t."closedBy", t."reopenUntil", t."reopenCount", t."createdAt", t."lastActivityAt"`;

export async function lockTicket(tenantId: string, id: string, client: Queryable): Promise<TicketRow | null> {
  return queryOne<TicketRow>(`select ${TICKET_COLUMNS} from "InternalTicket" t where t."tenantId" = $1 and t.id = $2 for update of t`, [tenantId, id], client);
}

export type OpenTicket = { row: TicketRow; sides: TicketSides; category: CategoryRow };
/** The ticket for somebody who can open it, locked when a transaction is given with `lock`. Anyone else gets the same "not found" as for no ticket. */
export async function openTicketFor(viewer: TicketViewer, id: string, client?: Queryable, lock = false): Promise<OpenTicket> {
  const row = lock && client ? await lockTicket(viewer.tenantId, id, client) : await queryOne<TicketRow>(`select ${TICKET_COLUMNS} from "InternalTicket" t where t."tenantId" = $1 and t.id = $2`, [viewer.tenantId, id], client);
  if (!row) throw ticketNotFound();
  const following = !!(await queryOne(`select "userId" from "InternalTicketFollower" where "ticketId" = $1 and "userId" = $2`, [id, viewer.id], client));
  const sides = ticketSides(viewer, row, following);
  if (!sides.canOpen) throw ticketNotFound();
  const category = await getCategory(viewer.tenantId, row.categoryId, client);
  if (!category) throw ticketNotFound();
  return { row, sides, category };
}

const COLUMN = /^[A-Za-z]+$/;
/** Saves these columns. `quiet`: a change the raiser mustn't notice (a team note) leaves "last activity" alone. */
export async function updateTicket(client: Queryable, row: Pick<TicketRow, "id" | "tenantId">, changes: Partial<Record<keyof TicketRow, unknown>>, options: { quiet?: boolean } = {}) {
  // Whom it was taken from only matters until somebody has it.
  const values = changes.handlerId ? { ...changes, previousHandlerId: null } : changes;
  const entries = Object.entries(values);
  if (entries.some(([column]) => !COLUMN.test(column))) throw new Error("TICKET_COLUMN");
  const sets = entries.map(([column], index) => `"${column}" = $${index + 3}`);
  await execute(
    `update "InternalTicket" set ${[...sets, `"updatedAt" = now()`, ...(options.quiet ? [] : [`"lastActivityAt" = clock_timestamp()`])].join(", ")} where "tenantId" = $1 and id = $2`,
    [row.tenantId, row.id, ...entries.map(([column, value]) => (column === "questions" || column === "answers" ? jsonbParam(value) : value))], client);
  Object.assign(row, values);
}

export async function addEvent(client: Queryable, row: Pick<TicketRow, "id" | "tenantId">, authorId: string | null, event: TicketEvent) {
  await execute(`insert into "InternalTicketMessage" (id, "tenantId", "ticketId", kind, "authorId", body, "createdAt") values ($1,$2,$3,'EVENT',$4,$5,clock_timestamp())`,
    [randomUUID(), row.tenantId, row.id, authorId, jsonbParam(cleanInput(event))], client);
}

export async function personNames(tenantId: string, ids: ReadonlyArray<string | null | undefined>, client?: Queryable): Promise<Map<string, string>> {
  const asked = [...new Set(ids.filter((id): id is string => !!id))];
  if (!asked.length) return new Map();
  return new Map((await query<{ id: string; name: string }>(`select u.id, ${nameSql} as name from "User" u where u."tenantId" = $1 and u.id = any($2::text[])`, [tenantId, asked], client)).map((person) => [person.id, person.name]));
}

// --- Deadlines ---

export type Clock = { hours: WorkingHours | null; timeZone: string };
export async function clockFor(tenantId: string, config: CategoryConfig, client?: Queryable): Promise<Clock> {
  const { hours, timeZone } = await ticketWorkingHours(tenantId, client);
  return { hours: config.deadlines.workingHours ? hours : null, timeZone };
}

/** The due times counted from now, with the marks of an earlier round cleared. */
export function startDeadlines(config: CategoryConfig, priority: TicketPriority, clock: Clock, now: Date, options: { firstReply: boolean }) {
  const due = (minutes: number | null) => (minutes === null ? null : addWorkingMinutes(now, minutes, clock.hours, clock.timeZone));
  const [firstReplyMinutes, solveMinutes] = [config.deadlines.firstReplyMinutes, config.deadlines.solveMinutes].map((minutes) => minutesForPriority(minutes, priority, config.deadlines));
  return {
    ...(options.firstReply ? { firstReplyMinutes, firstReplyDueAt: due(firstReplyMinutes), firstReplyWarnedAt: null, firstReplyMissedAt: null } : {}),
    solveMinutes, solveDueAt: due(solveMinutes), solveWarnedAt: null, solveMissedAt: null, solveMinutesLeft: null,
  };
}

/** The deadlines stop while the raiser is asked something. The first reply keeps its due time as it was at `waitingSince`. */
export function pauseDeadline(row: TicketRow, clock: Clock, now: Date) {
  return { status: "WAITING_RAISER" as const, waitingSince: now, solveMinutesLeft: row.solveDueAt ? workingMinutesBetween(now, new Date(row.solveDueAt), clock.hours, clock.timeZone) : null, solveDueAt: null };
}
export function resumeDeadline(row: TicketRow, clock: Clock, now: Date) {
  const after = (left: number) => (left > 0 ? addWorkingMinutes(now, left, clock.hours, clock.timeZone) : new Date(now.getTime() + left * 60_000));
  const left = row.solveMinutesLeft;
  const reply = !row.firstRepliedAt && row.firstReplyDueAt && row.waitingSince ? workingMinutesBetween(new Date(row.waitingSince), new Date(row.firstReplyDueAt), clock.hours, clock.timeZone) : null;
  return {
    ...(reply === null ? {} : { firstReplyDueAt: after(reply) }),
    waitingSince: null, solveMinutesLeft: null, waitedSeconds: row.waitedSeconds + (row.waitingSince ? Math.max(0, Math.round((now.getTime() - new Date(row.waitingSince).getTime()) / 1000)) : 0),
    solveDueAt: left === null ? null : after(left),
  };
}
/**
 * Time already used stays used; what is left follows the new priority, at least 15 minutes. `given` are the minutes
 * the deadline stands for, those extra minutes included, so raising the priority and lowering it again gives none away.
 */
export function minutesAfterPriority(given: number, left: number, wanted: number): { given: number; left: number } {
  const used = given - left;
  const next = Math.max(15, wanted - used);
  return { given: used + next, left: next };
}
/** The due time under another priority. One that is late already stays late. */
export function deadlineForPriority(current: { dueAt: Date | null; given: number | null }, minutes: number | null, to: TicketPriority, config: CategoryConfig, clock: Clock, now: Date): { dueAt: Date | null; given: number | null } {
  const wanted = minutesForPriority(minutes, to, config.deadlines);
  if (!current.dueAt || current.given === null || wanted === null) return current;
  const left = workingMinutesBetween(now, new Date(current.dueAt), clock.hours, clock.timeZone);
  if (left <= 0) return current;
  const next = minutesAfterPriority(current.given, left, wanted);
  return { dueAt: addWorkingMinutes(now, next.left, clock.hours, clock.timeZone), given: next.given };
}

// --- Handing it to its team ---

export type Given = { handlerId: string | null; handlerName: string | null; empty?: boolean };

/** Gives it to someone by the category's method and writes what happened. `trying`: says nothing when nobody is free. `own`: it is being raised (share-out.ts). */
export async function shareOutTicket(client: Queryable, row: TicketRow, config: CategoryConfig, options: { trying?: boolean; own?: boolean } = {}): Promise<Given> {
  const { person, why, empty } = await shareOut(row.tenantId, row, config.sharing, client, options.own);
  if (options.trying && !person) return { handlerId: null, handlerName: null, empty };
  if (why === "PICKED_WITHOUT_SKILL") await addEvent(client, row, null, { event: "NO_ONE_WITH_SKILL", teamOnly: true });
  if (person) await addEvent(client, row, null, { event: "SHARED_OUT", to: person.name });
  else if (why === "NOBODY") await addEvent(client, row, null, { event: "NOBODY_FREE" });
  await updateTicket(client, row, { handlerId: person?.id ?? null });
  return { handlerId: person?.id ?? null, handlerName: person?.name ?? null };
}

/** The moment its team may see it: when raised, or once approved. The deadlines start here. */
export async function openToTeam(client: Queryable, row: TicketRow, config: CategoryConfig, chosen: { id: string; name: string } | null): Promise<Given> {
  const now = new Date();
  const clock = await clockFor(row.tenantId, config, client);
  await updateTicket(client, row, { status: "OPEN", openedAt: now, ...startDeadlines(config, row.priority, clock, now, { firstReply: true }) });
  if (!chosen) return shareOutTicket(client, row, config, { own: true });
  await updateTicket(client, row, { handlerId: chosen.id });
  await addEvent(client, row, null, { event: "SHARED_OUT", to: chosen.name });
  return { handlerId: chosen.id, handlerName: chosen.name };
}

/** Who hears that a ticket has arrived: its handler, or the team when it waits for somebody. */
export async function arrivalAlerts(row: TicketRow, from: string, client?: Queryable): Promise<TicketAlert[]> {
  if (row.handlerId) return [{ userIds: [row.handlerId], title: "A ticket for you", detail: `From ${from}`, type: "ASSIGNED" }];
  return [{ userIds: await waitingTeam(row, client), title: "A ticket is waiting in your team", detail: `From ${from}`, type: "WAITING_IN_TEAM" }];
}

/** Whom the raiser chose, if that person still works on the category. Never the one it was raised by or for. */
export async function wantedHandler(row: TicketRow, client?: Queryable): Promise<{ id: string; name: string } | null> {
  if (!row.wantedHandlerId || row.wantedHandlerId === row.raiserId || row.wantedHandlerId === row.raisedForId) return null;
  return (await categoryPeople(row.tenantId, row.categoryId, client)).find((person) => person.id === row.wantedHandlerId) ?? null;
}

/**
 * The team of a ticket nobody has: the people named for a private one, admins when nobody else is in the team. Never
 * whoever it was raised by or for: what these people are told (why it was assigned, that it is late) isn't for them.
 */
export async function waitingTeam(row: TicketRow, client?: Queryable): Promise<string[]> {
  const isPrivate = row.visibility === "PRIVATE";
  const member = isPrivate
    ? `exists (select 1 from "InternalTicketCategoryPerson" p where p."tenantId" = $1 and p."categoryId" = $2 and p.role = 'NAMED' and p."userId" = u.id)`
    : `(($3 = 'TEAM' and u."teamId"::text = $4) or ($3 = 'GROUP' and exists (select 1 from "SalesGroupMember" m where m."groupId" = $4 and m."userId" = u.id))
        or ($3 = 'CATEGORY' and exists (select 1 from "InternalTicketCategoryTarget" x where x."categoryId" = $2 and (
             (x.kind = 'USER' and x."targetId" = u.id) or (x.kind = 'TEAM' and x."targetId" = u."teamId"::text) or (x.kind = 'GROUP' and exists (select 1 from "SalesGroupMember" m where m."groupId" = x."targetId" and m."userId" = u.id))))))`;
  const rows = await query<{ id: string }>(`select u.id from "User" u where u."tenantId" = $1 and ${ACTIVE_STAFF_SQL} and ${member} limit 60`, [row.tenantId, row.categoryId, ...(isPrivate ? [] : [row.queueKind, row.queueId])], client);
  const notRaisers = (ids: string[]) => ids.filter((id) => id !== row.raiserId && id !== row.raisedForId);
  const people = notRaisers(rows.map((person) => person.id));
  return people.length || isPrivate ? people : notRaisers(await adminIds(row.tenantId, client));
}

export async function adminIds(tenantId: string, client?: Queryable): Promise<string[]> {
  return (await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u."deletedAt" is null and u.status = 'ACTIVE' and r.permissions -> 'modules' ->> 'admin' = 'full' and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true' limit 20`,
    [tenantId], client)).map((row) => row.id);
}

export async function followerIds(ticketId: string, client?: Queryable): Promise<string[]> {
  return (await query<{ userId: string }>(`select "userId" from "InternalTicketFollower" where "ticketId" = $1`, [ticketId], client)).map((row) => row.userId);
}

/** Who was mentioned in it: it stays among their own tickets. */
async function mentionedIds(ticketId: string, client?: Queryable): Promise<string[]> {
  return (await query<{ userId: string }>(`select "userId" from "InternalTicketRead" where "ticketId" = $1 and mentioned`, [ticketId], client)).map((row) => row.userId);
}
export async function markMentioned(client: Queryable, tenantId: string, ticketId: string, userIds: readonly string[]) {
  if (userIds.length) await execute(`insert into "InternalTicketRead" ("ticketId", "userId", "tenantId", mentioned) select $1, id, $2, true from unnest($3::text[]) id on conflict ("ticketId", "userId") do update set mentioned = true`, [ticketId, tenantId, [...new Set(userIds)]], client);
}

/** Everyone whose own count a change can move: they get a signal of their own, all others only one for open lists. */
export async function peopleOf(row: TicketRow, client?: Queryable): Promise<string[]> {
  return [...new Set([row.raiserId, row.raisedForId, row.handlerId, ...row.approverIds, ...(await mentionedIds(row.id, client)), ...(row.visibility === "PRIVATE" ? [] : await followerIds(row.id, client))].filter((id): id is string => !!id))];
}

/** This person has seen everything up to now. */
/** SQL: the ticket `t` has something this person hasn't seen. `me` is their placeholder, `handling` says whether they are on that side. */
export const newForSql = (me: string, handling: string) => `exists (select 1 from "InternalTicketMessage" m where m."ticketId" = t.id and m."authorId" is distinct from ${me} and m."deletedAt" is null
    and m."createdAt" > coalesce((select r."readAt" from "InternalTicketRead" r where r."ticketId" = t.id and r."userId" = ${me}), '-infinity'::timestamptz)
    and (m.kind = 'MESSAGE' or (m.kind = 'EVENT' and coalesce(m.body ->> 'teamOnly', 'false') <> 'true') or ${handling}))`;
/** Who changes many tickets from the list hasn't read their chats: what was new stays new. */
export async function staysNew(client: Queryable, tenantId: string, ticketId: string, userId: string, handling: boolean): Promise<boolean> {
  return !!ticketRun.getStore() && !!(await queryOne(`select t.id from "InternalTicket" t where t."tenantId" = $1 and t.id = $2 and ${newForSql("$3", "$4::boolean")}`, [tenantId, ticketId, userId, handling], client));
}
export async function markRead(client: Queryable | undefined, tenantId: string, ticketId: string, userId: string) {
  await execute(`insert into "InternalTicketRead" ("ticketId", "userId", "tenantId", "readAt") values ($1,$2,$3,clock_timestamp()) on conflict ("ticketId", "userId") do update set "readAt" = excluded."readAt"`, [ticketId, userId, tenantId], client);
}

export const plainBody = (text: string): MessageDoc => textToMessageDoc(text);
