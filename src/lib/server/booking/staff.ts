import { z } from "zod";
import { BOOKING_KINDS, type BookingKind, type BookingStatus } from "@/lib/booking/settings";
import { pickHost, type Slot } from "@/lib/booking/times";
import { query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { bookedCallOver } from "@/lib/server/first-call/signals";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { canOpenLinked, openRecordIds } from "@/lib/server/open-links";
import { HIDDEN_NAME, hiddenContactFields, hideContactsInText } from "@/lib/server/record-privacy";
import { reportingLineSql, usesHierarchy } from "@/lib/server/record-scope";
import { inTeamsSql } from "@/lib/server/team-lists";
import { afterCancel, afterTime, bookingById, endBooking, insertBooking, lockBooking, moveBooking, pageOfBooking, type BookingRow } from "./book";
import { BookingError, bookingInputError, gone, taken } from "./errors";
import { activePages, isBookingAdmin, offersOf, pageById, PERSON_NAME, type BookingUser, type PageRow } from "./pages";
import { oneAtATime, timesOf } from "./slots";
import { lengthOf } from "./visitor";

// Bookings for the people of the workspace. Everybody sees their own, a manager those of the people below them, an admin
// all. A lead somebody can't open: its name, and its number where their role shows numbers.

const id = z.string().min(1).max(64);
const checked = <T>(schema: z.ZodType<T>, raw: unknown): T => { const result = schema.safeParse(raw); if (!result.success) throw bookingInputError(result.error, "Check the marked boxes."); return result.data; };
const isPartner = (user: BookingUser) => !!(user.role as { permissions?: { isPartnerRole?: boolean } } | null | undefined)?.permissions?.isPartnerRole;
export async function assertStaff(user: BookingUser): Promise<string> {
  await assertTenantModule(user, "TELEPHONY");
  if (isPartner(user)) throw new Error("FORBIDDEN");
  return user.tenantId;
}
/** Whose bookings this person sees. `$1` is the workspace and `$2` the person. */
const scopeOf = (user: BookingUser) => (isBookingAdmin(user) ? "$2::text is not null" : `(b."userId" = $2${usesHierarchy(user as never) ? ` or b."userId" in ${reportingLineSql(2, 1)}` : ""})`);

export type StaffBooking = {
  id: string; kind: BookingKind; startsAt: Date; endsAt: Date; status: BookingStatus; meetingUrl: string | null; note: string | null; bookedBy: "VISITOR" | "STAFF"; endedBy: BookingRow["endedBy"]; timeZone: string; page: string | null;
  person: { name: string; /** Whether they get our emails. */ hasEmail: boolean; email: string | null; phone: string | null; phoneHidden: boolean }; leadId: string | null; opportunityId: string | null; host: { id: string; name: string; hasLeft: boolean };
};
const WHEN = { COMING: `b.status = 'BOOKED' and b."endsAt" >= now()`, OPEN: `b.status = 'BOOKED' and b."endsAt" < now()`, PAST: `b.status in ('DONE', 'MISSED')`, CANCELLED: `b.status = 'CANCELLED'` } as const;
export type BookingWhen = keyof typeof WHEN;
const PAGE = 50;
const SELECT = `select b.*, p.name as "pageName", ${PERSON_NAME} as "hostName", (u.status <> 'ACTIVE' or u."deletedAt" is not null) as "hasLeft"`, FROM = `from "Booking" b join "User" u on u."tenantId" = $1 and u.id = b."userId" left join "BookingPage" p on p."tenantId" = $1 and p.id = b."pageId"`;
type Joined = BookingRow & { pageName: string | null; hostName: string; hasLeft: boolean };

async function shown(user: BookingUser, rows: Joined[]): Promise<StaffBooking[]> {
  const [leads, opportunities] = await Promise.all([openRecordIds(user as never, "LEAD", rows.map((row) => row.leadId)), openRecordIds(user as never, "OPPORTUNITY", rows.map((row) => row.opportunityId))]), hidden = hiddenContactFields(user as never);
  return rows.map((row) => {
    const canOpen = !!row.leadId && leads.has(row.leadId);
    return {
      id: row.id, kind: row.kind, startsAt: row.startsAt, endsAt: row.endsAt, status: row.status, meetingUrl: row.meetingUrl, note: hideContactsInText(user as never, row.note), bookedBy: row.bookedBy, endedBy: row.endedBy, timeZone: row.timeZone, page: row.pageName,
      person: { name: hidden.name ? HIDDEN_NAME : hideContactsInText(user as never, row.name), hasEmail: !!row.email, email: canOpen && !hidden.email ? row.email : null, phone: hidden.phone ? null : row.phone, phoneHidden: hidden.phone && !!row.phone },
      leadId: canOpen ? row.leadId : null, opportunityId: row.opportunityId && opportunities.has(row.opportunityId) ? row.opportunityId : null, host: { id: row.userId, name: row.hostName, hasLeft: row.hasLeft },
    };
  });
}

export async function listBookings(user: BookingUser, params: URLSearchParams) {
  const tenantId = await assertStaff(user), values: unknown[] = [tenantId, user.id], where = [`b."tenantId" = $1`, scopeOf(user)];
  const people = query<{ id: string; name: string }>(`select distinct u.id, ${PERSON_NAME} as name ${FROM} where ${where.join(" and ")} order by 2 limit 500`, [...values]);
  const teams = isBookingAdmin(user) || usesHierarchy(user as never) ? query<{ id: string; name: string }>(`select t.id::text as id, t.name from "Team" t where t."tenantId" = $1 and t."isActive" and exists (select 1 ${FROM} where ${where.join(" and ")} and ${inTeamsSql("u", "$1", "array[t.id::text]")}) order by 2 limit 500`, [...values]) : Promise.resolve([]);
  const add = (sql: (at: string) => string, value: unknown) => { values.push(value); where.push(sql(`$${values.length}`)); };
  if (params.get("userId")) add((at) => `b."userId" = ${at}`, params.get("userId"));
  if (params.get("teamId")) add((at) => inTeamsSql("u", "$1", `array[${at}::text]`), params.get("teamId"));
  const base = where.join(" and "), when = (Object.keys(WHEN) as BookingWhen[]).find((key) => key === params.get("when")) ?? "COMING", page = Math.max(1, Math.min(10_000, Math.floor(Number(params.get("page"))) || 1));
  const [rows, counts, who, where_, zone] = await Promise.all([
    query<Joined>(`${SELECT} ${FROM} where ${base} and ${WHEN[when]} order by b."startsAt" ${when === "COMING" || when === "OPEN" ? "" : "desc"}, b.id limit ${PAGE} offset ${(page - 1) * PAGE}`, values),
    queryOne<Record<BookingWhen, number>>(`select ${Object.entries(WHEN).map(([key, sql]) => `count(*) filter (where ${sql})::int as "${key}"`).join(", ")} ${FROM} where ${base}`, values),
    people, teams, getTenantTimeZone(tenantId),
  ]);
  return { bookings: await shown(user, rows), counts: counts!, total: counts![when], page, pageSize: PAGE, people: who, teams: where_, zone, me: user.id };
}

/** One this person may change. */
async function ownBooking(user: BookingUser, bookingId: string, tx?: Queryable): Promise<BookingRow> {
  const tenantId = tx ? user.tenantId : await assertStaff(user), found = await queryOne<{ id: string }>(`select b.id from "Booking" b where b."tenantId" = $1 and b.id = $3 and ${scopeOf(user)}`, [tenantId, user.id, bookingId], tx);
  const row = found ? await bookingById(tenantId, bookingId, tx) : null;
  if (!row) throw gone();
  return row;
}

type LeadBasics = { id: string; name: string | null; email: string | null; phone: string | null; ownerId: string | null };
async function openLead(user: BookingUser, leadId: string, tx?: Queryable): Promise<LeadBasics> {
  if (!(await canOpenLinked(user as never, "LEAD", leadId))) throw new BookingError("You can't open this lead.", 404);
  const lead = await queryOne<LeadBasics>(`select id, name, email, phone, "ownerId" from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null and "mergedIntoId" is null`, [user.tenantId, leadId], tx);
  if (!lead) throw new BookingError("This lead isn't there any more.", 404);
  return lead;
}
/** For "Book for them": the pages that are on, which one fits, and what is booked already. */
export async function bookingChoices(user: BookingUser, leadId: string) {
  const tenantId = await assertStaff(user), lead = await openLead(user, leadId);
  const [pages, coming, zone] = await Promise.all([activePages(tenantId), query<Joined>(`${SELECT} ${FROM} where b."tenantId" = $1 and b."leadId" = $2 and b.status = 'BOOKED' and b."endsAt" > now() order by b."startsAt" limit 20`, [tenantId, leadId]), getTenantTimeZone(tenantId)]);
  const of = (userId: string | null) => pages.find((page) => page.userId === userId && userId), fits = of(lead.ownerId) ?? of(user.id) ?? pages.find((page) => page.kind === "TEAM") ?? pages[0];
  return { pages: pages.map((page) => ({ id: page.id, name: page.name, kind: page.kind, offers: offersOf(page) })), pageId: fits?.id ?? null, hasPhone: !!lead.phone, hasEmail: !!lead.email, coming: await shown(user, coming), zone, ownerId: lead.ownerId };
}

export type StaffTimes = { slots: Slot[]; people: Array<{ id: string; name: string }>; minutes: number; zone: string; userId: string | null };
/** Staff may take a time that is nearer than visitors can. */
const asStaff = { noticeMinutes: 0 } as const;
const timesInput = z.object({ pageId: id.optional(), kind: z.enum(BOOKING_KINDS).optional(), bookingId: id.optional() });
export async function staffTimes(user: BookingUser, params: URLSearchParams): Promise<StaffTimes> {
  const tenantId = await assertStaff(user), input = checked(timesInput, Object.fromEntries([...params].filter(([key]) => ["pageId", "kind", "bookingId"].includes(key))));
  const row = input.bookingId ? await ownBooking(user, input.bookingId) : null, page = row ? await pageOfBooking(row) : await openPageForStaff(tenantId, input.pageId), kind = row?.kind ?? input.kind;
  if (!kind) throw new BookingError("Choose a phone call or a meeting.");
  const times = await timesOf(page, kind, { ...asStaff, but: row?.id, ...(row ? { minutes: lengthOf(row) } : {}) });
  return { slots: times.slots, people: times.hosts.map((host) => ({ id: host.userId, name: host.name })), minutes: times.minutes, zone: times.zone, userId: row?.userId ?? null };
}
async function openPageForStaff(tenantId: string, pageId: string | undefined, tx?: Queryable): Promise<PageRow> {
  const page = pageId ? await pageById(tenantId, pageId, tx) : null;
  if (!page?.isActive) throw new BookingError("This booking page isn't on. Choose another one.", 400, { fields: { pageId: "Choose another page" } });
  return page;
}

const startsAt = z.iso.datetime({ offset: true, error: "Choose a time" }).transform((value) => Date.parse(value));
const bookInput = z.strictObject({ leadId: id, opportunityId: id.nullish(), pageId: id, kind: z.enum(BOOKING_KINDS), startsAt, userId: id.nullish(), note: z.string().trim().max(1000).optional() });
function hostAt(times: { slots: Slot[]; busy: Parameters<typeof pickHost>[1] }, at: number, userId: string | null | undefined, prefer: string | null): string {
  const slot = times.slots.find((entry) => entry.startsAt === at);
  if (!slot || (userId && !slot.userIds.includes(userId))) throw taken();
  return userId ?? (prefer && slot.userIds.includes(prefer) ? prefer : pickHost(slot.userIds, times.busy, Date.now())!);
}
export async function bookForLead(user: BookingUser, raw: unknown): Promise<{ id: string }> {
  const tenantId = await assertStaff(user), input = checked(bookInput, raw), lead = await openLead(user, input.leadId);
  if (input.kind === "PHONE" && !lead.phone) throw new BookingError("This lead has no phone number. Add one first, or book an online meeting.");
  if (input.opportunityId && !(await canOpenLinked(user as never, "OPPORTUNITY", input.opportunityId))) throw new BookingError("You can't open this opportunity.", 404);
  const row = await withTransaction(user as never, async (tx) => {
    await oneAtATime(tx, tenantId);
    const page = await openPageForStaff(tenantId, input.pageId, tx), opportunity = input.opportunityId ? await queryOne<{ id: string }>(`select id from "Opportunity" where "tenantId" = $1 and id = $2 and "leadId" = $3 and "deletedAt" is null`, [tenantId, input.opportunityId, lead.id], tx) : null;
    if (!page.settings.kinds[input.kind].on) throw new BookingError("This page doesn't offer that.", 400, { fields: { kind: "Choose the other one" } });
    const times = await timesOf(page, input.kind, { ...asStaff, only: input.startsAt, client: tx }), userId = hostAt(times, input.startsAt, input.userId, lead.ownerId);
    return insertBooking(tx, user as never, {
      page, userId, leadId: lead.id, opportunityId: opportunity?.id ?? null, kind: input.kind, startsAt: new Date(input.startsAt), minutes: times.minutes, meetingUrl: times.hosts.find((host) => host.userId === userId)?.meetingUrl ?? null,
      name: lead.name?.trim() || "No name", email: lead.email?.trim().slice(0, 254) || null, phone: lead.phone?.trim().slice(0, 40) || null, timeZone: times.zone, note: input.note || null, by: "STAFF",
    });
  });
  await afterTime(row, null, "STAFF", user.id);
  return { id: row.id };
}

const changeInput = z.discriminatedUnion("do", [z.strictObject({ do: z.literal("DONE") }), z.strictObject({ do: z.literal("MISSED") }), z.strictObject({ do: z.literal("CANCEL") }), z.strictObject({ do: z.literal("MOVE"), startsAt, userId: id.nullish() })]);
export async function changeBooking(user: BookingUser, bookingId: string, raw: unknown): Promise<void> {
  const input = checked(changeInput, raw), { tenantId } = await ownBooking(user, bookingId);
  const done = await withTransaction(user as never, async (tx) => {
    const row = await lockBooking(tx, tenantId, bookingId);
    // Moved to somebody else meanwhile: not theirs any more.
    if (!row) throw gone();
    await ownBooking(user, bookingId, tx);
    if (input.do === "DONE" || input.do === "MISSED") {
      if (row.status === input.do) return null;
      if (row.status === "CANCELLED") throw new BookingError("This booking was cancelled.", 409);
      if (+row.startsAt > Date.now()) throw new BookingError("This is still ahead. Cancel it when it doesn't take place.", 409);
      await endBooking(tx, user as never, row, input.do, "STAFF");
      return null;
    }
    if (input.do === "CANCEL" && row.status === "CANCELLED") return null;
    if (row.status !== "BOOKED") throw new BookingError("This booking has ended. Reload the page.", 409);
    if (input.do === "CANCEL") {
      if (+row.endsAt < Date.now()) throw new BookingError("Its time is over. Say whether it took place.", 409);
      await endBooking(tx, user as never, row, "CANCELLED", "STAFF");
      return { row, before: null };
    }
    const page = await pageOfBooking(row, tx), times = await timesOf(page, row.kind, { ...asStaff, but: row.id, minutes: lengthOf(row), only: input.startsAt, client: tx }), userId = hostAt(times, input.startsAt, input.userId, row.userId);
    if (+row.startsAt === input.startsAt && row.userId === userId) return null;
    return { row: await moveBooking(tx, user as never, row, { userId, startsAt: new Date(input.startsAt), minutes: times.minutes, meetingUrl: times.hosts.find((host) => host.userId === userId)?.meetingUrl ?? null }, "STAFF"), before: row };
  });
  if (!done) {
    if (input.do === "DONE" || input.do === "MISSED") await bookedCallOver(tenantId, bookingId, input.do === "DONE" ? "The booked call took place." : "The booked call didn't take place.");
    return;
  }
  if (done.before) await afterTime(done.row, done.before, "STAFF", user.id); else await afterCancel(done.row, "STAFF", user.id);
}
