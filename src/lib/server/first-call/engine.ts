import { randomUUID } from "crypto";
import { execute, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { hasMessage, type EndReason } from "@/lib/first-call/rules";
import { nextOpen, nextTryAt } from "@/lib/first-call/times";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { isTerminalCallStatus } from "@/lib/telephony-call-status";
import { alertAway, alertManagers, alertOffer } from "./alerts";
import { dialFor } from "./dial";
import { sendFirstCallMessage } from "./messages";
import { managersOf, ownerNow, peopleFor, type Person } from "./people";
import { bookedPhone, callById, changeCalls, inMinutes, inSeconds, loadCallSettings, loadClock, openOffers, patchCall, type CallRow, type Later, type OfferRow } from "./store";

// What happens to a first call, one step at a time. Every step is saved with the moment of the next look ("nextAt"), so
// a countdown goes on after a restart: the worker looks every few seconds at what is due (`advanceDue`).

/** How soon somebody who said "Not now" or let it pass can be asked for the same student again. */
const AGAIN_AFTER = { DECLINED: 15, MISSED: 5 } as const;
const LOOK_AGAIN = 15, GIVE_UP_DAYS = 7, NO_RESULT_AFTER = 60;
/** The voice bot's first call has to begin within so many minutes, else people do it. */
const BOT_BEGINS = 10;

type Seen = { id: string; agentId: string | null; status: string; metadata?: Record<string, unknown> | null };

// ---- Changes several steps share ---------------------------------------------------------------------------

/** Closes the open offers, and the alerts that go with them. */
async function closeOffers(tx: Queryable, call: CallRow, status: "MISSED" | "GONE" | "DECLINED", which: OfferRow[]): Promise<void> {
  if (!which.length) return;
  const ids = which.map((offer) => offer.id);
  await tx.query(`update "FirstCallOffer" set status = $3, "answeredAt" = now() where "tenantId" = $1 and id = any($2::text[]) and status = 'OPEN'`, [call.tenantId, ids, status]);
  await readAlerts(tx, call.tenantId, ids);
}
const readAlerts = (tx: Queryable, tenantId: string, ids: string[]) => tx.query(`update "Notification" set "isRead" = true, "readAt" = now() where "tenantId" = $1 and id::text = any($2::text[]) and not "isRead"`, [tenantId, ids]);

/** The bot's calls that haven't begun are taken back. */
const cancelBot = (tx: Queryable, call: Pick<CallRow, "tenantId" | "voiceBotCallId">) => tx.query(`update "VoiceBotCall" set status = 'CANCELLED', "updatedAt" = now() where "tenantId" = $1 and (id = $2 or "firstAttemptId" = $2) and status = 'QUEUED'`, [call.tenantId, call.voiceBotCallId]);

export async function endCall(tx: Queryable, call: CallRow, reason: EndReason, more: { by?: string | null; note?: string | null; reachedBy?: string | null } = {}): Promise<void> {
  await closeOffers(tx, call, "GONE", await openOffers(tx, call));
  if (call.status === "BOT" && call.voiceBotCallId) await cancelBot(tx, call);
  await patchCall(tx, call, { status: "ENDED", nextAt: null, endedAt: new Date(), endReason: reason, endNote: more.note?.slice(0, 300) ?? null, endedBy: more.by ?? null, ...(reason === "REACHED" ? { reachedAt: new Date(), reachedBy: more.reachedBy ?? call.takenBy } : {}) });
}

/** Somebody has the call: nobody else is asked, and the result is waited for. */
export async function takeCall(tx: Queryable, call: CallRow, userId: string | null, callLogId: string | null): Promise<void> {
  const now = new Date(), offers = await openOffers(tx, call), own = offers.find((offer) => offer.userId === userId);
  if (own) {
    await tx.query(`update "FirstCallOffer" set status = 'TAKEN', "answeredAt" = now(), "callLogId" = coalesce($3, "callLogId") where "tenantId" = $1 and id = $2`, [call.tenantId, own.id, callLogId]);
    await readAlerts(tx, call.tenantId, [own.id]);
  }
  await closeOffers(tx, call, "GONE", offers.filter((offer) => offer !== own));
  if (call.status === "BOT" && call.voiceBotCallId) await cancelBot(tx, call);
  await patchCall(tx, call, { status: "CALLING", takenBy: userId, takenAt: now, firstTakenAt: call.firstTakenAt ?? now, calls: call.calls + 1, callLogId, nextAt: inMinutes(5, now), resumeAt: call.status === "WAITING" ? call.nextAt : null });
}

/** The student wasn't called after all, for example because the person didn't pick up their own phone: the next one is asked, or the planned try waits for its time again. */
export async function giveBack(tx: Queryable, call: CallRow, status: "MISSED" | "DECLINED", userId: string | null): Promise<void> {
  if (call.status === "RINGING") await closeOffers(tx, call, status, (await openOffers(tx, call)).filter((offer) => offer.userId === userId));
  else if (userId) await tx.query(`update "FirstCallOffer" set status = $4 where "tenantId" = $1 and id = (select id from "FirstCallOffer" where "tenantId" = $1 and "firstCallId" = $2 and "userId" = $3 and status = 'TAKEN' order by "offeredAt" desc limit 1)`, [call.tenantId, call.id, userId, status]);
  const wasCalling = call.status === "CALLING", calls = wasCalling ? Math.max(0, call.calls - 1) : call.calls, planned = wasCalling && call.resumeAt && new Date(call.resumeAt) > new Date() ? call.resumeAt : null;
  await patchCall(tx, call, { status: planned ? "WAITING" : "OFFERING", nextAt: planned ?? new Date(), resumeAt: null, callLogId: null, heardLogId: call.callLogId ?? call.heardLogId, calls, ...(wasCalling && !calls ? { firstTakenAt: null } : {}) });
}

/** Nobody answered: the next try of the rule, or the end of it. */
export async function missedTry(tx: Queryable, call: CallRow, later: Later): Promise<void> {
  if (hasMessage(call.settings.missed) && !call.missedMessageAt) {
    await patchCall(tx, call, { missedMessageAt: new Date() });
    later.push(() => sendFirstCallMessage(call, "missed"));
  }
  const { zone, holidays } = await loadClock(call.tenantId, tx), at = nextTryAt(call.settings.tries, call.tryNo, call.settings.hours, holidays, zone, new Date());
  if (!at) return endCall(tx, call, "NO_ANSWER");
  await closeOffers(tx, call, "GONE", await openOffers(tx, call));
  await patchCall(tx, call, { status: "WAITING", nextAt: at, plannedAt: at, tryNo: call.tryNo + 1, asked: 0, allSince: null, callLogId: null, heardLogId: call.callLogId ?? call.heardLogId });
}

export async function reached(tx: Queryable, call: CallRow, userId: string | null): Promise<void> {
  await endCall(tx, call, "REACHED", { reachedBy: userId });
}

// ---- The result of a call ------------------------------------------------------------------------------------

/** Never reached the student's phone: the person's own phone, or the phone system, was the problem. */
const NOT_DIALLED = new Set(["PLIVO_REQUEST_FAILED", "PROVIDER_REQUEST_FAILED", "PLIVO_AGENT_NUMBER_MISSING", "PLIVO_NOT_ACTIVE"]);
/** The student's own number can't be called, whoever tries. */
const BAD_NUMBER = "PLIVO_PHONE_INVALID", BAD_NUMBER_NOTE = "The student's number can't be called.";

export async function takeResult(tx: Queryable, call: CallRow, log: Seen, later: Later): Promise<void> {
  const reason = String(log.metadata?.outcomeReason ?? "");
  call.callLogId = log.id;
  if (log.status === "completed") return reached(tx, call, log.agentId ?? call.takenBy);
  if (reason === "AGENT_NOT_REACHED") return giveBack(tx, call, "MISSED", log.agentId);
  if (reason === BAD_NUMBER) return endCall(tx, call, "CANNOT_CALL", { note: BAD_NUMBER_NOTE });
  if (NOT_DIALLED.has(reason)) return giveBack(tx, call, "DECLINED", log.agentId);
  return missedTry(tx, call, later);
}

/** Their phone rang by itself: whether they have picked up, as far as the phone system says. */
const pickedUp = (log: Seen) => !!log.metadata?.agentAnsweredAt || log.status === "answered" || (isTerminalCallStatus(log.status) && !["AGENT_NOT_REACHED", BAD_NUMBER, ...NOT_DIALLED].includes(String(log.metadata?.outcomeReason ?? "")));

/** What the phone system says about the call of somebody whose phone rings by itself. */
export async function ringResult(tx: Queryable, call: CallRow, offer: OfferRow, log: Seen, later: Later): Promise<void> {
  if (pickedUp(log)) {
    await takeCall(tx, call, offer.userId, log.id);
    later.push(() => passToCaller(call, offer.userId));
    if (isTerminalCallStatus(log.status)) await takeResult(tx, call, log, later);
    return;
  }
  call.callLogId = log.id;
  if (log.metadata?.outcomeReason === BAD_NUMBER) return endCall(tx, call, "CANNOT_CALL", { note: BAD_NUMBER_NOTE });
  if (isTerminalCallStatus(log.status)) return giveBack(tx, call, log.metadata?.outcomeReason === "AGENT_NOT_REACHED" ? "MISSED" : "DECLINED", offer.userId);
  if (offer.callLogId !== log.id) await tx.query(`update "FirstCallOffer" set "callLogId" = $3 where "tenantId" = $1 and id = $2`, [call.tenantId, offer.id, log.id]);
  await patchCall(tx, call, { callLogId: log.id });
}

/** Whoever takes the first call gets the student, when the rule says so (owner's decision 2). */
export async function passToCaller(call: CallRow, userId: string): Promise<void> {
  if (call.settings.owner !== "CALLER" || (await ownerNow(undefined, call)) === userId) return;
  const { executeReassignment } = await import("@/lib/server/distribution-engine");
  const { tenantId } = call, entity = call.ownerOf === "OPPORTUNITY" && call.opportunityId ? (["OPPORTUNITY", call.opportunityId] as const) : (["LEAD", call.leadId] as const);
  await executeReassignment({ id: userId, tenantId, isTenantAdmin: true, changeSource: { kind: "SYSTEM", label: `First call: ${call.ruleName}` } } as never, entity[0], entity[1], userId, "They took the first call.");
}

// ---- Asking people -------------------------------------------------------------------------------------------

/** The next look: when a countdown ends, or before that when the manager has to be told. */
function lookAt(call: CallRow, at: Date, now: Date): Date {
  const { managerAfter } = call.settings, tellAt = new Date(call.trySince).getTime() + managerAfter * 60_000;
  return managerAfter && !call.managerToldAt && !call.firstTakenAt && tellAt > now.getTime() && tellAt < at.getTime() ? new Date(tellAt) : at;
}
/** Nobody has called for as long as the rule says: the manager hears of it once, also while somebody is being asked. */
async function tellManager(tx: Queryable, call: CallRow, later: Later, now: Date): Promise<void> {
  const { managerAfter } = call.settings;
  if (!managerAfter || call.managerToldAt || call.firstTakenAt || now.getTime() - new Date(call.trySince).getTime() < managerAfter * 60_000) return;
  await patchCall(tx, call, { managerToldAt: now });
  const managers = await managersOf(tx, call);
  later.push(() => alertManagers(call, managers));
}

async function offerTo(tx: Queryable, call: CallRow, person: Pick<Person, "id">, kind: OfferRow["kind"], expiresAt: Date | null, later: Later, givenBy: string | null = null): Promise<string> {
  const id = randomUUID();
  await tx.query(`insert into "FirstCallOffer" (id, "tenantId", "firstCallId", "leadId", "userId", "tryNo", kind, "expiresAt", "givenBy") values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, call.tenantId, call.id, call.leadId, person.id, call.tryNo, kind, expiresAt, givenBy]);
  later.push(() => alertOffer(call, person.id, id, expiresAt, kind === "RING"));
  return id;
}

/** Given to one person: by their manager, or because the student booked them. The others are asked when they don't take it. */
export async function giveTo(tx: Queryable, call: CallRow, userId: string, seconds: number, later: Later, givenBy: string | null): Promise<void> {
  await closeOffers(tx, call, "GONE", await openOffers(tx, call));
  const now = new Date(), expiresAt = inSeconds(seconds, now);
  if (call.status === "WAITING") await patchCall(tx, call, { trySince: now, plannedAt: now });
  await patchCall(tx, call, { status: "OFFERING", nextAt: lookAt(call, expiresAt, now) });
  await offerTo(tx, call, { id: userId }, "GIVEN", expiresAt, later, givenBy);
}

async function ask(tx: Queryable, call: CallRow, later: Later, now: Date): Promise<void> {
  const { settings } = call, open = await openOffers(tx, call);
  const over = open.filter((offer) => offer.expiresAt && new Date(offer.expiresAt) <= now);
  await closeOffers(tx, call, "MISSED", over);
  const still = open.filter((offer) => !over.includes(offer)), countdown = still.find((offer) => offer.expiresAt);
  if (countdown) {
    await tellManager(tx, call, later, now);
    return patchCall(tx, call, { nextAt: lookAt(call, new Date(countdown.expiresAt!), now) });
  }
  const { zone, holidays } = await loadClock(call.tenantId, tx);
  // A booked call is made when it was booked for. Everything else waits for working time.
  if (!(call.start === "BOOKED" && call.tryNo === 0)) {
    const opens = nextOpen(settings.hours, holidays, zone, now);
    if (!opens || opens > now) {
      await closeOffers(tx, call, "GONE", still);
      return patchCall(tx, call, { status: "WAITING", nextAt: opens ?? inMinutes(24 * 60, now), asked: 0, allSince: null });
    }
  }
  if (now.getTime() - new Date(call.plannedAt).getTime() > GIVE_UP_DAYS * 86_400_000) return endCall(tx, call, "TOO_OLD");
  await tellManager(tx, call, later, now);

  const { awayAfter } = await loadCallSettings(call.tenantId, tx), people = await peopleFor(tx, call, awayAfter, now), free = people.filter((person) => person.state === "FREE");
  const before = await query<{ userId: string; status: string; at: Date; tryNo: number }>(
    `select "userId", status, coalesce("answeredAt", "offeredAt") as at, "tryNo" from "FirstCallOffer" where "tenantId" = $1 and "firstCallId" = $2 and status in ('MISSED', 'DECLINED')`, [call.tenantId, call.id], tx);
  const since = (offer: { at: Date }) => (now.getTime() - new Date(offer.at).getTime()) / 60_000;
  const saidNo = (person: Person) => before.some((offer) => offer.userId === person.id && offer.status === "DECLINED" && since(offer) < AGAIN_AFTER.DECLINED);
  const lately = (person: Person) => saidNo(person) || before.some((offer) => offer.userId === person.id && offer.status === "MISSED" && since(offer) < AGAIN_AFTER.MISSED);
  const thisTry = (person: Person) => before.some((offer) => offer.userId === person.id && offer.tryNo === call.tryNo);

  const next = free.find((person) => !thisTry(person)) ?? (settings.order === "TURNS" ? free.find((person) => !lately(person)) : undefined);
  const everybody = settings.order === "ALL" || (settings.order === "TURNS_THEN_ALL" && (!!call.allSince || call.asked >= settings.turns || (!next && free.length > 0)));
  if (!everybody && next) {
    const rings = settings.how === "RING", expiresAt = inSeconds(rings ? Math.max(settings.seconds, 60) : settings.seconds, now);
    const offerId = await offerTo(tx, call, next, rings ? "RING" : "TURN", expiresAt, later);
    await patchCall(tx, call, { status: rings ? "RINGING" : "OFFERING", nextAt: lookAt(call, expiresAt, now), asked: call.asked + 1, callLogId: null });
    if (rings) later.push(() => ring(call.tenantId, call.id, offerId, next.id));
    return;
  }
  if (everybody) {
    // Whoever is busy now is left out, whoever became free is asked as well.
    const ready = free.filter((person) => !saidNo(person)), gone = still.filter((offer) => !free.some((person) => person.id === offer.userId));
    await closeOffers(tx, call, "GONE", gone);
    for (const person of ready) if (!still.some((offer) => offer.userId === person.id)) await offerTo(tx, call, person, "ALL", null, later);
    await patchCall(tx, call, { status: "OFFERING", allSince: call.allSince ?? now, nextAt: inSeconds(LOOK_AGAIN, now) });
  } else await patchCall(tx, call, { status: "OFFERING", nextAt: inSeconds(LOOK_AGAIN, now) });

  const away = free.length ? [] : people.filter((person) => person.state === "AWAY");
  if (away.length && !call.awayToldAt) {
    await patchCall(tx, call, { awayToldAt: now });
    later.push(() => alertAway(call, away.map((person) => person.id)));
  }
}

/** Rings the person's phone and then the student's. Runs after the commit. */
async function ring(tenantId: string, id: string, offerId: string, userId: string): Promise<void> {
  const result = await dialFor(tenantId, userId, id);
  if (result.outcome === "STARTED") return;
  await changeCalls(tenantId, async (tx) => {
    const call = await callById(tenantId, id, tx), offer = call && (await openOffers(tx, call)).find((one) => one.id === offerId);
    if (!call || call.status !== "RINGING" || !offer) return;
    if (result.outcome === "CANNOT") return endCall(tx, call, "CANNOT_CALL", { note: result.words });
    await giveBack(tx, call, "DECLINED", userId);
    if (result.outcome === "WAIT") await patchCall(tx, call, { status: "WAITING", nextAt: inMinutes(30) });
  });
}

// ---- One step ------------------------------------------------------------------------------------------------

/** A record that is gone, closed or not to be called ends the first call, whatever the rule says. */
export async function endedByRecord(tx: Queryable, call: CallRow): Promise<boolean> {
  const lead = await queryOne<{ deletedAt: Date | null; mergedIntoId: string | null; phone: string | null; doNotCall: boolean; category: string }>(
    `select "deletedAt", "mergedIntoId", phone, coalesce("doNotCall", false) as "doNotCall", crm_lead_status_category("tenantId", status) as category from "Lead" where "tenantId" = $1 and id = $2`, [call.tenantId, call.leadId], tx);
  if (lead?.mergedIntoId) {
    const taken = await queryOne(`select id from "FirstCall" where "tenantId" = $1 and "leadId" = $2 and "endedAt" is null`, [call.tenantId, lead.mergedIntoId], tx);
    if (taken) { await endCall(tx, call, "CLOSED", { note: "The lead was merged with one that is already waiting." }); return true; }
    await patchCall(tx, call, { leadId: lead.mergedIntoId });
    return endedByRecord(tx, call);
  }
  const closed = !lead || lead.deletedAt || lead.category !== "OPEN" || (call.opportunityId && call.ownerOf === "OPPORTUNITY" && (await queryOne(
    `select o.id from "Opportunity" o left join "StageDefinition" s on s.id = o."stageId" where o."tenantId" = $1 and o.id = $2 and (o."deletedAt" is not null or s."isClosed")`, [call.tenantId, call.opportunityId], tx)));
  if (closed) { await endCall(tx, call, "CLOSED"); return true; }
  if (lead!.doNotCall || !(lead!.phone?.trim() || (await bookedPhone(call, tx)))) { await endCall(tx, call, "CANNOT_CALL", { note: lead!.doNotCall ? "The lead is marked Do not call." : "The lead has no phone number." }); return true; }
  return false;
}

const seenLog = (tx: Queryable, call: CallRow) => (call.callLogId ? queryOne<Seen>(`select id, "agentId", status, metadata from "TelephonyCallLog" where "tenantId" = $1 and id::text = $2`, [call.tenantId, call.callLogId], tx) : null);

async function step(tx: Queryable, call: CallRow, later: Later, now: Date): Promise<void> {
  if (call.status === "CALLING") {
    // Normally the phone system reports the result (calls.ts). This is for one that was lost, or never comes.
    const log = await seenLog(tx, call);
    if (log && isTerminalCallStatus(log.status)) return takeResult(tx, call, log, later);
    if (now.getTime() - new Date(call.takenAt ?? now).getTime() >= NO_RESULT_AFTER * 60_000) return endCall(tx, call, "NO_RESULT");
    return patchCall(tx, call, { nextAt: inMinutes(5, now) });
  }
  if (await endedByRecord(tx, call)) return;
  if (!(await isModuleEnabledForTenant(call.tenantId, "TELEPHONY", tx))) return patchCall(tx, call, { nextAt: inMinutes(30, now) });
  if (call.status === "RINGING") {
    const [offer] = await openOffers(tx, call), log = await seenLog(tx, call);
    if (offer && log && (pickedUp(log) || isTerminalCallStatus(log.status))) return ringResult(tx, call, offer, log, later);
    if (offer?.expiresAt && new Date(offer.expiresAt) > now) {
      await tellManager(tx, call, later, now);
      return patchCall(tx, call, { nextAt: lookAt(call, new Date(offer.expiresAt), now) });
    }
    await patchCall(tx, call, { status: "OFFERING", callLogId: null });
    return ask(tx, call, later, now);
  }
  if (call.status === "BOT") {
    const chain = await queryOne<{ calling: boolean; queued: boolean; begun: boolean }>(
      `select bool_or(status in ('DIALING', 'IN_PROGRESS')) as calling, bool_or(status = 'QUEUED') as queued, bool_or(status <> 'QUEUED') as begun from "VoiceBotCall" where "tenantId" = $1 and (id = $2 or "firstAttemptId" = $2)`, [call.tenantId, call.voiceBotCallId], tx);
    const inTime = chain?.begun || now.getTime() - new Date(call.trySince).getTime() < BOT_BEGINS * 60_000;
    if (chain?.calling || (chain?.queued && inTime && (await botWorks(call, tx)))) return patchCall(tx, call, { nextAt: inMinutes(5, now) });
    // Its end was never told, it is switched off, or it has no time for this call today: people take over.
    await cancelBot(tx, call);
    await patchCall(tx, call, { status: "OFFERING", trySince: now });
    return ask(tx, call, later, now);
  }
  if (call.status === "WAITING") {
    const { zone, holidays } = await loadClock(call.tenantId, tx), booked = call.start === "BOOKED" && call.tryNo === 0;
    const opens = booked ? now : nextOpen(call.settings.hours, holidays, zone, now);
    if (!opens || opens > now) {
      const at = opens ?? inMinutes(24 * 60, now);
      if (call.tryNo === 0 && !call.afterHoursMessageAt && hasMessage(call.settings.afterHours)) {
        await patchCall(tx, call, { afterHoursMessageAt: now });
        later.push(() => sendFirstCallMessage(call, "afterHours", { when: at }));
      }
      return patchCall(tx, call, { nextAt: at, ...(call.tryNo === 0 ? { openSince: at, plannedAt: at } : {}), trySince: at });
    }
    await patchCall(tx, call, { trySince: now });
    if (call.settings.how === "BOT" && call.settings.bot.id && call.tryNo === 0 && !call.voiceBotCallId) {
      await patchCall(tx, call, { status: "BOT", nextAt: inMinutes(5, now) });
      later.push(() => startBot(call.tenantId, call.id));
      return;
    }
    await patchCall(tx, call, { status: "OFFERING" });
  }
  return ask(tx, call, later, now);
}

/** Switched on, live and not paused: else a call for it would wait and nobody would know. */
async function botWorks(call: Pick<CallRow, "tenantId" | "settings">, tx?: Queryable): Promise<boolean> {
  const { voiceBotsOnFor } = await import("@/lib/server/voice-bot-calls");
  return (await voiceBotsOnFor(call.tenantId)) && !!(await queryOne(`select id from "VoiceBot" where "tenantId" = $1 and id = $2 and status = 'LIVE' and "archivedAt" is null`, [call.tenantId, call.settings.bot.id], tx));
}

async function startBot(tenantId: string, id: string): Promise<void> {
  const call = await callById(tenantId, id);
  if (!call || call.status !== "BOT") return;
  const { queueVoiceBotCallAsSystem } = await import("@/lib/server/voice-bot-calls");
  const { botMinutesLeft } = await import("@/lib/server/voice-bot-minutes");
  // Without minutes left today its call would wait for the next day.
  const usedUp = async () => (await botMinutesLeft(tenantId).catch(() => null)) === "USED";
  const queued = !(await botWorks(call)) ? { callId: null, reason: "OFF" } : (await usedUp()) ? { callId: null, reason: "MINUTES_USED" } : await queueVoiceBotCallAsSystem(tenantId, call.settings.bot.id!, { leadId: call.leadId, opportunityId: call.opportunityId }, { trigger: "ENQUIRY" }).catch(() => ({ callId: null, reason: "SERVICE" }));
  await changeCalls(tenantId, async (tx) => {
    const now = await callById(tenantId, id, tx);
    // Stopped or taken by somebody in the meantime: the bot doesn't call as well.
    if (!now || now.status !== "BOT") return void (queued.callId && !queued.reason && (await cancelBot(tx, { tenantId, voiceBotCallId: queued.callId })));
    // The bot can't call: people do, at once.
    await patchCall(tx, now, queued.reason ? { status: "OFFERING", nextAt: new Date(), voiceBotCallId: queued.callId } : { voiceBotCallId: queued.callId });
  });
}

/** Looks at one first call now, when it is due. */
export async function advanceCall(tenantId: string, id: string): Promise<void> {
  await changeCalls(tenantId, async (tx, later) => {
    const call = await callById(tenantId, id, tx), now = new Date();
    if (!call || call.endedAt || !call.nextAt || new Date(call.nextAt) > now) return;
    await step(tx, call, later, now);
  });
}

/** Workspaces whose calls are being looked at. One with a slow phone system goes on by itself and holds up nobody. */
const looking = new Set<string>();
const SIDE_BY_SIDE = 5;

async function advanceWorkspace(tenantId: string, ids: string[], until: number, done: { looked: number; failed: number }): Promise<void> {
  for (const id of ids) {
    if (Date.now() > until) return;
    try {
      await runInWorkspace(tenantId, () => advanceCall(tenantId, id));
      done.looked += 1;
    } catch (error) {
      done.failed += 1;
      logEvent("error", "first_call_failed", { tenantId, firstCallId: id, error: errorDetail(error) });
      // One that can't be handled doesn't hold up the others every few seconds.
      await runInWorkspace(tenantId, () => execute(`update "FirstCall" set "nextAt" = now() + interval '2 minutes' where "tenantId" = $1 and id = $2 and "endedAt" is null`, [tenantId, id])).catch(() => undefined);
    }
  }
}

/** The worker's round: every first call that is due, of all workspaces, a few workspaces side by side. */
export async function advanceDue(budgetMs = 4_000): Promise<{ looked: number; failed: number }> {
  const until = Date.now() + budgetMs, due = await queryAsSystem<{ id: string; tenantId: string }>(
    `select f.id, f."tenantId" from "FirstCall" f join "Tenant" t on t.id = f."tenantId" and t.status = 'ACTIVE' where f."nextAt" <= now() and not (f."tenantId" = any($1::text[])) order by f."nextAt" limit 200`, [[...looking]]);
  const byWorkspace = new Map<string, string[]>(), done = { looked: 0, failed: 0 };
  for (const { id, tenantId } of due) byWorkspace.set(tenantId, [...(byWorkspace.get(tenantId) ?? []), id]);
  const waiting = [...byWorkspace];
  const worker = async () => {
    for (let next = waiting.shift(); next && Date.now() < until; next = waiting.shift()) {
      const [tenantId, ids] = next;
      looking.add(tenantId);
      await advanceWorkspace(tenantId, ids, until, done).finally(() => looking.delete(tenantId));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(Array.from({ length: Math.max(0, SIDE_BY_SIDE - looking.size) }, worker)), new Promise((resolve) => { timer = setTimeout(resolve, budgetMs + 1_000); })]);
  clearTimeout(timer);
  return done;
}
