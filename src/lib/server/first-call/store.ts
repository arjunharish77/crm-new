import { query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { readCallSettings, readRuleSettings, type EndReason, type FirstCallSettings, type FirstCallStart, type RuleSettings } from "@/lib/first-call/rules";
import type { Zone } from "@/lib/first-call/times";
import { getTenantTimeZone, zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { PortalError } from "@/lib/server/portals/errors";

// The rows of first calls, and the one door through which they change. Every change of a workspace's first calls waits
// for the one before it, so one person is never given two students and one student never two people.

export type BotNotes = { summary: string | null; outcome: string; botCallId: string };
export type CallRow = {
  id: string; tenantId: string; ruleId: string | null; ruleName: string; settings: RuleSettings; leadId: string; opportunityId: string | null; ownerOf: "LEAD" | "OPPORTUNITY"; start: FirstCallStart;
  status: "WAITING" | "OFFERING" | "RINGING" | "BOT" | "CALLING" | "ENDED"; nextAt: Date | null; tryNo: number; asked: number; allSince: Date | null; firstOwnerId: string | null; takenBy: string | null; takenAt: Date | null;
  callLogId: string | null; heardLogId: string | null; resumeAt: Date | null; voiceBotCallId: string | null; botNotes: BotNotes | null; bookingId: string | null; openSince: Date; trySince: Date; plannedAt: Date; managerToldAt: Date | null; awayToldAt: Date | null; firstTakenAt: Date | null; reachedAt: Date | null; reachedBy: string | null;
  calls: number; afterHoursMessageAt: Date | null; missedMessageAt: Date | null; endedAt: Date | null; endReason: EndReason | null; endNote: string | null; endedBy: string | null; createdAt: Date;
};
export type OfferRow = {
  id: string; firstCallId: string; userId: string; tryNo: number; kind: "TURN" | "ALL" | "RING" | "GIVEN"; status: "OPEN" | "TAKEN" | "DECLINED" | "MISSED" | "GONE";
  offeredAt: Date; expiresAt: Date | null; seenAt: Date | null; answeredAt: Date | null; callLogId: string | null; givenBy: string | null;
};

/** Its message is shown to the person who asked. */
export class FirstCallError extends PortalError {
  constructor(message: string, status = 409, options: ConstructorParameters<typeof PortalError>[2] = {}) { super(message, status, options); }
}

const read = (row: CallRow | null): CallRow | null => (row ? { ...row, settings: readRuleSettings(row.settings) } : null);
export const callById = async (tenantId: string, id: string, client?: Queryable) => read(await queryOne<CallRow>(`select * from "FirstCall" where "tenantId" = $1 and id = $2`, [tenantId, id], client));
export const openCallOf = async (tenantId: string, leadId: string, client?: Queryable) => read(await queryOne<CallRow>(`select * from "FirstCall" where "tenantId" = $1 and "leadId" = $2 and "endedAt" is null`, [tenantId, leadId], client));
/** The number a booked call was booked with. It may be another one than the lead's, and is the one to call. */
export const bookedPhone = async (call: Pick<CallRow, "tenantId" | "bookingId">, client?: Queryable) => (call.bookingId ? (await queryOne<{ phone: string | null }>(`select phone from "Booking" where "tenantId" = $1 and id = $2`, [call.tenantId, call.bookingId], client))?.phone?.trim() || null : null);
export const openOffers = (tx: Queryable, call: Pick<CallRow, "id" | "tenantId">) =>
  query<OfferRow>(`select * from "FirstCallOffer" where "tenantId" = $1 and "firstCallId" = $2 and status = 'OPEN' order by "offeredAt"`, [call.tenantId, call.id], tx);

/** What is done once the change is saved: dialling, messages, alerts. */
export type Later = Array<() => Promise<unknown>>;

/** So many of the things left for later run at a time: twenty people are told at once, not one after the other. */
const AT_ONCE = 8;

/** One change of the workspace's first calls. What it leaves for later runs after the commit; a failure there undoes nothing. */
export async function changeCalls<T>(tenantId: string, change: (tx: Queryable, later: Later) => Promise<T>): Promise<T> {
  const later: Later = [];
  const result = await withTransaction({ id: "", tenantId }, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`first-calls:${tenantId}`]);
    return change(tx, later);
  });
  for (let from = 0; from < later.length; from += AT_ONCE)
    await Promise.all(later.slice(from, from + AT_ONCE).map((run) => run().catch((error) => logEvent("error", "first_call_step_failed", { tenantId, error: errorDetail(error) }))));
  return result;
}

const COLUMNS = [
  "leadId", "opportunityId", "status", "nextAt", "tryNo", "asked", "allSince", "takenBy", "takenAt", "callLogId", "heardLogId", "resumeAt", "voiceBotCallId", "botNotes", "openSince", "trySince", "plannedAt", "managerToldAt", "awayToldAt",
  "firstTakenAt", "reachedAt", "reachedBy", "calls", "afterHoursMessageAt", "missedMessageAt", "endedAt", "endReason", "endNote", "endedBy",
] as const;
export type CallPatch = Partial<Pick<CallRow, (typeof COLUMNS)[number]>>;
/** Saves the change on the row and on `call` itself. */
export async function patchCall(tx: Queryable, call: CallRow, patch: CallPatch): Promise<void> {
  const keys = COLUMNS.filter((key) => key in patch);
  if (!keys.length) return;
  await tx.query(`update "FirstCall" set ${keys.map((key, at) => `"${key}" = $${at + 3}`).join(", ")} where "tenantId" = $1 and id = $2`, [call.tenantId, call.id, ...keys.map((key) => patch[key] ?? null)]);
  Object.assign(call, patch);
}

export async function loadCallSettings(tenantId: string, client?: Queryable): Promise<FirstCallSettings> {
  return readCallSettings((await queryOne<{ settings: unknown }>(`select settings from "FirstCallSetting" where "tenantId" = $1`, [tenantId], client))?.settings);
}

export type Clock = { zone: Zone; timeZone: string; holidays: Set<string> };
/** The workspace's clock and its days off. */
export async function loadClock(tenantId: string, client?: Queryable): Promise<Clock> {
  const timeZone = await getTenantTimeZone(tenantId, client);
  const days = await query<{ day: string }>(`select to_char(date, 'YYYY-MM-DD') as day from "VoiceBotHoliday" where "tenantId" = $1`, [tenantId], client);
  return {
    timeZone, holidays: new Set(days.map((row) => row.day)),
    zone: { parts: (at) => zonedWallClockParts(at, timeZone), toUtc: (year, month, day, hour, minute) => zonedWallClockToUTC(year, month, day, hour, minute, timeZone) },
  };
}
export const inSeconds = (seconds: number, from = new Date()) => new Date(from.getTime() + seconds * 1000);
export const inMinutes = (minutes: number, from = new Date()) => inSeconds(minutes * 60, from);
