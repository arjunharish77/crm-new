import { query } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getCallReportSettings } from "@/lib/server/call-report-settings";
import { getTenantTimeZone, normalizeTenantTimeZone } from "@/lib/server/date-format";
import { workingDayNumbers } from "@/lib/working-days";
import { NO_REPORT_FILTERS, scopedRecordsSql, type ReportFilters } from "@/lib/server/report-scope";
import { loadActivityTypes, type ActivityKind } from "@/lib/server/reports/activity-kinds";
import { addDays, daysBetween, startOfWorkspaceDay, workspaceDay } from "@/lib/server/reports/period";

// Owner decision Q2 (23 Dec 2026): a lead's first response is the first outgoing call, email,
// WhatsApp or meeting by a person, measured in working hours. A call attempt counts even if nobody
// answers. Automatic messages, voice bot calls, incoming calls, notes and dispositions don't, nor
// does a message that failed to send or a call or meeting that is only planned.
//
// Working hours are the lead owner's team's (Settings > Teams), else the workspace's hours for
// reports (Settings > Lead statuses), else none: then a lead is measured in clock hours. A lead
// without an owner uses the workspace's.

export const FIRST_RESPONSE_DEFINITION =
  "The first outgoing call, email, WhatsApp or meeting by a person. A call counts even if nobody answers. Automatic messages and voice bot calls don't count.";

export type FirstResponse = { at: Date | string; kind: "CALL" | "EMAIL" | "WHATSAPP" | "MEETING" };

type ReportUser = { id: string; tenantId: string | null; teamId?: string | null; role?: any; permissionTemplates?: any[] | null };

// Sent or logged by the system, not a person. Calls and meetings may also arrive through an
// integration that a person used (a phone system, an API), so those count for them.
const AUTOMATIC = ["AUTOMATION", "JOURNEY", "CAMPAIGN", "VOICE_BOT", "WEB_FORM", "ASSIGNMENT_RULE", "WEBSITE_TRACKING", "RETENTION", "SYSTEM", "AI_AGENT", "PORTAL"];
const AUTOMATIC_MESSAGE = [...AUTOMATIC, "API_KEY", "APP", "INBOUND_WEBHOOK", "MESSAGE_PROVIDER", "SCIM", "IMPORT"];

/**
 * `bounded`: for a few days' leads out of many (the morning brief). It looks up the calls, activities and
 * chats of those leads, from the day the oldest of them was added, instead of reading the whole workspace.
 * The answer is the same: a contact before a lead was added never counts (the last "where" below).
 */
