import { randomUUID } from "node:crypto";
import { BOOKING_START, KIND_WORDS, type BookingKind, type BookingStatus } from "@/lib/booking/settings";
import { minutesText, whenText } from "@/lib/booking/times";
import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { bookedCallOver, studentCameBack } from "@/lib/server/first-call/signals";
import { createUserNotification } from "@/lib/server/notifications";
import { publicAppOrigin } from "@/lib/server/public-app-url";
import { sendPush } from "@/lib/server/push/send";
import { hashOf, manageToken } from "./codes";
import { isTwice, taken } from "./errors";
import { sendBookingMail } from "./mail";
import { pageById, type PageRow } from "./pages";
import { noteOnTimeline } from "./people";
import { isTaken, oneAtATime } from "./slots";
import { forgetTimes } from "./times-kept";

// One booked time: written, moved and ended here and nowhere else, whoever asks. Two people never get the same time:
// each one is looked for and written under one lock per workspace, in one transaction. Then everybody hears of it.

export type BookingRow = {
  id: string; tenantId: string; pageId: string | null; userId: string; leadId: string | null; opportunityId: string | null; kind: BookingKind; startsAt: Date; endsAt: Date; meetingUrl: string | null; status: BookingStatus;
  name: string; email: string | null; phone: string | null; timeZone: string; note: string | null; tokenHash: string; changes: number; bookedBy: "VISITOR" | "STAFF"; endedBy: "VISITOR" | "STAFF" | "SYSTEM" | null; endedAt: Date | null; round: number; remindedAt: Date | null; offeredAt: Date | null; createdAt: Date; updatedAt: Date;
};
export type By = "VISITOR" | "STAFF";
export const bookingById = (tenantId: string, id: string, client?: Queryable, lock = false) => queryOne<BookingRow>(`select * from "Booking" where "tenantId" = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, id], client);

/** The page of a booking. When it is gone since: one that is as they all start, for the same person. */
export async function pageOfBooking(row: BookingRow, client?: Queryable): Promise<PageRow> {
  const page = row.pageId ? await pageById(row.tenantId, row.pageId, client) : null;
  return page ?? { id: "", tenantId: row.tenantId, kind: "PERSON", userId: row.userId, teamId: null, name: "Bookings", slug: "", isActive: false, version: 1, settings: { ...BOOKING_START, kinds: { PHONE: { ...BOOKING_START.kinds.PHONE, on: true }, MEETING: { ...BOOKING_START.kinds.MEETING, on: true } } } };
}

const guarded = async (work: () => Promise<unknown>) => { try { await work(); } catch (error) { throw isTwice(error, "Booking_time") ? taken() : error; } };

export type NewBooking = { page: PageRow; userId: string; leadId: string; opportunityId: string | null; kind: BookingKind; startsAt: Date; minutes: number; meetingUrl: string | null; name: string; email: string | null; phone: string | null; timeZone: string; note: string | null; by: By };
/** Only under `oneAtATime`, which the caller takes before it looks for a free time. */
export async function insertBooking(tx: Queryable, actor: AuditWriter, input: NewBooking): Promise<BookingRow> {
  const { page, by, startsAt } = input, { tenantId } = page, id = randomUUID(), endsAt = new Date(+startsAt + input.minutes * 60_000);
  if (await isTaken(tx, tenantId, { userId: input.userId, startsAt, endsAt }, null)) throw taken();
  await guarded(() => execute(`insert into "Booking" (id, "tenantId", "pageId", "userId", "leadId", "opportunityId", kind, "startsAt", "endsAt", "meetingUrl", name, email, phone, "timeZone", note, "tokenHash", "bookedBy") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [id, tenantId, page.id || null, input.userId, input.leadId, input.opportunityId, input.kind, startsAt, endsAt, input.kind === "MEETING" ? input.meetingUrl : null, input.name.slice(0, 200), input.email, input.phone, input.timeZone, input.note, hashOf(manageToken(id)), by], tx));
  // Without the person's name or address: this line outlives them.
  await writeAuditRow(actor, { action: "CREATE", entityType: "BOOKING", entityId: id, after: { kind: input.kind, startsAt, userId: input.userId, leadId: input.leadId, bookedBy: by } }, tx);
  return (await bookingById(tenantId, id, tx))!;
}
/** Another time, or somebody else for it. Only under `oneAtATime`, with the row locked. */
export async function moveBooking(tx: Queryable, actor: AuditWriter, row: BookingRow, to: { userId: string; startsAt: Date; minutes: number; meetingUrl: string | null }, by: By): Promise<BookingRow> {
  const endsAt = new Date(+to.startsAt + to.minutes * 60_000);
  if (await isTaken(tx, row.tenantId, { userId: to.userId, startsAt: to.startsAt, endsAt }, row.id)) throw taken();
  await guarded(() => execute(`update "Booking" set "userId" = $3, "startsAt" = $4, "endsAt" = $5, "meetingUrl" = $6, changes = changes + $7, round = round + 1, "remindedAt" = null, "offeredAt" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'BOOKED'`,
    [row.tenantId, row.id, to.userId, to.startsAt, endsAt, row.kind === "MEETING" ? to.meetingUrl : null, by === "VISITOR" ? 1 : 0], tx));
  await writeAuditRow(actor, { action: "UPDATE", entityType: "BOOKING", entityId: row.id, before: { startsAt: row.startsAt, userId: row.userId }, after: { startsAt: to.startsAt, userId: to.userId }, extraMetadata: { change: "moved", by } }, tx);
  return (await bookingById(row.tenantId, row.id, tx))!;
}
export async function endBooking(tx: Queryable, actor: AuditWriter | null, row: BookingRow, status: Exclude<BookingStatus, "BOOKED">, by: By | "SYSTEM"): Promise<boolean> {
  if (!(await execute(`update "Booking" set status = $3, "endedBy" = $4, "endedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = $5`, [row.tenantId, row.id, status, by, row.status], tx))) return false;
  if (actor) await writeAuditRow(actor, { action: "UPDATE", entityType: "BOOKING", entityId: row.id, before: { status: row.status }, after: { status }, extraMetadata: { by } }, tx);
  return true;
}
/** The booking under the locks of everything that changes one. */
export async function lockBooking(tx: Queryable, tenantId: string, id: string): Promise<BookingRow | null> {
  await oneAtATime(tx, tenantId);
  return bookingById(tenantId, id, tx, true);
}

