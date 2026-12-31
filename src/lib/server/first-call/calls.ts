import { query, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { hasMessage } from "@/lib/first-call/rules";
import { nextOpen } from "@/lib/first-call/times";
import { backgroundStep } from "@/lib/server/background-step";
import { isMissedCallStatus, isTerminalCallStatus } from "@/lib/telephony-call-status";
import { endCall, missedTry, passToCaller, reached, ringResult, takeCall, takeResult } from "./engine";
import { sendFirstCallMessage } from "./messages";
import { peopleFor } from "./people";
import { callById, changeCalls, loadCallSettings, loadClock, openOffers, patchCall } from "./store";

// What the phone system and the voice bot say about a student who waits for a first call.

export type PhoneCall = { id: string; direction: string; status: string; agentId: string | null; leadId: string | null; metadata?: Record<string, unknown> | null };
const LIVE = new Set(["dialing", "ringing", "answered"]);

/**
 * Told of every call the CRM hears about. Any call with the student counts, also one somebody makes from the lead's page.
 * `wasOver`: the call had ended before this message, for example when only its recording arrives. Never throws.
 */
export async function firstCallHeard(tenantId: string, log: PhoneCall, wasOver: boolean): Promise<void> {
  if (wasOver || !(LIVE.has(log.status) || isTerminalCallStatus(log.status)) || log.metadata?.voiceBotCallId || log.metadata?.test) return;
  await backgroundStep("first_call_heard", () => runInWorkspace(tenantId, async () => {
    const waiting = await queryOne<{ id: string }>(`select id from "FirstCall" where "tenantId" = $1 and "endedAt" is null and ("leadId" = $2 or "callLogId" = $3) limit 1`, [tenantId, log.leadId, String(log.id)]);
    if (waiting) await heard(tenantId, waiting.id, { ...log, id: String(log.id) });
  })).catch(() => undefined);
}

const heard = (tenantId: string, id: string, log: PhoneCall) => changeCalls(tenantId, async (tx, later) => {
  const call = await callById(tenantId, id, tx), over = isTerminalCallStatus(log.status);
  // The same end told twice, or told after the person has said themselves how it went, is one call.
  if (!call || call.endedAt || call.heardLogId === log.id) return;
  if (log.direction === "INBOUND") {
    if (log.status === "completed") return reached(tx, call, log.agentId);
    if (log.status === "answered") return call.status === "CALLING" ? undefined : takeCall(tx, call, log.agentId, log.id);
    // They rang and nobody answered: they are called back now, if it is working time.
    if (isMissedCallStatus(log.status) && call.status === "WAITING") await patchCall(tx, call, { nextAt: new Date() });
    return;
  }
  if (call.status === "RINGING") {
    const offer = (await openOffers(tx, call)).find((one) => one.userId === log.agentId);
    if (offer) return ringResult(tx, call, offer, log, later);
  }
  if (call.status === "CALLING") {
    if (!call.callLogId && call.takenBy === log.agentId) await patchCall(tx, call, { callLogId: log.id });
    // Somebody else spoke to them in the meantime.
    if (call.callLogId !== log.id) return log.status === "completed" ? reached(tx, call, log.agentId) : undefined;
  } else {
    // It never got as far as the student's phone, and nobody was asked to make it.
    if (over && log.status === "failed") return;
    await takeCall(tx, call, log.agentId, log.id);
  }
  if (over) await takeResult(tx, call, log, later);
});

/** Who can take a call over from the voice bot while it speaks with a student of a first call, when its rule wants that. */
export async function freeForBotCall(tenantId: string, botCallId: string): Promise<Array<{ id: string; name: string; phone: string | null }>> {
  return runInWorkspace(tenantId, async () => {
    const waiting = await queryOne<{ id: string }>(`select id from "FirstCall" where "tenantId" = $1 and "voiceBotCallId" = $2 and status = 'BOT'`, [tenantId, botCallId]), call = waiting && (await callById(tenantId, waiting.id));
    if (!call || call.settings.bot.then !== "CONNECT") return [];
    const free = (await peopleFor(undefined, call, (await loadCallSettings(tenantId)).awayAfter)).filter((person) => person.state === "FREE").slice(0, 4);
    const phones = new Map((await query<{ id: string; phone: string | null }>(`select id, phone from "User" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, free.map((person) => person.id)])).map((row) => [row.id, row.phone]));
    return free.map(({ id, name }) => ({ id, name, phone: phones.get(id) ?? null }));
  }).catch(() => []);
}

const ENDS: Record<string, { reason: "NOT_INTERESTED" | "CANNOT_CALL"; note?: string }> = {
  not_interested: { reason: "NOT_INTERESTED" }, wrong_number: { reason: "CANNOT_CALL", note: "The voice bot reached a wrong number." }, do_not_call: { reason: "CANNOT_CALL", note: "They asked not to be called." },
};

/**
 * The voice bot's calls to a student are over. `botCallId`: the first of its attempts. A student who wants to know more
 * goes to a person, with the bot's notes (owner's decision 17). Never throws.
 */
export async function firstCallBotEnded(tenantId: string, botCallId: string, result: { status: string; outcome: string; blockedReason: string | null; summary?: string | null; connectedUserId?: string | null; callbackAt?: Date | null }): Promise<void> {
  await backgroundStep("first_call_bot_ended", () => runInWorkspace(tenantId, async () => {
    const waiting = await queryOne<{ id: string }>(`select id from "FirstCall" where "tenantId" = $1 and "voiceBotCallId" = $2 and "endedAt" is null`, [tenantId, botCallId]);
    if (!waiting) return;
    await changeCalls(tenantId, async (tx, later) => {
      const call = await callById(tenantId, waiting.id, tx);
      if (!call || call.status !== "BOT") return;
      // Nobody was called: the bot couldn't, or staff took its call back.
      if (["BLOCKED", "FAILED", "CANCELLED"].includes(result.status)) return patchCall(tx, call, { status: "OFFERING", nextAt: new Date() });
      if (result.connectedUserId) {
        const userId = result.connectedUserId;
        await takeCall(tx, call, userId, null);
        later.push(() => passToCaller(call, userId));
        return reached(tx, call, userId);
      }
      if (result.status !== "COMPLETED") return missedTry(tx, call, later);
      await patchCall(tx, call, { botNotes: { summary: result.summary ?? null, outcome: result.outcome, botCallId } });
      const end = ENDS[result.outcome];
      if (end) return endCall(tx, call, end.reason, { note: end.note });
      if (hasMessage(call.settings.bot.message)) later.push(() => sendFirstCallMessage(call, "bot"));
      // They told the bot when to call: then it is.
      const { zone, holidays } = await loadClock(tenantId, tx), at = result.callbackAt && result.callbackAt > new Date() ? nextOpen(call.settings.hours, holidays, zone, result.callbackAt) : null;
      await patchCall(tx, call, at ? { status: "WAITING", nextAt: at, plannedAt: at } : { status: "OFFERING", nextAt: new Date(), trySince: new Date(), plannedAt: new Date() });
    });
  })).catch(() => undefined);
}
