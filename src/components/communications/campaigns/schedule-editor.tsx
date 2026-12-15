"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { TimeZoneSelect } from "@/components/common/time-zone-select";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { localDateTimeToInstant, validateSchedule, WEEKDAYS } from "@/lib/communication-campaigns/schedule";
import { formatLocalDateTime } from "@/lib/communication-campaigns/zoned-time";
import { SELECT_CLASS } from "@/components/communications/campaigns/audience-picker";
import { LATE_SEND_MAX_MINUTES, MISSED_RUN_GRACE_MINUTES, type CampaignView, type RecurrenceView } from "@/components/communications/campaigns/types";

// Communications P3 WP-3O: the WP-3E schedule. One-time (a local date and time in a chosen zone, turned
// into an instant with WP-3E's daylight-saving rules) or recurring (daily / weekly / monthly at one time,
// the documented RRULE subset), the Q8 late-send option (off: a send more than 30 minutes late is skipped
// and the author told; on: up to 24 hours late), and quiet hours (a send due inside them waits for the
// end). The preview uses the same pure code the server validates with.

export type ScheduleMode = "NONE" | "ONE_TIME" | "RECURRING";
export type ScheduleDraft = {
  mode: ScheduleMode;
  timezone: string;
  date: string;
  time: string;
  recurrence: RecurrenceView;
  endKind: "NEVER" | "UNTIL" | "COUNT";
  lateSend: boolean;
  lateSendMaxMinutes: number;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
};

export type SchedulePayload = {
  scheduledAt: string | null;
  scheduleTimezone: string | null;
  recurrence: RecurrenceView | null;
  missedRunPolicy: { lateSend: boolean; lateSendMaxMinutes?: number } | null;
  quietHours: { enabled: boolean; start: string; end: string };
};

const WEEKDAY_LABELS: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };

export function scheduleDraftFrom(campaign: Pick<CampaignView, "scheduledAt" | "scheduleTimezone" | "recurrence" | "missedRunPolicy" | "quietHours"> | null, workspaceTimeZone: string, today: string): ScheduleDraft {
  const timezone = campaign?.scheduleTimezone || workspaceTimeZone;
  const local = campaign?.scheduledAt ? formatLocalDateTime(new Date(campaign.scheduledAt), timezone) : "";
  const recurrence = campaign?.recurrence ?? null;
  const quiet = campaign?.quietHours ?? null;
  return {
    mode: recurrence ? "RECURRING" : campaign?.scheduledAt ? "ONE_TIME" : "NONE",
    timezone,
    date: local ? local.slice(0, 10) : today,
    time: local ? local.slice(11, 16) : "10:00",
    recurrence: recurrence ?? { freq: "WEEKLY", interval: 1, time: "10:00", byWeekday: ["MO"], startDate: today },
    endKind: recurrence?.until ? "UNTIL" : recurrence?.count ? "COUNT" : "NEVER",
    lateSend: campaign?.missedRunPolicy?.lateSend === true,
    lateSendMaxMinutes: campaign?.missedRunPolicy?.lateSendMaxMinutes ?? LATE_SEND_MAX_MINUTES,
    // The column default (B10 meaning): on, 21:00-09:00 in the workspace zone.
    quietEnabled: quiet ? quiet.enabled !== false : true,
    quietStart: quiet?.start ?? "21:00",
    quietEnd: quiet?.end ?? "09:00",
  };
}

/** The recurrence the server accepts: only the fields its frequency allows, and one end at most. */
export function cleanRecurrence(draft: ScheduleDraft): RecurrenceView {
  const r = draft.recurrence;
  return {
    freq: r.freq,
    ...(r.interval && r.interval > 1 ? { interval: r.interval } : {}),
    time: r.time,
    ...(r.freq === "WEEKLY" ? { byWeekday: r.byWeekday?.length ? r.byWeekday : ["MO"] } : {}),
    ...(r.freq === "MONTHLY" ? { byMonthDay: r.byMonthDay ?? 1 } : {}),
    startDate: r.startDate,
    ...(draft.endKind === "UNTIL" && r.until ? { until: r.until } : {}),
    ...(draft.endKind === "COUNT" && r.count ? { count: r.count } : {}),
  };
}

export function schedulePayload(draft: ScheduleDraft): SchedulePayload {
  const quietHours = { enabled: draft.quietEnabled, start: draft.quietStart, end: draft.quietEnd };
  const missedRunPolicy = draft.lateSend ? { lateSend: true, lateSendMaxMinutes: Math.min(LATE_SEND_MAX_MINUTES, Math.max(1, Math.round(draft.lateSendMaxMinutes))) } : { lateSend: false };
  if (draft.mode === "ONE_TIME") {
    const resolved = draft.date && draft.time ? localDateTimeToInstant(draft.date, draft.time, draft.timezone) : null;
    return { scheduledAt: resolved ? resolved.instant.toISOString() : null, scheduleTimezone: draft.timezone, recurrence: null, missedRunPolicy, quietHours };
  }
  if (draft.mode === "RECURRING") return { scheduledAt: null, scheduleTimezone: draft.timezone, recurrence: cleanRecurrence(draft), missedRunPolicy, quietHours };
  return { scheduledAt: null, scheduleTimezone: draft.timezone, recurrence: null, missedRunPolicy, quietHours };
}

