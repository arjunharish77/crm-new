import { queryOne } from "@/lib/db/query";
import { writeAuditRow } from "@/lib/server/audit-write";
import { dialFor } from "./dial";
import { endCall, endedByRecord, giveBack, giveTo, missedTry, passToCaller, reached, takeCall } from "./engine";
import { callById, changeCalls, FirstCallError, inMinutes, openOffers, patchCall } from "./store";

// What a person does with a first call: accept, not now, give it to a colleague, stop it. Who may give and stop is
// asked in access.ts; accepting needs an open offer, which nobody can make for themselves.

export type Actor = { id: string; tenantId: string | null };
const workspace = (user: Actor) => { if (!user.tenantId) throw new FirstCallError("No workspace.", 403); return user.tenantId; };
const OVER = "This lead was closed or can't be called any more.";
export type Accepted = { firstCallId: string; leadId: string; opportunityId: string | null; callLogId: string | null; byHand: boolean };

/** Takes the call and starts it. Of two people who accept together, one gets it. */
export async function acceptFirstCall(user: Actor, id: string): Promise<Accepted> {
  const tenantId = workspace(user);
  const taken = await changeCalls(tenantId, async (tx) => {
    const call = await callById(tenantId, id, tx), offer = call && (await openOffers(tx, call)).find((one) => one.userId === user.id && one.kind !== "RING");
    if (!call || !offer || call.status !== "OFFERING") throw new FirstCallError(call?.status === "CALLING" && call.takenBy === user.id ? "You have already taken this call." : "Somebody else has taken this call.");
    if (offer.expiresAt && new Date(offer.expiresAt) <= new Date()) throw new FirstCallError("The time to accept is over.");
    if (await queryOne(`select id from "FirstCall" where "tenantId" = $1 and "takenBy" = $2 and "endedAt" is null and status = 'CALLING' and "takenAt" > now() - interval '30 minutes'`, [tenantId, user.id], tx)) throw new FirstCallError("You are already on a first call. Say how it went first.");
    if (await endedByRecord(tx, call)) return null;
    await takeCall(tx, call, user.id, null);
    return call;
  });
  if (!taken) throw new FirstCallError(OVER);
  const result = await dialFor(tenantId, user.id, id, user);
  if (result.outcome === "STARTED" || result.outcome === "BY_HAND") {
    await changeCalls(tenantId, async (tx) => {
      const call = await callById(tenantId, id, tx);
      if (call && !call.endedAt && call.takenBy === user.id && !call.callLogId && result.outcome === "STARTED") await patchCall(tx, call, { callLogId: result.callLogId });
    });
    await passToCaller(taken, user.id).catch(() => undefined);
    return { firstCallId: id, leadId: taken.leadId, opportunityId: taken.opportunityId, callLogId: result.outcome === "STARTED" ? result.callLogId : null, byHand: result.outcome === "BY_HAND" };
  }
  await changeCalls(tenantId, async (tx) => {
    const call = await callById(tenantId, id, tx);
    // The phone system's own message may have given it back already (calls.ts).
    if (!call || call.endedAt || call.status !== "CALLING" || call.takenBy !== user.id) return;
    if (result.outcome === "CANNOT") return endCall(tx, call, "CANNOT_CALL", { note: result.words });
    await giveBack(tx, call, "DECLINED", user.id);
    if (result.outcome === "WAIT") await patchCall(tx, call, { status: "WAITING", nextAt: inMinutes(30) });
  });
  throw new FirstCallError(result.words, 422);
}

/** "Not now": the next one is asked at once. */
export async function declineFirstCall(user: Actor, id: string): Promise<void> {
  const tenantId = workspace(user);
  await changeCalls(tenantId, async (tx) => {
    const call = await callById(tenantId, id, tx), offer = call && (await openOffers(tx, call)).find((one) => one.userId === user.id && one.kind !== "RING");
    if (!call || !offer) return;
    await tx.query(`update "FirstCallOffer" set status = 'DECLINED', "answeredAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, offer.id]);
    await tx.query(`update "Notification" set "isRead" = true, "readAt" = now() where "tenantId" = $1 and id::text = $2`, [tenantId, offer.id]);
    // Everybody is asked at once: the others still are.
    if (offer.kind !== "ALL") await patchCall(tx, call, { nextAt: new Date() });
  });
}

/** The window has shown it: a missed offer that was never seen reads differently in the reports. */
export async function sawFirstCall(user: Actor, id: string): Promise<void> {
  const tenantId = workspace(user);
  await changeCalls(tenantId, async (tx) => { await tx.query(`update "FirstCallOffer" set "seenAt" = now() where "tenantId" = $1 and "firstCallId" = $2 and "userId" = $3 and status = 'OPEN' and "seenAt" is null`, [tenantId, id, user.id]); });
}

const GIVEN_SECONDS = 300;
const HAS_IT = "Somebody is calling them right now.";

export async function giveFirstCall(user: Actor, id: string, toUserId: string): Promise<void> {
  const tenantId = workspace(user);
  const given = await changeCalls(tenantId, async (tx, later) => {
    const call = await callById(tenantId, id, tx);
    if (!call || call.endedAt) throw new FirstCallError("This call isn't waiting any more.");
    if (call.status === "CALLING" || call.status === "RINGING") throw new FirstCallError(HAS_IT);
    const person = await queryOne<{ id: string }>(`select id from "User" where "tenantId" = $1 and id = $2 and status = 'ACTIVE' and "deletedAt" is null`, [tenantId, toUserId], tx);
    if (!person) throw new FirstCallError("This person isn't there any more.", 400);
    if (call.status === "BOT") throw new FirstCallError("The voice bot is calling them. Wait for its result, or stop the call.");
    if (await endedByRecord(tx, call)) return false;
    await giveTo(tx, call, person.id, GIVEN_SECONDS, later, user.id);
    await writeAuditRow(user as never, { action: "FIRST_CALL_GIVEN", entityType: "LEAD", entityId: call.leadId, after: { firstCallId: id, userId: person.id } }, tx);
    return true;
  });
  if (!given) throw new FirstCallError(OVER);
}

export async function stopFirstCall(user: Actor, id: string, note: string | null): Promise<void> {
  const tenantId = workspace(user);
  await changeCalls(tenantId, async (tx) => {
    const call = await callById(tenantId, id, tx);
    if (!call || call.endedAt) throw new FirstCallError("This call isn't waiting any more.");
    if (call.status === "CALLING") throw new FirstCallError(HAS_IT);
    await endCall(tx, call, "STOPPED", { by: user.id, note });
    await writeAuditRow(user as never, { action: "FIRST_CALL_STOPPED", entityType: "LEAD", entityId: call.leadId, after: { firstCallId: id, note } }, tx);
  });
}

/**
 * Whether the student answered, said by a person: after a call dialled by hand, or when the phone system doesn't report
 * the end of its calls. `anybody`: a manager says it for somebody else.
 */
export async function sayFirstCallResult(user: Actor, id: string, answered: boolean, anybody = false): Promise<void> {
  const tenantId = workspace(user);
  await changeCalls(tenantId, async (tx, later) => {
    const call = await callById(tenantId, id, tx);
    if (!call || call.status !== "CALLING" || !(anybody || call.takenBy === user.id)) throw new FirstCallError("This call isn't on any more.");
    await (answered ? reached(tx, call, call.takenBy) : missedTry(tx, call, later));
  });
}
