import { queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { backgroundStep } from "@/lib/server/background-step";
import { endCall } from "./engine";
import { startBookedCall } from "./start";
import { callById, changeCalls } from "./store";

/**
 * The student wrote back or booked a time: nobody has to call them first any more. Writing back counts only after a
 * call they didn't answer: a "thank you" for the message of the night doesn't take the promised call away. Never throws.
 */
export async function studentCameBack(tenantId: string, leadId: string, why: "REPLIED" | "BOOKED"): Promise<void> {
  await backgroundStep("first_call_came_back", () => runInWorkspace(tenantId, async () => {
    const waiting = await queryOne<{ id: string }>(`select id from "FirstCall" where "tenantId" = $1 and "leadId" = $2 and "endedAt" is null and status <> 'CALLING' and start <> 'BOOKED' and ($3 = 'BOOKED' or "tryNo" > 0)`, [tenantId, leadId, why]);
    if (!waiting) return;
    await changeCalls(tenantId, async (tx) => {
      const call = await callById(tenantId, waiting.id, tx);
      if (call && !call.endedAt && call.status !== "CALLING") await endCall(tx, call, why);
    });
  })).catch(() => undefined);
}

/** A booked phone call begins: it is offered to its person, ready to start. Never throws. Answers whether it was offered. */
export async function offerBookedCall(tenantId: string, input: { leadId: string; opportunityId: string | null; userId: string; bookingId: string }): Promise<boolean> {
  return backgroundStep("first_call_booked", () => startBookedCall(tenantId, input), { bookingId: input.bookingId }).catch(() => false);
}

/** The booking was moved, cancelled or closed: its call isn't made any more, unless somebody is on it. Never throws. */
export async function bookedCallOver(tenantId: string, bookingId: string, note: string): Promise<void> {
  await backgroundStep("first_call_booking_over", () => runInWorkspace(tenantId, async () => {
    const waiting = await queryOne<{ id: string }>(`select id from "FirstCall" where "tenantId" = $1 and "bookingId" = $2 and "endedAt" is null and status <> 'CALLING'`, [tenantId, bookingId]);
    if (!waiting) return;
    await changeCalls(tenantId, async (tx) => {
      const call = await callById(tenantId, waiting.id, tx);
      if (call && !call.endedAt && call.status !== "CALLING") await endCall(tx, call, "CLOSED", { note });
    });
  }), { bookingId }).catch(() => undefined);
}
