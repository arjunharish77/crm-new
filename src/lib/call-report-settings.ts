// Workspace settings the call and first-response reports read, kept in TenantConfig."featureFlags"
// under "callReports" (owner decisions, 23 Dec 2026). Pure, so the settings screen and the server
// use the same defaults and limits.

import { workingDayNumbers } from "@/lib/working-days";

/** Hours that only the reports use (owner decision, 23 Dec 2026), in the workspace's time zone. They
 *  never decide who gets a lead, who can be called or when a message may go out. */
export type ReportWorkingHours = { days: number[]; start: string; end: string };

export type CallReportSettings = {
  /** A connected call at least this long is a "Good conversation". */
  goodConversationSeconds: number;
  /** A lead's first response is late after this many (working) minutes. */
  firstResponseMinutes: number;
  /** A promised callback is on time up to this many minutes after its time; 0 allows no delay. */
  callbackMinutes: number;
  /** A campaign message counts for an opportunity created up to this many days after it (owner, 23 Dec 2026). */
  campaignDays: number;
  /** Working days without a call or disposition before a lead counts as not followed up, by lead stage key.
   *  A stage that isn't listed uses the default. */
  followUpDays: Record<string, number>;
  /** For people whose team has no hours of its own, and leads without an owner. Null is not set. */
  workingHours: ReportWorkingHours | null;
};

export const DEFAULT_GOOD_CONVERSATION_SECONDS = 60;
export const DEFAULT_FIRST_RESPONSE_MINUTES = 120;
export const DEFAULT_CALLBACK_MINUTES = 30;
export const DEFAULT_CAMPAIGN_DAYS = 90;
export const FIRST_STAGE_FOLLOW_UP_DAYS = 1;
export const OTHER_STAGE_FOLLOW_UP_DAYS = 3;

export const CALL_REPORT_LIMITS = {
  goodConversationSeconds: { min: 1, max: 3600 },
  firstResponseMinutes: { min: 30, max: 14_400, step: 30 }, // half an hour to 240 hours
  callbackMinutes: { min: 0, max: 1440 }, // up to a day
  campaignDays: { min: 1, max: 365 },
  followUpDays: { min: 1, max: 90 },
} as const;