export async function loadFirstResponses(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS, { bounded = false }: { bounded?: boolean } = {}): Promise<Map<string, FirstResponse>> {
  if (!user.tenantId) return new Map();
  const types = await loadActivityTypes(user.tenantId);
  const typeIds = (kind: ActivityKind) => [...types.values()].filter((type) => type.kind === kind).map((type) => type.id);
  const leads = await scopedRecordsSql(user, "lead", filters, `id, "createdAt"`);
  const values = [...leads.values];
  const bind = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };
  const tenant = bind(user.tenantId);
  const [calls, emails, whatsapps, meetings] = [bind(typeIds("CALL")), bind(typeIds("EMAIL")), bind(typeIds("WHATSAPP")), bind(typeIds("MEETING"))];
  const [automatic, automaticMessage] = [bind(AUTOMATIC), bind(AUTOMATIC_MESSAGE)];
  // An array instead of a join: an index can look its values up. Call logs keep the ids as uuid.
  const idsOf = (table: string, uuid = false) => `array(select id${uuid ? "::uuid" : ""} from ${table}${uuid ? ` where id ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'` : ""})`;
  const since = `(select min("createdAt") from scoped_leads)`;
  // Every step here reads a whole workspace, so nested loops never help. Without table statistics
  // (a new workspace, just after an import) PostgreSQL expects one lead, picks them, and rereads
  // every call for each lead: past 30 seconds on 1,000 leads and 4,000 calls.
  const rows = await withTransaction({ id: user.id, tenantId: user.tenantId, roleId: (user as { roleId?: string | null }).roleId ?? null }, async (tx) => {
    await tx.query("set local enable_nestloop = off");
    return query<{ leadId: string } & FirstResponse>(
    `with scoped_leads as (${leads.sql}),
     deals as (select deal.id, deal."leadId" from "Opportunity" deal join scoped_leads lead on lead.id = deal."leadId" where deal."tenantId" = ${tenant}${bounded ? ` and deal."leadId" = any(${idsOf("scoped_leads")})` : ""}),
     calls as (
       select coalesce(call."leadId"::text, deals."leadId") as "leadId", 'CALL' as kind, call."startedAt" as at
       from "TelephonyCallLog" call
       left join deals on deals.id = call."opportunityId"::text
       where call."tenantId"::text = ${tenant} and upper(call.direction) <> 'INBOUND' and call.metadata ->> 'voiceBotCallId' is null and lower(call.status) <> 'failed'
         ${bounded ? `and call."startedAt" >= ${since} and (call."leadId" = any(${idsOf("scoped_leads", true)}) or call."opportunityId" = any(${idsOf("deals", true)}))` : ""}
     ),
     acts as (
       select coalesce(a."leadId", deals."leadId") as "leadId", a.id, a."typeId", a.outcome, a.notes,
              -- A planned activity counts when it was done, and by whoever completed it.
              case when a."dueAt" is not null then a."completedAt" else a."createdAt" end as at,
              coalesce(case when a."dueAt" is not null then a."updatedSource" ->> 'kind' else a."createdSource" ->> 'kind' end, 'USER') as source
       from "Activity" a
       left join deals on deals.id = a."opportunityId"
       where a."tenantId" = ${tenant} and a."deletedAt" is null
         and a."typeId" = any(${calls}::text[] || ${emails}::text[] || ${whatsapps}::text[] || ${meetings}::text[])
         and ${bounded ? `(a."leadId" = any(${idsOf("scoped_leads")}) or a."opportunityId" = any(${idsOf("deals")}))` : `(a."leadId" in (select id from scoped_leads) or deals.id is not null)`}
     ),
     events as (
       select "leadId", kind, at from calls
       union all
       -- A phone-system call is counted from its call log above, which knows direction and bot.
       select "leadId", 'CALL', at from acts
       where "typeId" = any(${calls}::text[]) and source <> all(${automatic}::text[]) and coalesce(notes, '') !~* 'direction:\\s*in'
         -- "not in" reads the linked ids once, whatever the statistics say.
         and acts.id not in (select call."activityId"::text from "TelephonyCallLog" call where call."tenantId"::text = ${tenant} and call."activityId" is not null)
       union all
       select "leadId", 'MEETING', at from acts where "typeId" = any(${meetings}::text[]) and source <> all(${automatic}::text[])
       union all
       select "leadId", case when "typeId" = any(${emails}::text[]) then 'EMAIL' else 'WHATSAPP' end, at from acts
       where "typeId" = any(${emails}::text[] || ${whatsapps}::text[]) and source <> all(${automaticMessage}::text[])
         and upper(coalesce(outcome, '')) not in ('NOT_SENT', 'FAILED', 'BOUNCED')
         and coalesce(notes, '') !~ '(^|\\n)Sent by (automation|journey|campaign)(\\n|$)'
         and acts.id not in (select message."activityId" from "WhatsAppMessage" message where message."tenantId" = ${tenant} and message."activityId" is not null)
       union all
       select chat."leadId", 'WHATSAPP', message."occurredAt"
       from "WhatsAppMessage" message join "WhatsAppConversation" chat on chat."tenantId" = message."tenantId" and chat.id = message."conversationId"
       where message."tenantId" = ${tenant} and message.direction = 'OUT' and message.source = 'USER' and message.status <> 'FAILED'
         ${bounded ? `and message."occurredAt" >= ${since} and chat."leadId" = any(${idsOf("scoped_leads")})` : ""}
     )
     select distinct on (events."leadId") events."leadId", events.kind, events.at
     from events join scoped_leads lead on lead.id = events."leadId"
     where events.at >= lead."createdAt"
     order by events."leadId", events.at`,
    values,
    tx,
    );
  });
  return new Map(rows.map((row) => [row.leadId, { at: row.at, kind: row.kind }]));
}

