// Every change of a ticket apart from its messages: { action, … }. Each one asks again whether this person may do it now.
import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import {
  addTicketFollowers, cancelTicket, carryOnTicket, changeApprovers, confirmTicket, decideTicket, followTicket, reassignTicket, removeTicketFollower, reopenTicket, resolveTicket, setTicketPriority, takeTicket, unfollowTicket, waitForRaiser,
} from "@/lib/server/internal-tickets/actions";
import type { TicketUser } from "@/lib/server/internal-tickets/access";
import { TicketError } from "@/lib/server/internal-tickets/errors";
import { readTicketDetail } from "@/lib/server/internal-tickets/list";
import { sendTicketAgain } from "@/lib/server/internal-tickets/raise";

const ACTIONS: Record<string, (user: TicketUser, id: string, value: unknown) => Promise<void>> = {
  take: takeTicket, reassign: reassignTicket, priority: setTicketPriority, wait: waitForRaiser, carryOn: carryOnTicket, resolve: resolveTicket,
  confirm: confirmTicket, reopen: reopenTicket, cancel: cancelTicket, decide: decideTicket, changeApprovers, sendAgain: sendTicketAgain,
  follow: followTicket, unfollow: unfollowTicket, addFollowers: addTicketFollowers, removeFollower: removeTicketFollower,
};

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    const action = typeof body?.action === "string" && Object.hasOwn(ACTIONS, body.action) ? ACTIONS[body.action] : null;
    if (!action) throw new TicketError("Choose what to do with the ticket.");
    await action(user, id, body);
    // After assigning it, or no longer following it, it may not be theirs to open: ticket is null then.
    const ticket = await readTicketDetail(user, id).catch((error) => { if (error instanceof TicketError && error.status === 404) return null; throw error; });
    return NextResponse.json({ ticket });
  } catch (error) {
    return ticketErrorResponse(error, "That couldn't be saved. Try again.");
  }
}
