import { queryOne, type Queryable } from "@/lib/db/query";
import { ENDED_STATUSES, WORKING_STATUSES, type TicketRights } from "@/lib/internal-tickets/types";
import type { CategoryConfig } from "@/lib/internal-tickets/category";
import { canRaiseTickets, canReassignTickets, type TicketSides, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { ACTIVE_STAFF_SQL } from "@/lib/server/internal-tickets/categories";
import type { TicketRow } from "@/lib/server/internal-tickets/store";

// What a person may do on a ticket right now. The screens show these, and every change asks again.

/** Nobody it was raised by or for works here any more: their manager, or an admin, confirms instead. */
export async function raiserHasLeft(row: Pick<TicketRow, "tenantId" | "raiserId" | "raisedForId">, client?: Queryable): Promise<boolean> {
  return !(await queryOne(`select u.id from "User" u where u."tenantId" = $1 and u.id = any($2::text[]) and ${ACTIVE_STAFF_SQL} limit 1`, [row.tenantId, [row.raiserId, row.raisedForId].filter(Boolean)], client));
}

export function ticketRights(viewer: TicketViewer, row: TicketRow, sides: TicketSides, config: CategoryConfig, raiserLeft: boolean, now = new Date()): TicketRights {
  const working = WORKING_STATUSES.includes(row.status);
  const ended = ENDED_STATUSES.includes(row.status);
  const isPrivate = row.visibility === "PRIVATE";
  // Somebody who only reads it because the category is open to everyone follows it first, then writes.
  const involved = sides.raiser || sides.handling || sides.approver || sides.raiserManager || sides.named || sides.admin || sides.following;
  const reassign = canReassignTickets(viewer.user);
  const canReopen = row.status === "RESOLVED" || (row.status === "CLOSED" && !!row.reopenUntil && new Date(row.reopenUntil) > now);
  const speaksForRaiser = sides.raiser || (raiserLeft && (sides.raiserManager || sides.admin || sides.named));
  return {
    reply: !ended && involved,
    note: !ended && sides.handling && config.teamNotes,
    take: working && sides.handling && !sides.handler && !sides.raiser && (!row.handlerId || reassign),
    reassign: working && sides.handling && reassign,
    setPriority: working && sides.handling,
    waitForRaiser: sides.handling && (row.status === "OPEN" || row.status === "IN_PROGRESS"),
    carryOn: sides.handling && row.status === "WAITING_RAISER",
    resolve: working && sides.handling,
    confirm: row.status === "RESOLVED" && speaksForRaiser,
    reopen: canReopen && (sides.raiser || sides.raiserManager || speaksForRaiser),
    cancel: sides.raiser && (working || row.status === "WAITING_APPROVAL"),
    followUp: row.status === "CLOSED" && !canReopen && sides.raiser && canRaiseTickets(viewer.user),
    decide: row.status === "WAITING_APPROVAL" && sides.approver && !sides.raiser,
    changeApprover: row.status === "WAITING_APPROVAL" && (sides.admin || sides.named) && !sides.raiser,
    sendAgain: row.status === "REJECTED" && sides.raiser,
    follow: !ended && !isPrivate && !sides.following && !sides.raiser && !sides.handler,
    unfollow: sides.following,
    addFollower: !ended && !isPrivate && (sides.raiser || sides.handling),
  };
}