const WARNING_TEXT: Record<string, string> = {
  SCHEDULE_IN_QUIET_HOURS: "The first send falls inside quiet hours, so it waits until they end.",
  SCHEDULE_DST_ADJUSTED: "A send in the next year falls on a clock change and moves (forward gap: the next valid minute; repeated hour: once, at the first).",
};

export function ScheduleEditor({ id, draft, onChange, workspaceTimeZone, error, disabled }: {
  id: string;
  draft: ScheduleDraft;
  onChange: (draft: ScheduleDraft) => void;
  workspaceTimeZone: string;
  error?: string | null;
  disabled?: boolean;
}) {
  const set = (patch: Partial<ScheduleDraft>) => onChange({ ...draft, ...patch });
  const setRule = (patch: Partial<RecurrenceView>) => onChange({ ...draft, recurrence: { ...draft.recurrence, ...patch } });
  const payload = schedulePayload(draft);
  const check = draft.mode === "NONE" ? null : validateSchedule({ scheduledAt: payload.scheduledAt, timezone: payload.scheduleTimezone, recurrence: payload.recurrence, missedRunPolicy: payload.missedRunPolicy, quietHours: payload.quietHours }, workspaceTimeZone, new Date());
  const toggleDay = (day: string) => {
    const days = new Set(draft.recurrence.byWeekday ?? []);
    if (days.has(day)) days.delete(day); else days.add(day);
    setRule({ byWeekday: WEEKDAYS.filter((item) => days.has(item)) });
  };
  return (
    <fieldset className="space-y-3" aria-describedby={error ? `${id}-error` : undefined}>
      <legend className="text-sm font-medium">Schedule</legend>
      <div role="radiogroup" aria-label="When to send" className="flex flex-wrap gap-3 text-sm" id={id}>
        {([["NONE", "Not scheduled (send by hand after approval)"], ["ONE_TIME", "Once"], ["RECURRING", "Repeating"]] as const).map(([mode, label]) => (
          <label key={mode} className="inline-flex items-center gap-2">
            <input type="radio" name={`${id}-mode`} value={mode} checked={draft.mode === mode} disabled={disabled} onChange={() => set({ mode })} className="size-4 accent-[var(--primary)]" />
            {label}
          </label>
        ))}
      </div>
      {draft.mode !== "NONE" ? (
        <div className="space-y-1.5">
          <label htmlFor="campaign-timezone" className="text-xs font-medium">Time zone</label>
          <TimeZoneSelect id="campaign-timezone" value={draft.timezone} onChange={(zone) => set({ timezone: zone })} disabled={disabled} />
          {draft.timezone !== workspaceTimeZone ? <p className="text-xs text-muted-foreground">The workspace uses {workspaceTimeZone}.</p> : null}
        </div>
      ) : null}
      {draft.mode === "ONE_TIME" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor={`${id}-date`} className="text-xs font-medium">Date</label>
            <Input id={`${id}-date`} type="date" value={draft.date} disabled={disabled} onChange={(event) => set({ date: event.target.value })} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${id}-time`} className="text-xs font-medium">Time</label>
            <Input id={`${id}-time`} type="time" value={draft.time} disabled={disabled} onChange={(event) => set({ time: event.target.value })} />
          </div>
        </div>
      ) : null}
      {draft.mode === "RECURRING" ? (
        <div className="space-y-3 rounded-lg border p-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label htmlFor={`${id}-freq`} className="text-xs font-medium">Repeats</label>
              <select id={`${id}-freq`} className={SELECT_CLASS} value={draft.recurrence.freq} disabled={disabled} onChange={(event) => setRule({ freq: event.target.value as RecurrenceView["freq"] })}>
                <option value="DAILY">Daily</option>
                <option value="WEEKLY">Weekly</option>
                <option value="MONTHLY">Monthly</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-interval`} className="text-xs font-medium">Every</label>
              <Input id={`${id}-interval`} type="number" min={1} max={99} value={draft.recurrence.interval ?? 1} disabled={disabled} onChange={(event) => setRule({ interval: Math.max(1, Math.min(99, Number(event.target.value) || 1)) })} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-rtime`} className="text-xs font-medium">At</label>
              <Input id={`${id}-rtime`} type="time" value={draft.recurrence.time} disabled={disabled} onChange={(event) => setRule({ time: event.target.value })} />
            </div>
          </div>
          {draft.recurrence.freq === "WEEKLY" ? (
            <fieldset>
              <legend className="text-xs font-medium">On</legend>
              <div className="mt-1 flex flex-wrap gap-3">
                {WEEKDAYS.map((day) => (
                  <label key={day} className="inline-flex items-center gap-1.5 text-sm">
                    <Checkbox checked={(draft.recurrence.byWeekday ?? []).includes(day)} disabled={disabled} onCheckedChange={() => toggleDay(day)} aria-label={WEEKDAY_LABELS[day]} />
                    {WEEKDAY_LABELS[day]}
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
          {draft.recurrence.freq === "MONTHLY" ? (
            <div className="space-y-1.5">
              <label htmlFor={`${id}-monthday`} className="text-xs font-medium">Day of the month</label>
              <select id={`${id}-monthday`} className={SELECT_CLASS} value={String(draft.recurrence.byMonthDay ?? 1)} disabled={disabled} onChange={(event) => setRule({ byMonthDay: Number(event.target.value) })}>
                {Array.from({ length: 31 }, (_, index) => index + 1).map((day) => <option key={day} value={day}>{day}</option>)}
                <option value="-1">Last day</option>
              </select>
              <p className="text-xs text-muted-foreground">A day a month doesn&apos;t have (such as the 31st in April) sends on that month&apos;s last day.</p>
            </div>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label htmlFor={`${id}-start`} className="text-xs font-medium">Starting</label>
              <Input id={`${id}-start`} type="date" value={draft.recurrence.startDate} disabled={disabled} onChange={(event) => setRule({ startDate: event.target.value })} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-end`} className="text-xs font-medium">Ends</label>
              <select id={`${id}-end`} className={SELECT_CLASS} value={draft.endKind} disabled={disabled} onChange={(event) => set({ endKind: event.target.value as ScheduleDraft["endKind"] })}>
                <option value="NEVER">Never</option>
                <option value="UNTIL">On a date</option>
                <option value="COUNT">After a number of sends</option>
              </select>
            </div>
            {draft.endKind === "UNTIL" ? (
              <div className="space-y-1.5">
                <label htmlFor={`${id}-until`} className="text-xs font-medium">Last date</label>
                <Input id={`${id}-until`} type="date" value={draft.recurrence.until ?? ""} disabled={disabled} onChange={(event) => setRule({ until: event.target.value })} />
              </div>
            ) : draft.endKind === "COUNT" ? (
              <div className="space-y-1.5">
                <label htmlFor={`${id}-count`} className="text-xs font-medium">Number of sends</label>
                <Input id={`${id}-count`} type="number" min={1} max={1000} value={draft.recurrence.count ?? 1} disabled={disabled} onChange={(event) => setRule({ count: Math.max(1, Math.min(1000, Number(event.target.value) || 1)) })} />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      {draft.mode !== "NONE" ? (
        <div className="space-y-3">
          <div className="space-y-1.5" id="campaign-late-send">
            <label className="inline-flex items-start gap-2 text-sm">
              <Checkbox checked={draft.lateSend} disabled={disabled} onCheckedChange={(checked) => set({ lateSend: checked === true })} aria-describedby={`${id}-late-help`} />
              <span>Send late if the start is delayed</span>
            </label>
            <p id={`${id}-late-help`} className="text-xs text-muted-foreground">
              {draft.lateSend ? "A delayed send still goes out within the window below." : `Off: a send more than ${MISSED_RUN_GRACE_MINUTES} minutes late is skipped and you're told.`}
            </p>
            {draft.lateSend ? (
              <div className="max-w-xs space-y-1.5">
                <label htmlFor={`${id}-late-minutes`} className="text-xs font-medium">Late by at most (minutes, up to 1,440)</label>
                <Input id={`${id}-late-minutes`} type="number" min={MISSED_RUN_GRACE_MINUTES} max={LATE_SEND_MAX_MINUTES} value={draft.lateSendMaxMinutes} disabled={disabled} onChange={(event) => set({ lateSendMaxMinutes: Number(event.target.value) || LATE_SEND_MAX_MINUTES })} />
              </div>
            ) : null}
          </div>
          <div className="space-y-1.5" id="campaign-quiet-hours">
            <label className="inline-flex items-start gap-2 text-sm">
              <Checkbox checked={draft.quietEnabled} disabled={disabled} onCheckedChange={(checked) => set({ quietEnabled: checked === true })} />
              <span>Quiet hours (in the workspace time zone): don&apos;t start sending between</span>
            </label>
            {draft.quietEnabled ? (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <label htmlFor={`${id}-quiet-start`} className="sr-only">Quiet hours start</label>
                <Input id={`${id}-quiet-start`} type="time" className="w-32" value={draft.quietStart} disabled={disabled} onChange={(event) => set({ quietStart: event.target.value })} />
                <span aria-hidden>and</span>
                <label htmlFor={`${id}-quiet-end`} className="sr-only">Quiet hours end</label>
                <Input id={`${id}-quiet-end`} type="time" className="w-32" value={draft.quietEnd} disabled={disabled} onChange={(event) => set({ quietEnd: event.target.value })} />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
      {check ? (
        <div aria-live="polite" className="text-sm">
          {check.firstOccurrenceAt ? <p data-first-occurrence>First send: <span className="font-medium">{formatWorkspaceDateTime(check.firstOccurrenceAt)}</span> (workspace time).</p> : null}
          {check.warnings.map((warning) => <p key={warning} className="text-xs text-status-warning-foreground">{WARNING_TEXT[warning] ?? warning}</p>)}
        </div>
      ) : null}
    </fieldset>
  );
}
