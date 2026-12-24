import { addDays } from "@/lib/server/reports/period";
import { ANSWERED_CALL_STATUSES, FAILED_CALL_STATUSES, MISSED_CALL_STATUSES, TERMINAL_CALL_STATUSES, VOICEMAIL_CALL_STATUSES } from "@/lib/telephony-call-status";

// What counts as what in a call (owner decisions, 23 Dec 2026). Every report that counts calls uses
// these, in SQL or on rows already read, so Call results, own and team performance and the
// counsellor reports can't disagree.
//   Connected          the call was answered and there was some talk time. A "completed" call with
//                      no talk time isn't connected.
//   Good conversation  connected, and at least as long as the workspace's setting (60 seconds).
//   Connect rate       connected calls out of the calls that have ended.

const listed = (statuses: ReadonlySet<string>) => `(${[...statuses].map((status) => `'${status}'`).join(", ")})`;

export type CallLike = { status?: unknown; duration?: unknown };
const statusOf = (call: CallLike) => String(call.status ?? "").toLowerCase();

export const callSeconds = (call: CallLike) => {
  const seconds = Number(call.duration);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
};
export const isConnectedCall = (call: CallLike) => ANSWERED_CALL_STATUSES.has(statusOf(call)) && callSeconds(call) > 0;
export const isFinishedCall = (call: CallLike) => TERMINAL_CALL_STATUSES.has(statusOf(call));

export type CallResult = "CONNECTED" | "NO_TALK_TIME" | "MISSED" | "FAILED" | "VOICEMAIL" | "IN_PROGRESS";
export function callResult(call: CallLike): CallResult {
  const status = statusOf(call);
  if (isConnectedCall(call)) return "CONNECTED";
  if (ANSWERED_CALL_STATUSES.has(status)) return "NO_TALK_TIME";
  if (MISSED_CALL_STATUSES.has(status)) return "MISSED";
  if (FAILED_CALL_STATUSES.has(status)) return "FAILED";
  return VOICEMAIL_CALL_STATUSES.has(status) ? "VOICEMAIL" : "IN_PROGRESS";
}

export const CALL_RESULT_LABELS: Record<CallResult, string> = {
  CONNECTED: "Connected",
  NO_TALK_TIME: "Answered, no talk time",
  MISSED: "Not answered",
  FAILED: "Busy or failed",
  VOICEMAIL: "Voicemail",
  IN_PROGRESS: "Not finished",
};

/** The same rules on the call log's own columns (alias c). */
export const CALL_SQL = {
  person: `(c.metadata ->> 'voiceBotCallId') is null`,
  bot: `(c.metadata ->> 'voiceBotCallId') is not null`,
  incoming: `(upper(c.direction) = 'INBOUND')`,
  finished: `(lower(c.status) in ${listed(TERMINAL_CALL_STATUSES)})`,
  connected: `(lower(c.status) in ${listed(ANSWERED_CALL_STATUSES)} and coalesce(c.duration, 0) > 0)`,
  unanswered: `(lower(c.status) in ${listed(new Set([...MISSED_CALL_STATUSES, ...FAILED_CALL_STATUSES, ...VOICEMAIL_CALL_STATUSES]))})`,
} as const;

// What each provider's duration is (checked in the provider code, 23 Dec 2026). Only Plivo's is
// known to be the talk: lib/server/plivo.ts stores the length of the customer's own leg. A phone
// system connected through call updates sends whatever its field holds, which may include ringing,
// and a call logged by hand has the length someone typed.
export type DurationMeaning = "TALK_TIME" | "AS_REPORTED" | "TYPED_IN";
export function durationMeaning(provider: string | null | undefined): DurationMeaning {
  const name = String(provider ?? "").toLowerCase();
  return name === "plivo" ? "TALK_TIME" : name === "manual" ? "TYPED_IN" : "AS_REPORTED";
}
export const isTalkTimeOnly = (providers: Array<string | null | undefined>) => providers.length > 0 && providers.every((provider) => durationMeaning(provider) === "TALK_TIME");

// Follow-up limits count working days only (owner decision, 23 Dec 2026): the owner's team's days,
// else the workspace's days for reports, else every day. A lead is late once more working days than
// its limit have begun since the day it was last contacted, today included, so nothing turns late
// on a day off.
export type FollowUpDays = "WORKING_DAYS" | "MIXED" | "EVERY_DAY";

/** A lead last contacted before this day is past the limit. No days listed means every day works. */
export function followUpCutoff(today: string, limit: number, days: number[]): string {
  const works = (day: string) => !days.length || days.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
  let day = today;
  for (let left = limit; ; day = addDays(day, -1)) if (works(day) && left-- === 0) return day;
}