// ---- Who hears of it ------------------------------------------------------------------------------------------------------
export const BOOKINGS_PATH = "/dashboard/call-center/bookings";
const idFor = (key: string, userId: string) => { const hash = hashOf(`${key}:${userId}`); return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`; };
/** In the CRM with the name, on a phone without it: that shows on a locked screen. */
export async function tellHost(row: BookingRow, title: string, words: (when: string, who: string) => string, key: string, userId = row.userId) {
  // The lead's name as it is now: a role that may not see it gets it taken out of the notification (notification-privacy.ts).
  const who = (row.leadId ? await queryOne<{ name: string | null }>(`select name from "Lead" where "tenantId" = $1 and id = $2`, [row.tenantId, row.leadId]) : null)?.name?.trim() || "Somebody";
  const when = whenText(row.startsAt, await getTenantTimeZone(row.tenantId));
  await createUserNotification({ tenantId: row.tenantId, userId, title, message: words(when, who), category: "CALLS", deliveryId: idFor(key, userId), data: { type: "BOOKING", entityType: "BOOKING", entityId: row.id, link: BOOKINGS_PATH, ...(row.leadId ? { leadId: row.leadId } : {}) } }).catch(() => undefined);
  await sendPush(row.tenantId, userId, { kind: "BOOKING", title, body: when, link: BOOKINGS_PATH, tag: `booking-${row.id}` });
}
export const manageAddress = (row: Pick<BookingRow, "id">) => `${publicAppOrigin()}/book/manage/${manageToken(row.id)}`;
export async function writeToVisitor(row: BookingRow, page: PageRow, key: string, subject: string, lines: string[], withLink = true): Promise<boolean> {
  if (!row.email) return false;
  // A new secret on the server makes new links: the booking then goes by the one that is in this email.
  if (withLink && row.tokenHash !== hashOf(manageToken(row.id))) await execute(`update "Booking" set "tokenHash" = $3 where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, hashOf(manageToken(row.id))]);
  const workspace = (await queryOne<{ name: string }>(`select name from "Tenant" where id = $1`, [row.tenantId]))?.name ?? "";
  return sendBookingMail({ tenantId: row.tenantId, page, to: row.email, leadId: row.leadId, key, subject, text: ["Hello,", ...lines, workspace].filter(Boolean).join("\n\n") });
}
export const howLines = (row: BookingRow) => row.kind === "PHONE" ? ["We call you on the phone number you gave us."] : [row.meetingUrl ? `Join here: ${row.meetingUrl}` : "We send you the link to join before it begins."];
const calendarAddress = (row: BookingRow) => `${publicAppOrigin()}/api/public/booking/manage/${manageToken(row.id)}/calendar`;