// --- Working hours -----------------------------------------------------------------------------

export type WorkingHours = { days: number[]; startMinutes: number; endMinutes: number; timeZone: string };

// The same setting and meaning as lead distribution: no days chosen means every day, and an end
// before the start runs past midnight. Null when no hours are set.
export function parseWorkingHours(value: unknown, timeZone: string | null | undefined): WorkingHours | null {
  const config = value && typeof value === "object" ? (value as { days?: unknown; start?: unknown; end?: unknown }) : null;
  const minutes = (time: unknown) => (typeof time === "string" && /^\d{2}:\d{2}$/.test(time) ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) : null);
  const start = minutes(config?.start);
  const end = minutes(config?.end);
  if (start === null || end === null || start === end) return null;
  return { days: workingDayNumbers(config?.days), startMinutes: start, endMinutes: end, timeZone: normalizeTenantTimeZone(timeZone) };
}

// Minutes between two moments, counting only working time when hours are given.
export function createResponseClock() {
  const windows = new Map<string, [number, number] | null>();
  const windowOn = (day: string, hours: WorkingHours): [number, number] | null => {
    const key = `${hours.timeZone}|${hours.startMinutes}|${hours.endMinutes}|${hours.days.join()}|${day}`;
    let window = windows.get(key);
    if (window === undefined) {
      const works = hours.days.length === 0 || hours.days.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
      const endDay = hours.endMinutes > hours.startMinutes ? day : addDays(day, 1);
      const at = (on: string, minutes: number) => startOfWorkspaceDay(on, hours.timeZone, Math.floor(minutes / 60), minutes % 60).getTime();
      window = works ? [at(day, hours.startMinutes), at(endDay, hours.endMinutes)] : null;
      windows.set(key, window);
    }
    return window;
  };
  return (from: Date | string, to: Date | string, hours: WorkingHours | null): number => {
    const [start, end] = [new Date(from).getTime(), new Date(to).getTime()];
    if (!(end > start)) return 0;
    if (!hours) return (end - start) / 60_000;
    let total = 0;
    const add = (day: string) => {
      const window = windowOn(day, hours);
      if (window) total += Math.max(0, Math.min(end, window[1]) - Math.max(start, window[0]));
    };
    const first = workspaceDay(start, hours.timeZone);
    const last = workspaceDay(end, hours.timeZone);
    const whole = daysBetween(first, last) - 2; // days strictly inside the wait, each worked in full
    // From the day before, for a window that runs past midnight.
    if (whole <= 0) for (let day = addDays(first, -1); day <= last; day = addDays(day, 1)) add(day);
    else {
      for (const day of [addDays(first, -1), first, addDays(last, -1), last]) add(day);
      const length = (hours.endMinutes - hours.startMinutes + 1440) % 1440;
      const from = new Date(`${addDays(first, 1)}T00:00:00Z`).getUTCDay();
      let worked = Math.floor(whole / 7) * (new Set(hours.days).size || 7);
      for (let offset = 0; offset < whole % 7; offset += 1) if (hours.days.length === 0 || hours.days.includes((from + offset) % 7)) worked += 1;
      total += worked * length * 60_000;
    }
    return total / 60_000;
  };
}

/** People whose team has hours. The workspace's hours, for everyone else and leads without an owner,
 *  come along with it, so a caller can't leave them out. */
export type WorkingHoursByUser = Map<string, WorkingHours> & { workspace?: WorkingHours | null };