export class CallReportSettingsError extends Error {
  constructor(public readonly userMessage: string) {
    super("CALL_REPORT_SETTINGS_INVALID");
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const whole = (value: unknown, range: { min: number; max: number; step?: number }): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max && value % (range.step ?? 1) === 0;
const STAGE_KEY = /^[A-Z0-9][A-Z0-9_]{0,59}$/;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const REAL_DAY = (day: unknown) => workingDayNumbers([day]).length === 1;

// An end before the start runs past midnight, as a team's hours do.
function validWorkingHours(value: unknown): ReportWorkingHours | null {
  if (!isRecord(value) || !Array.isArray(value.days) || !value.days.length || !value.days.every(REAL_DAY)) return null;
  const { start, end } = value;
  if (typeof start !== "string" || typeof end !== "string" || !TIME.test(start) || !TIME.test(end) || start === end) return null;
  return { days: workingDayNumbers(value.days).sort((a, b) => a - b), start, end };
}

// What is stored, with a default for anything missing or damaged.
export function readCallReportSettings(raw: unknown): CallReportSettings {
  const value = isRecord(raw) ? raw : {};
  const days = isRecord(value.followUpDays) ? value.followUpDays : {};
  return {
    goodConversationSeconds: whole(value.goodConversationSeconds, CALL_REPORT_LIMITS.goodConversationSeconds) ? value.goodConversationSeconds : DEFAULT_GOOD_CONVERSATION_SECONDS,
    firstResponseMinutes: whole(value.firstResponseMinutes, CALL_REPORT_LIMITS.firstResponseMinutes) ? value.firstResponseMinutes : DEFAULT_FIRST_RESPONSE_MINUTES,
    callbackMinutes: whole(value.callbackMinutes, CALL_REPORT_LIMITS.callbackMinutes) ? value.callbackMinutes : DEFAULT_CALLBACK_MINUTES,
    campaignDays: whole(value.campaignDays, CALL_REPORT_LIMITS.campaignDays) ? value.campaignDays : DEFAULT_CAMPAIGN_DAYS,
    followUpDays: Object.fromEntries(Object.entries(days).filter((entry): entry is [string, number] => STAGE_KEY.test(entry[0]) && whole(entry[1], CALL_REPORT_LIMITS.followUpDays))),
    workingHours: validWorkingHours(value.workingHours),
  };
}

// A change from the settings screen: only what is sent changes, and a bad value is refused.
// A stage sent as null goes back to its default; working hours sent as null are cleared.
export function mergeCallReportSettings(current: CallReportSettings, input: unknown): CallReportSettings {
  if (!isRecord(input)) throw new CallReportSettingsError("Nothing to save.");
  const next: CallReportSettings = { ...current, followUpDays: { ...current.followUpDays } };
  if (input.goodConversationSeconds !== undefined) {
    if (!whole(input.goodConversationSeconds, CALL_REPORT_LIMITS.goodConversationSeconds)) throw new CallReportSettingsError("A good conversation must be between 1 and 3,600 seconds.");
    next.goodConversationSeconds = input.goodConversationSeconds;
  }
  if (input.firstResponseMinutes !== undefined) {
    if (!whole(input.firstResponseMinutes, CALL_REPORT_LIMITS.firstResponseMinutes)) throw new CallReportSettingsError("The first response limit must be between half an hour and 240 hours, in half hours.");
    next.firstResponseMinutes = input.firstResponseMinutes;
  }
  if (input.callbackMinutes !== undefined) {
    if (!whole(input.callbackMinutes, CALL_REPORT_LIMITS.callbackMinutes)) throw new CallReportSettingsError("The callback limit must be a whole number of minutes, from 0 to 1,440.");
    next.callbackMinutes = input.callbackMinutes;
  }
  if (input.campaignDays !== undefined) {
    if (!whole(input.campaignDays, CALL_REPORT_LIMITS.campaignDays)) throw new CallReportSettingsError("The campaign limit must be a whole number of days, from 1 to 365.");
    next.campaignDays = input.campaignDays;
  }
  if (input.followUpDays !== undefined) {
    if (!isRecord(input.followUpDays)) throw new CallReportSettingsError("The follow-up limits couldn't be read.");
    for (const [key, days] of Object.entries(input.followUpDays)) {
      if (!STAGE_KEY.test(key)) throw new CallReportSettingsError("One of the lead stages isn't valid.");
      if (days === null) delete next.followUpDays[key];
      else if (whole(days, CALL_REPORT_LIMITS.followUpDays)) next.followUpDays[key] = days;
      else throw new CallReportSettingsError("A follow-up limit must be a whole number of days, from 1 to 90.");
    }
  }
  if (input.workingHours !== undefined) {
    next.workingHours = input.workingHours === null ? null : validWorkingHours(input.workingHours);
    if (input.workingHours !== null && !next.workingHours) throw new CallReportSettingsError("Working hours need at least one day, and a start and an end that are different times.");
  }
  return next;
}

export type LeadStageLike = { key: string; label: string; category: string; order: number; isActive: boolean };
export type FollowUpStage = { key: string; label: string; days: number; defaultDays: number };

// The open stages with the limit each one uses. Closed stages (converted, lost) have none. The
// first stage is the first open one in use, in the workspace's own order.
export function followUpStages(settings: CallReportSettings, stages: LeadStageLike[]): FollowUpStage[] {
  const open = stages.filter((stage) => stage.category === "OPEN").sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  const first = open.find((stage) => stage.isActive)?.key;
  return open.map((stage) => {
    const defaultDays = stage.key === first ? FIRST_STAGE_FOLLOW_UP_DAYS : OTHER_STAGE_FOLLOW_UP_DAYS;
    return { key: stage.key, label: stage.label, days: settings.followUpDays[stage.key] ?? defaultDays, defaultDays };
  });
}

/** "2 hours", "30 minutes", "2.5 hours" */
export function hoursLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.round((minutes / 60) * 100) / 100;
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}
