import { query, type Queryable } from "@/lib/db/query";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { getTenantTimeZone, zonedWallClockParts } from "@/lib/server/date-format";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { resolveRelativeDateRange } from "@/lib/query-filters";

// Settings > Calling > Agent capacity: each person's working hours, most calls a day and most open
// tasks at once. Owner decision (27 Dec 2026): they count only when the CRM itself chooses a person
// (assignment rules, task queues' auto-assign, case queues, incoming calls, a voice bot's hand-over). Calls and
// assignments people make by hand never stop, and when nobody is free the limits are ignored, so
// nothing stays without a person that had one before.

type WorkingHours = { enabled?: boolean; start?: string; end?: string };
export type AgentLoad = {
  workingHours?: WorkingHours | null;
  dailyCallCap?: number | null;
  maxSimultaneousAssignments?: number | null;
  callsToday: number;
  openTasks: number;
};
export type AgentLimitReason = "Outside working hours" | "Reached most calls a day" | "Reached most open tasks at once";

// Working hours are the workspace's local hours (the container's clock is UTC).
function parseTimeOfDay(value: unknown, fallback: string) {
  const [hoursRaw, minutesRaw] = String(value || fallback).split(":");
  return { hours: Math.max(0, Math.min(23, Number(hoursRaw || 0))), minutes: Math.max(0, Math.min(59, Number(minutesRaw || 0))) };
}

export function isWithinWorkingHours(now: Date, workingHours: WorkingHours | null | undefined, timeZone: string) {
  if (!workingHours?.enabled) return true; // no configured hours -- treat as always available
  const start = parseTimeOfDay(workingHours.start, "09:00");
  const end = parseTimeOfDay(workingHours.end, "18:00");
  const parts = zonedWallClockParts(now, timeZone);
  const minutesNow = parts.hour * 60 + parts.minute;
  const startMinutes = start.hours * 60 + start.minutes;
  const endMinutes = end.hours * 60 + end.minutes;
  const crossesMidnight = startMinutes > endMinutes;
  return crossesMidnight ? minutesNow >= startMinutes || minutesNow < endMinutes : minutesNow >= startMinutes && minutesNow < endMinutes;
}

const reached = (count: number, most: number | null | undefined) => most != null && count >= most;

/** The one rule: why the CRM shouldn't choose this person now, or null. Empty settings are no limit. */
export function agentLimitReason(load: AgentLoad | undefined, now: Date, timeZone: string): AgentLimitReason | null {
  if (!load) return null;
  if (!isWithinWorkingHours(now, load.workingHours, timeZone)) return "Outside working hours";
  if (reached(load.callsToday, load.dailyCallCap)) return "Reached most calls a day";
  if (reached(load.openTasks, load.maxSimultaneousAssignments)) return "Reached most open tasks at once";
  return null;
}

export type AgentLimits = {
  reasonFor(userId: string | null | undefined): AgentLimitReason | null;
  /** The people the CRM may choose now; everyone when nobody is free. */
  free<T>(people: T[], idOf: (person: T) => string | null | undefined): T[];
  /** A task was just given to this person, so the next choice counts it. */
  addOpenTask(userId: string): void;
};

export function agentLimitsFrom(loads: ReadonlyMap<string, AgentLoad>, now: Date, timeZone: string): AgentLimits {
  const reasonFor = (userId: string | null | undefined) => (userId ? agentLimitReason(loads.get(userId), now, timeZone) : null);
  return {
    reasonFor,
    free(people, idOf) {
      const free = people.filter((person) => !reasonFor(idOf(person)));
      return free.length ? free : people;
    },
    addOpenTask(userId) {
      const load = loads.get(userId);
      if (load) load.openTasks += 1;
    },
  };
}

/**
 * The limits of these people. Most workspaces set none, and then this is one small read. The settings
 * belong to Telephony: with that module off nobody could change them, so they don't count.
 */
export async function loadAgentLimits(tenantId: string, userIds: string[], client?: Queryable, now = new Date()): Promise<AgentLimits> {
  // Phone webhooks and the bot service have no signed-in person, so no workspace on the context yet.
  const ambient = getTenantContext();
  if (!client && ambient?.tenantId !== tenantId) {
    return runWithTenantContext({ tenantId, userId: null, roleId: null, requestId: ambient?.requestId ?? null }, () => readAgentLimits(tenantId, userIds, undefined, now));
  }
  return readAgentLimits(tenantId, userIds, client, now);
}

async function readAgentLimits(tenantId: string, userIds: string[], client: Queryable | undefined, now: Date): Promise<AgentLimits> {
  const none = agentLimitsFrom(new Map(), now, "UTC");
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return none;
  const rows = await query<{ userId: string } & Omit<AgentLoad, "callsToday" | "openTasks">>(
    `select "userId", "workingHours", "dailyCallCap", "maxSimultaneousAssignments" from "AgentAvailability"
     where "tenantId" = $1 and "userId" = any($2::text[])
       and ("workingHours" ->> 'enabled' = 'true' or "dailyCallCap" is not null or "maxSimultaneousAssignments" is not null)`,
    [tenantId, ids],
    client,
  );
  if (!rows?.length || !(await isModuleEnabledForTenant(tenantId, "TELEPHONY", client))) return none;

  const timeZone = await getTenantTimeZone(tenantId, client);
  // One after another: a transaction's connection takes one query at a time.
  const withCallCap = rows.filter((row) => row.dailyCallCap != null).map((row) => row.userId);
  const withTaskCap = rows.filter((row) => row.maxSimultaneousAssignments != null).map((row) => row.userId);
  const calls = withCallCap.length
    ? await query<{ userId: string; count: number }>(
        `select "agentId" as "userId", count(*)::int as count from "TelephonyCallLog"
         where "tenantId" = $1 and "agentId" = any($2::text[]) and "startedAt" >= $3 group by "agentId"`,
        [tenantId, withCallCap, resolveRelativeDateRange("@today", timeZone, now)!.start],
        client,
      )
    : [];
  const tasks = withTaskCap.length
    ? await query<{ userId: string; count: number }>(
        `select "ownerId" as "userId", count(*)::int as count from "Task"
         where "tenantId" = $1 and "ownerId" = any($2::text[]) and status in ('OPEN', 'IN_PROGRESS') group by "ownerId"`,
        [tenantId, withTaskCap],
        client,
      )
    : [];
  const callsBy = new Map(calls.map((row) => [row.userId, Number(row.count)]));
  const tasksBy = new Map(tasks.map((row) => [row.userId, Number(row.count)]));
  return agentLimitsFrom(
    new Map(rows.map((row) => [row.userId, { ...row, callsToday: callsBy.get(row.userId) ?? 0, openTasks: tasksBy.get(row.userId) ?? 0 }])),
    now,
    timeZone,
  );
}
