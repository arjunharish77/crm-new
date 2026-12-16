"use client";

import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { CAMPAIGNS_PATH, CAMPAIGN_STATUS_TEXT, RUN_STATUS_TEXT, type CalendarEntryView, type CampaignStatusKey, type CampaignView } from "@/components/communications/campaigns/types";

// Communications P3 WP-3O: the email campaign list and the calendar (WP-3E). Presentational: the page
// loads the data. Times show in the workspace's zone; the calendar also shows the schedule's own zone
// when it differs, the daylight-saving adjustment and when quiet hours hold a start back.

export function CampaignStatusBadge({ status }: { status: CampaignStatusKey | string }) {
  const text = CAMPAIGN_STATUS_TEXT[status as CampaignStatusKey] ?? { label: status, tone: "neutral" as const };
  return <Badge tone={text.tone} data-campaign-status={status}>{text.label}</Badge>;
}

function scheduleText(campaign: CampaignView): string {
  if (campaign.recurrence) {
    const r = campaign.recurrence;
    const every = r.freq === "DAILY" ? "day" : r.freq === "WEEKLY" ? "week" : "month";
    const interval = r.interval && r.interval > 1 ? `every ${r.interval} ${every}s` : `every ${every}`;
    return `Repeats ${interval} at ${r.time}${campaign.nextOccurrenceAt ? `; next ${formatWorkspaceDateTime(campaign.nextOccurrenceAt)}` : ""}`;
  }
  if (campaign.nextOccurrenceAt) return formatWorkspaceDateTime(campaign.nextOccurrenceAt);
  if (campaign.scheduledAt) return formatWorkspaceDateTime(campaign.scheduledAt);
  return "Not scheduled";
}

export function CampaignList({ campaigns }: { campaigns: CampaignView[] }) {
  return (
    <div className="min-w-0 overflow-x-auto rounded-xl border bg-card">
      <Table aria-label="Email campaigns">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Campaign</TableHead>
            <TableHead scope="col">Status</TableHead>
            <TableHead scope="col">Schedule</TableHead>
            <TableHead scope="col">Updated</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {campaigns.map((campaign) => (
            <TableRow key={campaign.id} data-campaign-row={campaign.id}>
              <TableCell className="min-w-48">
                <Link href={`${CAMPAIGNS_PATH}/${encodeURIComponent(campaign.id)}`} className="font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {campaign.name}
                </Link>
                {campaign.subject ? <span className="block truncate text-xs text-muted-foreground">{campaign.subject}</span> : null}
                {campaign.abTest ? <span className="block text-xs text-muted-foreground">A/B test, {campaign.abTest.variants.length + 1} versions</span> : null}
              </TableCell>
              <TableCell><CampaignStatusBadge status={campaign.status} /></TableCell>
              <TableCell className="text-sm text-muted-foreground">{scheduleText(campaign)}</TableCell>
              <TableCell className="text-sm text-muted-foreground">{campaign.updatedAt ? formatWorkspaceDateTime(campaign.updatedAt) : "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

const DST_TEXT: Record<string, string> = {
  GAP_NEXT_VALID_MINUTE: "Clocks go forward: moved to the next valid minute.",
  AMBIGUOUS_FIRST: "Clocks go back: sends once, at the first of the repeated times.",
};

// UI audit 2026-12-16 (CA-09): calendar days and local times read as dates ("Sun, 14 Mar"), not ISO.
// The values are already local wall-clock times, so they are formatted as UTC to avoid shifting them.
const DAY_FORMAT = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });

export function calendarDayLabel(day: string) {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  const part = (type: Intl.DateTimeFormatPartTypes) => DAY_FORMAT.formatToParts(date).find((item) => item.type === type)?.value ?? "";
  return `${part("weekday")}, ${part("day")} ${part("month")}`;
}

function localLabel(local: string) {
  // "YYYY-MM-DDTHH:MM" → "Sun, 14 Mar, 03:00"
  return `${calendarDayLabel(local.slice(0, 10))}, ${local.slice(11, 16)}`;
}

/** Agenda-style calendar: one list per day (a real list, readable by keyboard and screen readers). */
export function CampaignCalendar({ entries, timeZone, truncated }: { entries: CalendarEntryView[]; timeZone: string; truncated: boolean }) {
  const days = new Map<string, CalendarEntryView[]>();
  for (const entry of entries) {
    const day = entry.workspaceLocalDateTime.slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), entry]);
  }
  return (
    <div className="space-y-4" data-campaign-calendar>
      <p className="text-sm text-muted-foreground">Times are in the workspace time zone ({timeZone}). Planned sends come from approved schedules; past ones show what happened.</p>
      {truncated ? <p role="status" className="text-sm text-status-warning-foreground">Only the first entries are shown. Choose a shorter period to see the rest.</p> : null}
      {[...days.entries()].map(([day, items]) => (
        <section key={day} aria-labelledby={`calendar-day-${day}`} className="rounded-xl border bg-card">
          <h3 id={`calendar-day-${day}`} className="border-b px-3 py-2 text-sm font-semibold"><time dateTime={day}>{calendarDayLabel(day)}</time></h3>
          <ul className="divide-y">
            {items.map((entry) => {
              const run = entry.runStatus ? RUN_STATUS_TEXT[entry.runStatus] ?? { label: entry.runStatus, tone: "neutral" as const } : null;
              return (
                <li key={`${entry.campaignId}:${entry.occurrenceKey}`} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-sm">
                  <div className="min-w-0 flex-1 basis-60">
                    <span className="font-mono tabular-nums">{entry.workspaceLocalDateTime.slice(11, 16)}</span>{" "}
                    <Link href={`${CAMPAIGNS_PATH}/${encodeURIComponent(entry.campaignId)}`} className="font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{entry.campaignName}</Link>
                    {entry.scheduleTimezone !== timeZone ? <span className="block text-xs text-muted-foreground">{localLabel(entry.scheduleLocalDateTime)} in {entry.scheduleTimezone}</span> : null}
                    {DST_TEXT[entry.dstAdjustment] ? <span className="block text-xs text-muted-foreground">{DST_TEXT[entry.dstAdjustment]}</span> : null}
                    {entry.quietHoursReleaseAt ? <span className="block text-xs text-muted-foreground">Quiet hours: starts at {formatWorkspaceDateTime(entry.quietHoursReleaseAt)}</span> : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone="neutral">{entry.kind === "RECURRING" ? "Recurring" : "One-time"}</Badge>
                    {run ? <Badge tone={run.tone}>{run.label}</Badge> : <Badge tone="info">Planned</Badge>}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
