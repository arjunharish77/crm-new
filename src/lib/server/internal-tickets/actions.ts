import { z } from "zod";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { minutesForPriority, PRIORITY_LABELS, TICKET_PRIORITIES } from "@/lib/internal-tickets/category";
import type { AssignChoices, TicketRights } from "@/lib/internal-tickets/types";
import { canReassignTickets, ticketViewer, type TicketUser, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { ACTIVE_STAFF_SQL, categoryPeople, nameSql, teamName } from "@/lib/server/internal-tickets/categories";
import { cleanInput } from "@/lib/server/internal-tickets/clean";
import { TicketError, ticketInputError, ticketMoved } from "@/lib/server/internal-tickets/errors";
import { managerOf, sendTicketAlerts, signalTicket, type TicketAlert } from "@/lib/server/internal-tickets/notify";
import { accessOf } from "@/lib/server/internal-tickets/people";
import { activeStaff } from "@/lib/server/internal-tickets/raise";
import { raiserHasLeft, ticketRights } from "@/lib/server/internal-tickets/rights";
import { countTurn } from "@/lib/server/internal-tickets/share-out";
import {
  addEvent, arrivalAlerts, clockFor, deadlineForPriority, followerIds, markRead, minutesAfterPriority, openTicketFor, openToTeam, pauseDeadline, peopleOf, personNames, resumeDeadline, shareOutTicket, startDeadlines, staysNew, updateTicket, waitingTeam, wantedHandler,
  type OpenTicket, type TicketRow,
} from "@/lib/server/internal-tickets/store";

// Every change of a ticket apart from its messages. Each locks the ticket, asks again whether this person may
// do it now, writes a line in the chat, and tells the people it is for once it is saved.

const DAY = 86_400_000;
const TOO_LONG = "Keep it under 1,000 characters.";
const reasonNeeded = (message: string) => z.string({ error: message }).trim().min(1, message).max(1000, TOO_LONG);
const reasonIfAny = z.string().trim().max(1000, TOO_LONG).nullish().transform((value) => value || null);
const parse = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> => {
  const parsed = schema.safeParse(cleanInput(value ?? {}));
  if (!parsed.success) throw ticketInputError(parsed.error);
  return parsed.data;
};

type Work = OpenTicket & { tx: Queryable; viewer: TicketViewer; now: Date; me: string; can: TicketRights };
type Result = { alerts?: TicketAlert[]; alsoSignal?: Array<string | null> } | void;

async function change(user: TicketUser, id: string, right: keyof TicketRights, refusal: string, work: (context: Work) => Promise<Result>) {
  const viewer = await ticketViewer(user);
  const { row, result } = await withTransaction({ id: user.id, tenantId: viewer.tenantId, roleId: user.roleId ?? null } as any, async (tx) => {
    const ticket = await openTicketFor(viewer, id, tx, true);
    const now = new Date();
    const can = ticketRights(viewer, ticket.row, ticket.sides, ticket.category.config, await raiserHasLeft(ticket.row, tx), now);
    if (!can[right]) throw ticketMoved(refusal);
    const before = await peopleOf(ticket.row, tx);
    const me = (await personNames(viewer.tenantId, [viewer.id], tx)).get(viewer.id) ?? "A colleague";
    const unseen = await staysNew(tx, viewer.tenantId, ticket.row.id, viewer.id, ticket.sides.handling);
    const result = (await work({ ...ticket, tx, viewer, now, me, can })) ?? {};
    if (!unseen) await markRead(tx, viewer.tenantId, ticket.row.id, viewer.id);
    await signalTicket(tx, viewer.tenantId, ticket.row.id, [viewer.id, ...before, ...(await peopleOf(ticket.row, tx)), ...(result.alsoSignal ?? []), ...(result.alerts ?? []).flatMap((alert) => alert.userIds)]);
    return { row: ticket.row, result };
  });
  await sendTicketAlerts(viewer.tenantId, row, result.alerts ?? [], user.id);
}

const raisers = (row: TicketRow) => [row.raiserId, row.raisedForId];
/** What followers hear when a ticket ends or starts again. Last in the list: whoever it concerns more has their own words. */
export async function followerAlert(row: TicketRow, title: string, type: "RESOLVED" | "CLOSED" | "REOPENED" | "CANCELLED", client?: Queryable): Promise<TicketAlert> {
  return { userIds: row.visibility === "PRIVATE" ? [] : await followerIds(row.id, client), title, type: `FOLLOWED_${type}` };
}
/** The handler's manager, when their own access lets them open this ticket. */
export async function handlersManager(row: TicketRow, client?: Queryable): Promise<string[]> {
  const manager = row.visibility === "PRIVATE" ? null : await managerOf(row.tenantId, row.handlerId, client);
  // Raised by or for that manager: they are the raiser here, and don't hear how the team is doing with it.
  if (manager && raisers(row).includes(manager)) return [];
  return manager && (await accessOf(row, [manager], client)).canOpen.has(manager) ? [manager] : [];
}

// --- The handling side ---

export const takeTicket = (user: TicketUser, id: string, value: unknown) => change(user, id, "take", "This ticket can't be taken now.", async ({ tx, row, viewer, me }) => {
  const { expectedHandlerId } = parse(z.object({ expectedHandlerId: z.string().nullish() }), value);
  sameHandler(row, expectedHandlerId);
  const previous = row.handlerId;
  const from = previous ? (await personNames(row.tenantId, [previous], tx)).get(previous) : undefined;
  await updateTicket(tx, row, { handlerId: viewer.id });
  await countTurn(row.tenantId, row.categoryId, viewer.id, tx);
  await addEvent(tx, row, viewer.id, { event: "TAKEN", ...(from ? { from } : {}) });
  return { alsoSignal: [previous], alerts: [{ userIds: [previous], title: `${me} took over your ticket`, type: "REASSIGNED" }, { userIds: raisers(row), title: `${me} is handling your ticket`, type: "HANDLER" }] };
});

function sameHandler(row: TicketRow, expected: string | null | undefined) {
  if (expected !== undefined && (expected ?? null) !== (row.handlerId ?? null)) throw ticketMoved("Someone else took or assigned this ticket in the meantime. Look at it again first.");
}

/** A ticket's own team, as its chat calls it. */
export const ownTeam = (category: string) => `the ${category} team`;
const assignSchema = z.object({ kind: z.enum(["USER", "TEAM", "GROUP", "CATEGORY"]), id: z.string().max(100).nullish(), reason: reasonNeeded("Write why you're assigning it to them."), expectedHandlerId: z.string().nullish() });
export const reassignTicket = (user: TicketUser, id: string, value: unknown) => change(user, id, "reassign", "You can't assign this ticket now.", async ({ tx, row, viewer, category, me }) => {
  const input = parse(assignSchema, value);
  sameHandler(row, input.expectedHandlerId);
  const previous = row.handlerId;
  const from = previous ? (await personNames(row.tenantId, [previous], tx)).get(previous) : undefined;
  const event = { event: "REASSIGNED" as const, ...(from ? { from } : {}), reason: input.reason ?? undefined };
  if (input.kind === "USER") {
    const [person] = await activeStaff(row.tenantId, input.id ? [input.id] : [], tx);
    if (!person) throw new TicketError("Choose the person again.", 400, { id: "Choose the person again." });
    if (raisers(row).includes(person.id)) throw new TicketError("A ticket can't be assigned to the person it was raised by or for.", 400, { id: "Choose someone else." });
    if (person.id === previous) throw new TicketError(`${person.name} is already handling it.`, 400, { id: "Choose someone else." });
    await updateTicket(tx, row, { handlerId: person.id });
    await addEvent(tx, row, viewer.id, { ...event, to: person.name });
    await countTurn(row.tenantId, row.categoryId, person.id, tx);
  } else {
    const name = input.kind === "CATEGORY" ? ownTeam(category.name) : input.id ? await teamName(row.tenantId, input.kind, input.id, tx) : null;
    if (!name) throw new TicketError("Choose the team again.", 400, { id: "Choose the team again." });
    await updateTicket(tx, row, { queueKind: input.kind, queueId: input.kind === "CATEGORY" ? null : input.id, handlerId: null, previousHandlerId: previous });
    await addEvent(tx, row, viewer.id, { ...event, to: name });
    await shareOutTicket(tx, row, category.config);
  }
  return {
    alsoSignal: [previous],
    alerts: [
      { userIds: [row.handlerId], title: `${me} assigned a ticket to you`, detail: input.reason, type: "ASSIGNED" },
      ...(row.handlerId ? [] : [{ userIds: await waitingTeam(row, tx), title: "A ticket is waiting in your team", detail: input.reason, type: "WAITING_IN_TEAM" }]),
      { userIds: [previous], title: `${me} assigned your ticket to someone else`, type: "REASSIGNED" },
      // The reason is for the people who handle it, so the raiser's alert leaves it out.
      { userIds: raisers(row), title: "Your ticket was assigned", type: "HANDLER" },
    ],
  };
});

/** Everyone who can work on tickets, apart from these, and the teams and sales groups. */
async function assignLists(tenantId: string, without: readonly string[]) {
  const [people, teams, groups] = await Promise.all([
    query<{ id: string; name: string; away: boolean }>(`select u.id, ${nameSql} as name, not coalesce(u."isAvailableForAssignment", true) as away from "User" u where u."tenantId" = $1 and ${ACTIVE_STAFF_SQL} and u.id <> all($2::text[]) order by lower(${nameSql}), u.id limit 1000`, [tenantId, without]),
    query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and "isActive" order by lower(name)`, [tenantId]),
    query<{ id: string; name: string }>(`select id, name from "SalesGroup" where "tenantId" = $1 and "isActive" order by lower(name)`, [tenantId]),
  ]);
  return { people, teams: [...teams.map((team) => ({ kind: "TEAM" as const, ...team })), ...groups.map((group) => ({ kind: "GROUP" as const, ...group }))] };
}
/** For many tickets at once: which of them can really go to whom is checked for each. */
export async function assignChoicesForMany(user: TicketUser): Promise<AssignChoices> {
  const viewer = await ticketViewer(user);
  if (!canReassignTickets(user)) throw new TicketError("Your role doesn't let you assign tickets.", 403);
  const { people, teams } = await assignLists(viewer.tenantId, []);
  return { people: people.map((person) => ({ ...person, inTeam: false })), teams: [{ kind: "CATEGORY", id: null, name: "Each ticket's own category team" }, ...teams] };
}

/** Whom it can be assigned to: anyone who can work on tickets, the ticket's own people first; and the teams and sales groups. */
export async function assignChoices(user: TicketUser, id: string): Promise<AssignChoices> {
  const viewer = await ticketViewer(user);
  const { row, sides, category } = await openTicketFor(viewer, id);
  if (!ticketRights(viewer, row, sides, category.config, false).reassign) throw ticketMoved("You can't assign this ticket now.");
  const own = new Set((await categoryPeople(viewer.tenantId, category.id)).map((person) => person.id));
  const { people, teams } = await assignLists(viewer.tenantId, [...raisers(row), row.handlerId].filter((entry): entry is string => !!entry));
  return {
    people: people.map((person) => ({ ...person, inTeam: own.has(person.id) })).sort((a, b) => Number(b.inTeam) - Number(a.inTeam)),
    teams: [{ kind: "CATEGORY", id: null, name: `${category.name} team` }, ...teams],
  };
}

export const setTicketPriority = (user: TicketUser, id: string, value: unknown) => change(user, id, "setPriority", "The priority can't be changed now.", async ({ tx, row, viewer, category, now, me }) => {
  const { priority } = parse(z.object({ priority: z.enum(TICKET_PRIORITIES, { error: "Choose a priority." }) }), value);
  if (priority === row.priority) return;
  const { config } = category;
  const clock = await clockFor(row.tenantId, config, tx);
  const previous = row.priority;
  const solve = deadlineForPriority({ dueAt: row.solveDueAt, given: row.solveMinutes }, config.deadlines.solveMinutes, priority, config, clock, now);
  // While it waits, the first reply's due time stands as it was when the waiting began.
  const reply = deadlineForPriority({ dueAt: row.firstReplyDueAt, given: row.firstReplyMinutes }, config.deadlines.firstReplyMinutes, priority, config, clock, row.status === "WAITING_RAISER" && row.waitingSince ? new Date(row.waitingSince) : now);
  // Waiting for the raiser: what is kept is the time left, with no due time.
  const [left, wanted] = [row.solveMinutesLeft, minutesForPriority(config.deadlines.solveMinutes, priority, config.deadlines)];
  const paused = left !== null && left > 0 && row.solveMinutes !== null && wanted !== null ? minutesAfterPriority(row.solveMinutes, left, wanted) : null;
  await updateTicket(tx, row, {
    priority, solveDueAt: solve.dueAt, solveMinutes: paused?.given ?? solve.given, solveMinutesLeft: paused?.left ?? left,
    ...(row.firstRepliedAt ? {} : { firstReplyDueAt: reply.dueAt, firstReplyMinutes: reply.given }),
    ...(row.solveMissedAt ? {} : { solveWarnedAt: null }), ...(row.firstReplyMissedAt ? {} : { firstReplyWarnedAt: null }),
  });
  await addEvent(tx, row, viewer.id, { event: "PRIORITY", previous, priority });
  return { alerts: [{ userIds: [row.handlerId], title: `${me} changed the priority to ${PRIORITY_LABELS[priority]}`, type: "PRIORITY" }] };
});

export const waitForRaiser = (user: TicketUser, id: string) => change(user, id, "waitForRaiser", "This ticket can't wait for the raiser now.", async ({ tx, row, viewer, category, now, me }) => {
  await updateTicket(tx, row, pauseDeadline(row, await clockFor(row.tenantId, category.config, tx), now));
  await addEvent(tx, row, viewer.id, { event: "WAITING" });
  return { alerts: [{ userIds: raisers(row), title: `${me} is waiting for your answer`, type: "WAITING" }] };
});
export const carryOnTicket = (user: TicketUser, id: string) => change(user, id, "carryOn", "This ticket isn't waiting for the raiser.", async ({ tx, row, viewer, category, now }) => {
  await updateTicket(tx, row, { status: "IN_PROGRESS", ...resumeDeadline(row, await clockFor(row.tenantId, category.config, tx), now) });
  await addEvent(tx, row, viewer.id, { event: "CARRIED_ON" });
});

export const resolveTicket = (user: TicketUser, id: string, value: unknown) => change(user, id, "resolve", "This ticket can't be marked resolved now.", async ({ tx, row, viewer, category, now, me }) => {
  const { note } = parse(z.object({ note: z.string({ error: "Write what was done." }).trim().min(1, "Write what was done.").max(2000, "Keep it under 2,000 characters.") }), value);
  if (row.status === "WAITING_RAISER") Object.assign(row, resumeDeadline(row, await clockFor(row.tenantId, category.config, tx), now));
  await updateTicket(tx, row, {
    status: "RESOLVED", resolvedAt: now, resolvedBy: viewer.id, resolutionNote: note, closeAt: new Date(now.getTime() + category.config.closeAfterDays * DAY),
    waitingSince: null, waitedSeconds: row.waitedSeconds, solveMinutesLeft: null, solveDueAt: row.solveDueAt, firstRepliedAt: row.firstRepliedAt ?? now,
    wasLate: row.wasLate || (!!row.solveDueAt && new Date(row.solveDueAt) < now),
    // Somebody who solves a ticket nobody had is the one who handled it.
    handlerId: row.handlerId ?? viewer.id,
  });
  await addEvent(tx, row, viewer.id, { event: "RESOLVED", reason: note });
  return { alerts: [{ userIds: raisers(row), title: `${me} marked your ticket resolved`, detail: "Is it solved?", type: "RESOLVED" }, await followerAlert(row, `${me} resolved a ticket you follow`, "RESOLVED", tx)] };
});

// --- The raiser's side ---

export const closedValues = (category: OpenTicket["category"], now: Date, by: string | null) => ({ status: "CLOSED" as const, closedAt: now, closedBy: by, closeAt: null, reopenUntil: new Date(now.getTime() + category.config.reopenDays * DAY) });

export const confirmTicket = (user: TicketUser, id: string) => change(user, id, "confirm", "This ticket can't be closed now.", async ({ tx, row, viewer, category, now, me }) => {
  await updateTicket(tx, row, closedValues(category, now, viewer.id));
  await addEvent(tx, row, viewer.id, { event: "CONFIRMED" });
  return { alerts: [{ userIds: [row.handlerId, ...raisers(row)], title: `${me} confirmed it's solved`, type: "CLOSED" }, await followerAlert(row, "A ticket you follow was closed", "CLOSED", tx)] };
});

export const reopenTicket = (user: TicketUser, id: string, value: unknown) => change(user, id, "reopen", "This ticket can't be reopened any more. Raise a follow-up instead.", async ({ tx, row, viewer, category, now, me }) => {
  const { reason } = parse(z.object({ reason: reasonNeeded("Write why it isn't solved.") }), value);
  const { config } = category;
  await updateTicket(tx, row, {
    status: "OPEN", ...startDeadlines(config, row.priority, await clockFor(row.tenantId, config, tx), now, { firstReply: false }),
    // The time it lay resolved isn't time spent solving it.
    waitedSeconds: row.waitedSeconds + (row.resolvedAt ? Math.max(0, Math.round((now.getTime() - new Date(row.resolvedAt).getTime()) / 1000)) : 0),
    resolvedAt: null, resolvedBy: null, resolutionNote: null, closeAt: null, closedAt: null, closedBy: null, reopenUntil: null, reopenCount: row.reopenCount + 1,
  });
  await addEvent(tx, row, viewer.id, { event: "REOPENED", reason: reason ?? undefined });
  const alerts: TicketAlert[] = [];
  const back = row.handlerId ? await queryOne<{ available: boolean }>(`select coalesce(u."isAvailableForAssignment", true) as available from "User" u where u."tenantId" = $1 and u.id = $2 and ${ACTIVE_STAFF_SQL}`, [row.tenantId, row.handlerId], tx) : null;
  if (back && (back.available || !config.sharing.onlyAvailable)) alerts.push({ userIds: [row.handlerId], title: `${me} reopened a ticket`, detail: reason, type: "REOPENED" });
  else {
    await shareOutTicket(tx, row, config);
    alerts.push(...(await arrivalAlerts(row, me, tx)).map((alert) => ({ ...alert, detail: `Reopened: ${reason}` })));
  }
  if (row.reopenCount >= 2) alerts.push({ userIds: await handlersManager(row, tx), title: `A ticket was reopened ${row.reopenCount} times`, detail: reason, type: "REOPENED_AGAIN" });
  alerts.push(await followerAlert(row, `${me} reopened a ticket you follow`, "REOPENED", tx));
  return { alerts };
});

export const cancelTicket = (user: TicketUser, id: string, value: unknown) => change(user, id, "cancel", "This ticket can't be cancelled any more.", async ({ tx, row, viewer, now, me }) => {
  const { reason } = parse(z.object({ reason: reasonIfAny }), value);
  const asked = row.status === "WAITING_APPROVAL" ? row.approverIds : [];
  await updateTicket(tx, row, { status: "CANCELLED", closedAt: now, closedBy: viewer.id, waitingSince: null, solveMinutesLeft: null });
  await addEvent(tx, row, viewer.id, { event: "CANCELLED", reason: reason ?? undefined });
  return { alerts: [{ userIds: [row.handlerId, ...raisers(row), ...asked], title: `${me} cancelled a ticket`, detail: reason, type: "CANCELLED" }, await followerAlert(row, `${me} cancelled a ticket you follow`, "CANCELLED", tx)] };
});

// --- Approval ---

export const decideTicket = (user: TicketUser, id: string, value: unknown) => change(user, id, "decide", "This ticket isn't waiting for your approval.", async ({ tx, row, viewer, category, now, me }) => {
  const input = parse(z.discriminatedUnion("approve", [z.object({ approve: z.literal(true), reason: reasonIfAny }), z.object({ approve: z.literal(false), reason: reasonNeeded("Write why not, so they can change it.") })]), value);
  const others = row.approverIds.filter((entry) => entry !== viewer.id);
  await updateTicket(tx, row, { approvalDecidedAt: now, approvalDecidedBy: viewer.id });
  await addEvent(tx, row, viewer.id, { event: input.approve ? "APPROVED" : "REJECTED", reason: input.reason ?? undefined });
  if (!input.approve) {
    await updateTicket(tx, row, { status: "REJECTED" });
    return { alsoSignal: others, alerts: [{ userIds: raisers(row), title: `${me} didn't approve your ticket`, detail: input.reason, type: "REJECTED" }] };
  }
  const chosen = await wantedHandler(row, tx);
  await openToTeam(tx, row, category.config, chosen);
  if (chosen) await countTurn(row.tenantId, row.categoryId, chosen.id, tx);
  const from = (await personNames(row.tenantId, [row.raiserId], tx)).get(row.raiserId ?? "") ?? "a colleague";
  return { alsoSignal: others, alerts: [...(await arrivalAlerts(row, from, tx)), { userIds: raisers(row), title: `${me} approved your ticket`, type: "APPROVED" }] };
});

export const changeApprovers = (user: TicketUser, id: string, value: unknown) => change(user, id, "changeApprover", "This ticket isn't waiting for approval.", async ({ tx, row, viewer, now }) => {
  const { userIds } = parse(z.object({ userIds: z.array(z.string().min(1).max(100)).min(1, "Choose at least one person.").max(5, "Choose up to five people.") }), value);
  const people = await activeStaff(row.tenantId, userIds, tx);
  if (people.length !== new Set(userIds).size) throw new TicketError("Choose the people again.", 400, { userIds: "Choose the people again." });
  if (people.some((person) => raisers(row).includes(person.id))) throw new TicketError("Nobody can approve their own ticket.", 400, { userIds: "Choose someone else." });
  const before = row.approverIds;
  await updateTicket(tx, row, { approverIds: people.map((person) => person.id), approvalAskedAt: now, approvalRemindedAt: null });
  await addEvent(tx, row, viewer.id, { event: "APPROVERS_CHANGED", names: people.map((person) => person.name) });
  return { alsoSignal: before, alerts: [{ userIds: people.map((person) => person.id), title: "A ticket needs your approval", type: "APPROVAL" }] };
});

// --- Following ---

export async function addFollowers(tx: Queryable, row: TicketRow, by: string, ids: readonly string[]): Promise<Array<{ id: string; name: string }>> {
  if (row.visibility === "PRIVATE") throw new TicketError("Nobody can be added to a private ticket.");
  const people = await activeStaff(row.tenantId, ids, tx);
  if (people.length !== new Set(ids).size) throw new TicketError("Choose the people again.", 400, { userIds: "Choose the people again." });
  const added: typeof people = [];
  for (const person of people) {
    const rows = await execute(`insert into "InternalTicketFollower" ("ticketId", "userId", "tenantId", "addedBy") values ($1,$2,$3,$4) on conflict do nothing`, [row.id, person.id, row.tenantId, by], tx);
    if (rows) added.push(person);
  }
  return added;
}

export const followTicket = (user: TicketUser, id: string) => change(user, id, "follow", "You can't follow this ticket.", async ({ tx, row, viewer }) => { await addFollowers(tx, row, viewer.id, [viewer.id]); });
export const unfollowTicket = (user: TicketUser, id: string) => change(user, id, "unfollow", "You don't follow this ticket.", async ({ tx, row, viewer }) => {
  await execute(`delete from "InternalTicketFollower" where "ticketId" = $1 and "userId" = $2 and "tenantId" = $3`, [row.id, viewer.id, row.tenantId], tx);
});
export const addTicketFollowers = (user: TicketUser, id: string, value: unknown) => change(user, id, "addFollower", "You can't add followers to this ticket.", async ({ tx, row, viewer, me }) => {
  const { userIds } = parse(z.object({ userIds: z.array(z.string().min(1).max(100)).min(1, "Choose who should follow it.").max(20) }), value);
  if ((await followerIds(row.id, tx)).length + userIds.length > 50) throw new TicketError("A ticket can have up to 50 followers.");
  const added = await addFollowers(tx, row, viewer.id, userIds);
  if (added.length) await addEvent(tx, row, viewer.id, { event: "FOLLOWER_ADDED", names: added.map((person) => person.name) });
  return { alerts: [{ userIds: added.map((person) => person.id), title: `${me} added you to a ticket`, type: "FOLLOWER" }] };
});
/** Also somebody else: whoever may add a follower may take one away. Their alerts stop, and what only following let them open closes. */
export const removeTicketFollower = (user: TicketUser, id: string, value: unknown) => change(user, id, "addFollower", "You can't change the followers of this ticket.", async ({ tx, row, viewer }) => {
  const { userId } = parse(z.object({ userId: z.string({ error: "Choose the person." }).min(1, "Choose the person.").max(100) }), value);
  const name = (await personNames(row.tenantId, [userId], tx)).get(userId);
  const gone = await execute(`delete from "InternalTicketFollower" where "ticketId" = $1 and "userId" = $2 and "tenantId" = $3`, [row.id, userId, row.tenantId], tx);
  if (gone) await addEvent(tx, row, viewer.id, { event: "FOLLOWER_REMOVED", names: [name ?? "someone who left"] });
  return { alsoSignal: [userId] };
});
