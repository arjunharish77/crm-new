import type { BookingKind } from "@/lib/booking/settings";
import { readDaysOff } from "@/lib/booking/settings";
import { freeStarts, freeTimes, type Busy, type Host, type Slot, type TimesInput } from "@/lib/booking/times";
import { query, queryOne, type Queryable } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { oneAtATime as interviewsWait } from "@/lib/server/portals/interviews";
import { inTeamsSql } from "@/lib/server/team-lists";
import { CAN_HOST, PERSON_NAME, pageOfPerson, type PageRow } from "./pages";
import { keptStarts } from "./times-kept";

// Which times a page has, read from the database: who can hold them, their hours, and what they are booked for.

export type HostRow = Host & { name: string; meetingUrl: string | null };
/** The people of a page who can take this kind now. A meeting needs somebody's link. */
export async function hostsOf(page: Pick<PageRow, "tenantId" | "userId" | "teamId">, kind: BookingKind, client?: Queryable): Promise<HostRow[]> {
  return hostRows(page.tenantId, page.teamId ? inTeamsSql("u", "$1", "array[$2::text]") : "u.id = $2", page.teamId ?? page.userId ?? "", kind, client);
}
async function hostRows(tenantId: string, which: string, value: string, kind: BookingKind, client?: Queryable): Promise<HostRow[]> {
  const rows = await query<{ userId: string; name: string; hours: unknown; daysOff: unknown; meetingUrl: string | null }>(
    `select u.id as "userId", ${PERSON_NAME} as name, a."workingHours" as hours, h."daysOff", h."meetingUrl" from "User" u
       left join "AgentAvailability" a on a."tenantId" = $1 and a."userId" = u.id left join "BookingHost" h on h."tenantId" = $1 and h."userId" = u.id
      where u."tenantId" = $1 and ${CAN_HOST} and ${which} order by 2, 1 limit 1000`, [tenantId, value], client);
  return rows.filter((row) => kind === "PHONE" || row.meetingUrl).map((row) => ({ ...row, daysOff: readDaysOff(row.daysOff) }));
}
/** What these people are booked for: here, and for interviews of the portals. `but`: the one that is being moved. */
async function busyOf(tenantId: string, userIds: string[], but: string | null, client?: Queryable): Promise<Busy[]> {
  const rows = userIds.length ? await query<{ userId: string; startsAt: Date; endsAt: Date; isBooking: boolean }>(
    `select "userId", "startsAt", "endsAt", true as "isBooking" from "Booking" where "tenantId" = $1 and "userId" = any($2::text[]) and status <> 'CANCELLED' and "endsAt" > now() - interval '2 days' and id is distinct from $3
     union all
     select "interviewerId", "startsAt", "endsAt", false from "PortalInterview" where "tenantId" = $1 and "interviewerId" = any($2::text[]) and status = 'BOOKED' and not "isTest" and "endsAt" > now() - interval '1 day'`, [tenantId, userIds, but], client) : [];
  return rows.map((row) => ({ ...row, startsAt: +row.startsAt, endsAt: +row.endsAt }));
}

export type Times = { slots: Slot[]; hosts: HostRow[]; busy: Busy[]; minutes: number; zone: string };
type Options = { prefer?: string | null; but?: string | null; minutes?: number; noticeMinutes?: number; now?: number; client?: Queryable };
/** What has to be looked through: the times of whoever comes first, when there is such a person, and those of everybody. */
async function searches(page: PageRow, kind: BookingKind, options: Options) {
  const { tenantId } = page, { client, prefer } = options, now = options.now ?? Date.now(), minutes = options.minutes ?? page.settings.kinds[kind].minutes;
  const zone = await getTenantTimeZone(tenantId, client), team = page.teamId ? (await queryOne<{ hours: unknown }>(`select "workingHours" as hours from "Team" where "tenantId" = $1 and id::text = $2`, [tenantId, page.teamId], client))?.hours : null;
  const all = await hostsOf(page, kind, client), rules = { ...page.settings, noticeMinutes: options.noticeMinutes ?? page.settings.noticeMinutes };
  const search = async (hosts: HostRow[], hours: unknown) => {
    const busy = await busyOf(tenantId, hosts.map((host) => host.userId), options.but ?? null, client);
    return { hosts, busy, minutes, zone, input: { hosts, team: hours, busy, now, zone, minutes, rules } satisfies TimesInput };
  };
  const first = async () => {
    if (!prefer || !page.teamId) return null;
    const isHere = all.some((host) => host.userId === prefer), own = isHere ? null : await pageOfPerson(tenantId, prefer, client);
    const hosts = isHere ? all.filter((host) => host.userId === prefer) : own?.settings.kinds[kind].on ? await hostRows(tenantId, "u.id = $2", prefer, kind, client) : [];
    return hosts.length ? search(hosts, isHere ? team : null) : null;
  };
  return { first, everybody: () => search(all, team) };
}
/**
 * The free times of a page, and who has them. `prefer`: whose times come first (the owner of a lead the CRM knows, or
 * whoever has the booking already) when they are on the page or have a page of their own; everybody's when they have
 * none. `only`: just this time, for whoever is about to book it.
 */
export async function timesOf(page: PageRow, kind: BookingKind, options: Options & { only?: number } = {}): Promise<Times> {
  const { only } = options, { first, everybody } = await searches(page, kind, options), before = await first();
  // On leave, or booked for days on end: better a colleague than nobody. Only a look at all their times can say so.
  const slots = before ? freeTimes(before.input) : [];
  if (before && slots.length) { const { input: _, ...found } = before; return { ...found, slots: only === undefined ? slots : slots.filter((slot) => slot.startsAt === only) }; }
  const { input, ...found } = await everybody();
  return { ...found, slots: freeTimes({ ...input, only }) };
}
/** The same for the public page, which only gets to know when. The times of a whole page are kept for a few seconds. */
export async function startsOf(page: PageRow, kind: BookingKind, prefer: string | null | undefined): Promise<number[]> {
  const before = prefer ? await (await searches(page, kind, { prefer })).first() : null, starts = before ? freeStarts(before.input) : [];
  if (starts.length) return starts;
  const earliest = Date.now() + page.settings.noticeMinutes * 60_000;
  return (await keptStarts(page, kind, async () => freeStarts((await (await searches(page, kind, {})).everybody()).input))).filter((at) => at >= earliest);
}

/** One booking at a time in a workspace, and no portal interview while its times are looked at. Always in this order. */
export async function oneAtATime(tx: Queryable, tenantId: string) {
  await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`bookings:${tenantId}`], tx);
  await interviewsWait(tx, tenantId);
}
/** Whether this person has something at that time. Only under `oneAtATime`. */
export async function isTaken(tx: Queryable, tenantId: string, time: { userId: string; startsAt: Date; endsAt: Date }, but: string | null): Promise<boolean> {
  return !!(await queryOne(
    `select 1 as there from "Booking" where "tenantId" = $1 and status = 'BOOKED' and "userId" = $2 and "startsAt" < $4 and "endsAt" > $3 and id is distinct from $5
     union all select 1 from "PortalInterview" where "tenantId" = $1 and status = 'BOOKED' and not "isTest" and "interviewerId" = $2 and "startsAt" < $4 and "endsAt" > $3 limit 1`, [tenantId, time.userId, time.startsAt, time.endsAt, but], tx));
}