// The one place that decides whose hours apply. Reports only: assigning leads reads a team's own
// hours (distribution-engine.ts) and never the workspace's hours for reports.
export async function loadWorkingHoursByUser(tenantId: string | null, users: Array<{ id: string; teamId?: string | null }>): Promise<WorkingHoursByUser> {
  if (!tenantId) return new Map();
  const [teams, workspace] = await Promise.all([
    users.some((user) => user.teamId) ? query<{ id: string; workingHours: unknown; timezone: string | null }>(
      `select id::text as id, "workingHours", timezone from "Team" where "tenantId" = $1 and "workingHours" is not null`,
      [tenantId],
    ) : [],
    getCallReportSettings(tenantId).then(async ({ workingHours }) => (workingHours ? parseWorkingHours(workingHours, await getTenantTimeZone(tenantId)) : null)),
  ]);
  const byTeam = new Map(teams.map((team) => [team.id, parseWorkingHours(team.workingHours, team.timezone)]));
  const result = new Map<string, WorkingHours>();
  for (const user of users) {
    const hours = user.teamId ? byTeam.get(user.teamId) : null;
    if (hours) result.set(user.id, hours);
  }
  return Object.assign(result, { workspace });
}

// --- When a response is late ------------------------------------------------------------------

// Each workspace sets its own limit (owner decision, 23 Dec 2026; Settings > Lead statuses), two
// working hours to start with. Every report, widget, export and email asks here, so they agree.
// A caller can still pass its own hours for one run.
export async function firstResponseLimitMinutes(tenantId: string | null | undefined, overrideHours?: number | null): Promise<number> {
  if (typeof overrideHours === "number" && Number.isFinite(overrideHours) && overrideHours > 0) return overrideHours * 60;
  return (await getCallReportSettings(tenantId)).firstResponseMinutes;
}

/** Exactly on the limit is in time. */
export const isLateResponse = (minutes: number, limitMinutes: number) => minutes > limitMinutes;

export type FirstResponseBasis = "WORKING_HOURS" | "CLOCK_HOURS" | "MIXED";
/** `workspaceHours`: some of the leads were measured in the workspace's hours for reports. */
export type FirstResponseInfo = { basis: FirstResponseBasis; workspaceHours: boolean; definition: string };

export type FirstResponseData = { responses: Map<string, FirstResponse>; hoursByUser: WorkingHoursByUser };
export const NO_FIRST_RESPONSES: FirstResponseData = { responses: new Map(), hoursByUser: new Map() };

export type LeadWait = { responded: boolean; minutes: number }; // minutes until the response, or so far

// How long each lead waited (or has been waiting) and which hours that was measured in.
export function measureFirstResponses(
  leads: Array<{ id: string; ownerId?: string | null; createdAt: Date | string }>,
  data: FirstResponseData,
  now: Date,
): { waits: Map<string, LeadWait>; info: FirstResponseInfo } {
  const minutesBetween = createResponseClock();
  const waits = new Map<string, LeadWait>();
  const workspace = data.hoursByUser.workspace ?? null;
  let [byTeam, byWorkspace, clock] = [0, 0, 0];
  for (const lead of leads) {
    const team = lead.ownerId ? data.hoursByUser.get(lead.ownerId) : undefined;
    const hours = team ?? workspace;
    if (team) byTeam += 1;
    else if (hours) byWorkspace += 1;
    else clock += 1;
    const response = data.responses.get(lead.id);
    waits.set(lead.id, { responded: !!response, minutes: minutesBetween(lead.createdAt, response?.at ?? now, hours) });
  }
  // With no leads to measure, it is the hours the next one would be measured in.
  const working = byTeam + byWorkspace || (clock === 0 && (workspace || data.hoursByUser.size) ? 1 : 0);
  const basis: FirstResponseBasis = working === 0 ? "CLOCK_HOURS" : clock === 0 ? "WORKING_HOURS" : "MIXED";
  return { waits, info: { basis, workspaceHours: byWorkspace > 0, definition: FIRST_RESPONSE_DEFINITION } };
}
