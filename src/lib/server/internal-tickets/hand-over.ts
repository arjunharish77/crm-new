import { withTransaction } from "@/lib/db/transaction";
import { WORKING_STATUSES } from "@/lib/internal-tickets/types";
import { ticketScopeSql, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { TicketError } from "@/lib/server/internal-tickets/errors";
import { sendTicketAlerts, signalTicket } from "@/lib/server/internal-tickets/notify";
import { activeStaff } from "@/lib/server/internal-tickets/raise";
import { countTurn } from "@/lib/server/internal-tickets/share-out";
import { addEvent, openTicketFor, peopleOf, personNames, updateTicket } from "@/lib/server/internal-tickets/store";

// Internal tickets in the hand-over of a person's records (lib/server/user-handover.ts). An admin counts and moves
// only the tickets they can open themselves. A private one stays where it is; when its handler leaves, the worker
// shares it out within its category (jobs.ts).

/** `"InternalTicket" r where …`: the unfinished tickets this person handles. Its values start at $1. */
export function handedOverTickets(viewer: TicketViewer, personId: string): { from: string; values: unknown[] } {
  const values: unknown[] = [viewer.tenantId, personId];
  const scope = ticketScopeSql(viewer, values, "r");
  return { from: `"InternalTicket" r where r."tenantId" = $1 and r."handlerId" = $2 and r.status in (${WORKING_STATUSES.map((status) => `'${status}'`).join(", ")}) and ${scope}`, values };
}

/** False when it isn't theirs any more. The two people are told once for everything, by the hand-over; the raiser here. */
export async function handOverTicket(viewer: TicketViewer, id: string, fromId: string, toId: string, reason: string): Promise<boolean> {
  const { tenantId } = viewer;
  const moved = await withTransaction({ id: viewer.id, tenantId, roleId: viewer.user.roleId ?? null } as any, async (tx) => {
    const { row } = await openTicketFor(viewer, id, tx, true);
    if (row.handlerId !== fromId || !WORKING_STATUSES.includes(row.status)) return null;
    const [person] = await activeStaff(tenantId, [toId], tx);
    if (!person) throw new TicketError("the new owner's role doesn't include Internal Tickets");
    if (row.raiserId === toId || row.raisedForId === toId) throw new TicketError("it was raised by or for the new owner");
    const from = (await personNames(tenantId, [fromId], tx)).get(fromId);
    await updateTicket(tx, row, { handlerId: toId });
    await addEvent(tx, row, viewer.id, { event: "REASSIGNED", ...(from ? { from } : {}), to: person.name, reason });
    await countTurn(tenantId, row.categoryId, toId, tx);
    await signalTicket(tx, tenantId, row.id, [fromId, ...(await peopleOf(row, tx))]);
    return row;
  });
  if (!moved) return false;
  await sendTicketAlerts(tenantId, moved, [{ userIds: [moved.raiserId, moved.raisedForId], title: "Your ticket was assigned", type: "HANDLER" }], viewer.id);
  return true;
}