/** A time was booked or moved: the student, whoever holds it (and whoever did before), and the lead. Never throws. */
export async function afterTime(row: BookingRow, before: BookingRow | null, by: By, byUserId: string | null = null): Promise<void> {
  forgetTimes(row.tenantId);
  const page = await pageOfBooking(row), { changes } = page.settings, zone = await getTenantTimeZone(row.tenantId), key = `${row.id}.${row.round}`, what = KIND_WORDS[row.kind].one, minutes = Math.round((+row.endsAt - +row.startsAt) / 60_000), host = await hostName(row);
  const may = [changes.move ? "move" : "", changes.cancel ? "cancel" : ""].filter(Boolean).join(" or ");
  await writeToVisitor(row, page, key, before ? `Your ${what} has a new time` : `Your ${what} is booked`, [
    `Your ${what}${host ? ` with ${host}` : ""} is on ${whenText(row.startsAt, row.timeZone)}. It takes about ${minutesText(minutes)}.`, ...howLines(row),
    `Add it to your calendar: ${calendarAddress(row)}`, may ? `If you can't make it, you can ${may} it here${changes.untilMinutes ? ` until ${minutesText(changes.untilMinutes)} before` : ""}: ${manageAddress(row)}` : `See your booking here: ${manageAddress(row)}`,
  ]);
  if (row.leadId) {
    await noteOnTimeline(row.tenantId, page, row.leadId, row.opportunityId, `${KIND_WORDS[row.kind].name} ${before ? "moved to" : "booked for"} ${whenText(row.startsAt, zone)}${host ? ` with ${host}` : ""}${by === "VISITOR" ? ", by the student" : ""}.${row.note && !before ? `\nThey wrote: ${row.note}` : ""}`, `${key}.time`);
    await studentCameBack(row.tenantId, row.leadId, "BOOKED");
  }
  // The call of the time before isn't made any more.
  if (before) await bookedCallOver(row.tenantId, row.id, "The booking was moved.");
  if (before && before.userId !== row.userId && before.userId !== byUserId) await tellHost(before, "A booking isn't yours any more", (when, who) => `${who}, ${when}`, `${key}.old`, before.userId);
  if (row.userId !== byUserId) await tellHost(row, before && before.userId === row.userId ? "A booking was moved" : "New booking", (when, who) => `${KIND_WORDS[row.kind].name} with ${who}: ${when}`, `${key}.time`);
}
export async function afterCancel(row: BookingRow, by: By, byUserId: string | null = null): Promise<void> {
  forgetTimes(row.tenantId);
  const page = await pageOfBooking(row), zone = await getTenantTimeZone(row.tenantId), key = `${row.id}.cancelled`, what = KIND_WORDS[row.kind].one;
  const again = page.isActive && page.slug ? [`You can choose another time here: ${publicAppOrigin()}/book/${page.slug}`] : [];
  await writeToVisitor(row, page, key, `Your ${what} is cancelled`, [`Your ${what} on ${whenText(row.startsAt, row.timeZone)} doesn't take place.`, ...again], false);
  if (row.leadId) await noteOnTimeline(row.tenantId, page, row.leadId, row.opportunityId, `${KIND_WORDS[row.kind].name} on ${whenText(row.startsAt, zone)} cancelled${by === "VISITOR" ? " by the student" : ""}.`, key);
  await bookedCallOver(row.tenantId, row.id, "The booking was cancelled.");
  if (row.userId !== byUserId) await tellHost(row, "Booking cancelled", (when, who) => `${KIND_WORDS[row.kind].name} with ${who}: ${when}`, key);
}
/** What visitors are told of the person: the first name and no more than the page itself says. */
export async function hostName(row: Pick<BookingRow, "tenantId" | "userId">): Promise<string | null> {
  return (await queryOne<{ name: string | null }>(`select name from "User" where "tenantId" = $1 and id = $2`, [row.tenantId, row.userId]))?.name?.trim() || null;
}
