import { z } from "zod";
import { query, queryOne } from "@/lib/db/query";
import { BULK_MOST, type BulkAnswer } from "@/lib/bulk-actions";
import { TICKET_PRIORITIES } from "@/lib/internal-tickets/category";
import { ENDED_STATUSES, STATUS_LABELS, ticketCode, WORKING_STATUSES, type TicketRights } from "@/lib/internal-tickets/types";
import { bulkIds, bulkRunKey, oneAtATime, runBulk, type BulkOutcome } from "@/lib/server/bulk-actions";
import { canReassignTickets, ticketScopeSql, ticketViewer, type TicketUser, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { addTicketFollowers, cancelTicket, carryOnTicket, ownTeam, reassignTicket, removeTicketFollower, reopenTicket, resolveTicket, setTicketPriority, takeTicket, waitForRaiser } from "@/lib/server/internal-tickets/actions";
import { teamName } from "@/lib/server/internal-tickets/categories";
import { cleanInput } from "@/lib/server/internal-tickets/clean";
import { TicketError, ticketInputError } from "@/lib/server/internal-tickets/errors";
import { sendTicketMessage } from "@/lib/server/internal-tickets/messages";
import { togetherInOneAlert } from "@/lib/server/internal-tickets/notify";
import { activeStaff, messageFrom } from "@/lib/server/internal-tickets/raise";
import { raiserHasLeft, ticketRights } from "@/lib/server/internal-tickets/rights";
import { openTicketFor, personNames, type OpenTicket } from "@/lib/server/internal-tickets/store";

// The same change on many tickets (owner, 29 Dec 2026). Each goes through the function of one ticket, which locks it
// and asks again whether this person may do it now. Here is only what is the same for all: reading the request once,
// leaving out the ones that are already so, and saying in plain words why one was refused.

const words = (message: string, most = 1000) => z.string({ error: message }).trim().min(1, message).max(most, `Keep it under ${most.toLocaleString("en-IN")} characters.`);
const person = z.string({ error: "Choose the person." }).min(1, "Choose the person.").max(100);
const every = { ids: bulkIds, runKey: bulkRunKey };
const bulkSchema = z.discriminatedUnion("action", [
  z.object({ ...every, action: z.literal("assign"), kind: z.enum(["USER", "TEAM", "GROUP", "CATEGORY"]), targetId: z.string().max(100).nullish(), reason: words("Write why you're assigning them."), openFor: z.number().int().min(0).max(86_400_000).optional() }),
  z.object({ ...every, action: z.literal("take") }),
  z.object({ ...every, action: z.literal("wait") }),
  z.object({ ...every, action: z.literal("carryOn") }),
  z.object({ ...every, action: z.literal("resolve"), note: words("Write what was done.", 2000) }),
  z.object({ ...every, action: z.literal("reopen"), reason: words("Write why they aren't solved.") }),
  z.object({ ...every, action: z.literal("cancel"), reason: z.string().trim().max(1000, "Keep it under 1,000 characters.").nullish() }),
  z.object({ ...every, action: z.literal("priority"), priority: z.enum(TICKET_PRIORITIES, { error: "Choose a priority." }) }),
  z.object({ ...every, action: z.literal("note"), body: z.unknown() }),
  z.object({ ...every, action: z.literal("addFollower"), userId: person }),
  z.object({ ...every, action: z.literal("removeFollower"), userId: person }),
]);
export type BulkTicketInput = z.output<typeof bulkSchema>;
type Action = BulkTicketInput["action"];

const RIGHTS: Record<Action, keyof TicketRights> = {
  assign: "reassign", take: "take", wait: "waitForRaiser", carryOn: "carryOn", resolve: "resolve", reopen: "reopen", cancel: "cancel", priority: "setPriority", note: "note", addFollower: "addFollower", removeFollower: "addFollower",
};

/** What is wrong with the request itself is said once, before any ticket is touched. */
async function checkOnce(viewer: TicketViewer, input: BulkTicketInput) {
  if (input.action === "assign") {
    if (!canReassignTickets(viewer.user)) throw new TicketError("Your role doesn't let you assign tickets.", 403);
    if (input.kind === "USER" ? !(await activeStaff(viewer.tenantId, input.targetId ? [input.targetId] : [])).length : input.kind !== "CATEGORY" && !(input.targetId && (await teamName(viewer.tenantId, input.kind, input.targetId))))
      throw new TicketError("Choose the person or team again.", 400, { targetId: "Choose the person or team again." });
  }
  if (input.action === "addFollower" && !(await activeStaff(viewer.tenantId, [input.userId])).length) throw new TicketError("Choose the person again.", 400, { userId: "Choose the person again." });
  if (input.action === "note") messageFrom(input.body, true);
}

/** It is as asked already. Also when the same request comes a second time because its answer was lost on the way. */
async function alreadySo(viewer: TicketViewer, { row, category }: OpenTicket, input: BulkTicketInput): Promise<boolean> {
  switch (input.action) {
    case "assign": {
      if (input.kind === "USER") return row.handlerId === input.targetId;
      if (row.queueKind !== input.kind || (row.queueId ?? null) !== (input.kind === "CATEGORY" ? null : input.targetId ?? null)) return false;
      // Whoever has it now may be the one it was shared out to: it is so when the last thing said about whose it is was this very request.
      const to = input.kind === "CATEGORY" ? ownTeam(category.name) : await teamName(viewer.tenantId, input.kind, input.targetId ?? null);
      const last = await queryOne<{ authorId: string | null; event: string; to: string | null; reason: string | null; recent: boolean }>(
        `select "authorId", body ->> 'event' as event, body ->> 'to' as to, body ->> 'reason' as reason, "createdAt" > now() - interval '10 minutes' as recent
           from "InternalTicketMessage" where "ticketId" = $1 and kind = 'EVENT' and body ->> 'event' in ('REASSIGNED', 'TAKEN') order by "createdAt" desc, id desc limit 1`, [row.id]);
      return !!last?.recent && last.event === "REASSIGNED" && last.authorId === viewer.id && last.to === to && last.reason === input.reason;
    }
    case "take": return row.handlerId === viewer.id;
    case "wait": return row.status === "WAITING_RAISER";
    case "carryOn": return row.status === "OPEN" || row.status === "IN_PROGRESS";
    case "resolve": return row.status === "RESOLVED";
    case "reopen": return WORKING_STATUSES.includes(row.status);
    case "cancel": return row.status === "CANCELLED";
    case "priority": return row.priority === input.priority;
    case "note": return !!(await queryOne(`select id from "InternalTicketMessage" where "ticketId" = $1 and "authorId" = $2 and "requestKey" = $3`, [row.id, viewer.id, input.runKey]));
    case "addFollower": case "removeFollower": {
      const follows = !!(await queryOne(`select "userId" from "InternalTicketFollower" where "ticketId" = $1 and "userId" = $2`, [row.id, input.userId]));
      return follows === (input.action === "addFollower");
    }
  }
}

function whyNot(action: Action, { row, sides, category }: OpenTicket): string {
  const state = STATUS_LABELS[row.status].toLowerCase();
  const stands = ENDED_STATUSES.includes(row.status) || row.status === "RESOLVED" ? `It's already ${state}.` : `It's ${state}.`;
  if (action === "cancel") return sides.raiser ? stands : "Only the person who raised it can cancel it.";
  if (action === "reopen") {
    if (row.status !== "RESOLVED" && row.status !== "CLOSED") return stands;
    return row.status === "CLOSED" && !(row.reopenUntil && new Date(row.reopenUntil) > new Date()) ? "It was closed too long ago to reopen. Raise a follow-up instead." : "Only the person who raised it can reopen it.";
  }
  if (action === "addFollower" || action === "removeFollower") {
    if (row.visibility === "PRIVATE") return "It's private, so it has no followers.";
    return ENDED_STATUSES.includes(row.status) ? stands : "Only the person who raised it and its team can change its followers.";
  }
  if (!sides.handling) return sides.raiser ? "You raised it, so its team does this." : "Only the team that handles it can do this.";
  if (action === "note") return ENDED_STATUSES.includes(row.status) ? stands : `Team notes are off in ${category.name}.`;
  if (!WORKING_STATUSES.includes(row.status)) return stands;
  if (action === "take") return "Somebody is already handling it.";
  return "This can't be done on it now.";
}

/** Taken or assigned by somebody else while this person was choosing (`openFor` is how long their window is open, in ms). */
const movedMeanwhile = (viewer: TicketViewer, { row }: OpenTicket, openFor: number) => queryOne(
  `select id from "InternalTicketMessage" where "ticketId" = $1 and kind = 'EVENT' and body ->> 'event' in ('REASSIGNED', 'TAKEN') and "authorId" <> $2 and "createdAt" > now() - $3::int * interval '1 millisecond' limit 1`, [row.id, viewer.id, openFor]);

function act(user: TicketUser, { row }: OpenTicket, input: BulkTicketInput): Promise<unknown> {
  const { id } = row;
  switch (input.action) {
    case "assign": return reassignTicket(user, id, { kind: input.kind, id: input.targetId, reason: input.reason, expectedHandlerId: row.handlerId });
    case "take": return takeTicket(user, id, { expectedHandlerId: null });
    case "wait": return waitForRaiser(user, id);
    case "carryOn": return carryOnTicket(user, id);
    case "resolve": return resolveTicket(user, id, { note: input.note });
    case "reopen": return reopenTicket(user, id, { reason: input.reason });
    case "cancel": return cancelTicket(user, id, { reason: input.reason });
    case "priority": return setTicketPriority(user, id, { priority: input.priority });
    // Somebody mentioned who can't see the team notes of a ticket isn't told about that one.
    case "note": return sendTicketMessage(user, id, { kind: "NOTE", body: input.body, mentions: "SKIP", requestKey: input.runKey });
    case "addFollower": return addTicketFollowers(user, id, { userIds: [input.userId] });
    case "removeFollower": return removeTicketFollower(user, id, { userId: input.userId });
  }
}

export async function changeManyTickets(user: TicketUser, value: unknown): Promise<BulkAnswer> {
  const viewer = await ticketViewer(user);
  const parsed = bulkSchema.safeParse(cleanInput(value ?? {}));
  if (!parsed.success) throw ticketInputError(parsed.error, "Choose the tickets and what to do with them again.");
  const input = parsed.data;
  await checkOnce(viewer, input);
  const me = (await personNames(viewer.tenantId, [viewer.id])).get(viewer.id) ?? "A colleague";
  return oneAtATime(`tickets:${viewer.id}:${input.runKey}`, () => togetherInOneAlert({ tenantId: viewer.tenantId, actorId: viewer.id, me, runKey: input.runKey }, () => runBulk(input.ids, `internal tickets ${input.action}`, async (id, known): Promise<BulkOutcome> => {
    try {
      const ticket = await openTicketFor(viewer, id);
      known(ticketCode(ticket.row.number));
      if (await alreadySo(viewer, ticket, input)) return "same";
      const can = ticketRights(viewer, ticket.row, ticket.sides, ticket.category.config, await raiserHasLeft(ticket.row));
      // Taking over from somebody is for one ticket at a time, on its page.
      if (!can[RIGHTS[input.action]] || (input.action === "take" && ticket.row.handlerId)) return { reason: whyNot(input.action, ticket) };
      if (input.action === "assign" && input.openFor !== undefined && (await movedMeanwhile(viewer, ticket, input.openFor))) return { reason: "Somebody took or assigned it while you were choosing. Look at it again first." };
      await act(user, ticket, input);
      return "changed";
    } catch (error) {
      if (error instanceof TicketError) return { reason: error.message };
      throw error;
    }
  })));
}

/** People who follow at least one of these tickets that this person can open: who can be taken off. */
export async function followersOfMany(user: TicketUser, value: unknown): Promise<Array<{ id: string; name: string }>> {
  const viewer = await ticketViewer(user);
  const parsed = z.object({ ids: z.array(z.string().regex(/^[\w-]{1,100}$/)).min(1).max(BULK_MOST) }).safeParse(value ?? {});
  if (!parsed.success) throw new TicketError("Choose the tickets again.");
  const values: unknown[] = [viewer.tenantId, parsed.data.ids];
  const scope = ticketScopeSql(viewer, values);
  const rows = await query<{ userId: string }>(`select distinct f."userId" from "InternalTicketFollower" f join "InternalTicket" t on t.id = f."ticketId" where f."tenantId" = $1 and t."tenantId" = $1 and t.id = any($2::text[]) and t."visibility" <> 'PRIVATE' and ${scope} limit 500`, values);
  const names = await personNames(viewer.tenantId, rows.map((row) => row.userId));
  return rows.map(({ userId }) => ({ id: userId, name: names.get(userId) ?? "Someone who left" })).sort((a, b) => a.name.localeCompare(b.name));
}
