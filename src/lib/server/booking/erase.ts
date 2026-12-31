import { execute, query, type Queryable } from "@/lib/db/query";
import { forgetMessages } from "@/lib/server/forget-messages";
import { isTaken, oneAtATime } from "./slots";

// What booking holds about one person, for a privacy request. The bookings and links go with the lead by themselves; a
// code knows only the address it was sent to. And a booking that waits in the recycle bin (makeRoomForBookings).

export const bookingsAbout = (tenantId: string, leadId: string) => query<{ id: string }>(
  `select b.id, b.kind, b."startsAt", b."endsAt", b.status, b.name, b.email, b.phone, b."timeZone", b.note, b."bookedBy", b."createdAt" from "Booking" b where b."tenantId" = $1 and b."leadId" = $2 order by b."startsAt"`, [tenantId, leadId]);

/** Before the lead goes: the codes sent to its addresses and to those its bookings were made with, and the emails that carried them. */
export async function eraseBookingCodes(tenantId: string, leadId: string): Promise<number> {
  const addresses = [...new Set((await query<{ address: string | null }>(
    `select lower(trim(l.email)) as address from "Lead" l where l."tenantId" = $1 and l.id = $2 union select l.phone from "Lead" l where l."tenantId" = $1 and l.id = $2
     union select lower(b.email) from "Booking" b where b."tenantId" = $1 and b."leadId" = $2 union select b.phone from "Booking" b where b."tenantId" = $1 and b."leadId" = $2`, [tenantId, leadId])).flatMap((row) => (row.address ? [row.address] : [])))];
  if (!addresses.length) return 0;
  const codes = await execute(`delete from "BookingCode" where "tenantId" = $1 and destination = any($2::text[])`, [tenantId, addresses]);
  await forgetMessages(tenantId, `o.recipient = any($2::text[]) and (o."sourceType" = 'PORTAL_CODE' or o."idempotencyKey" like 'wf:portal-code.%' or o."idempotencyKey" like 'wf:booking.%')`, [addresses]);
  return codes;
}

/** Bookings that come back from the recycle bin with their lead: one whose time was given away meanwhile, to a booking or a portal interview, comes back cancelled. */
export async function makeRoomForBookings(tx: Queryable, rows: Array<Record<string, unknown>>): Promise<void> {
  const booked = rows.filter((row) => row.status === "BOOKED");
  if (booked.length) await oneAtATime(tx, String(booked[0].tenantId));
  for (const row of booked) {
    if (await isTaken(tx, String(row.tenantId), { userId: String(row.userId), startsAt: new Date(row.startsAt as string), endsAt: new Date(row.endsAt as string) }, null)) Object.assign(row, { status: "CANCELLED", endedBy: "SYSTEM", endedAt: new Date().toISOString() });
  }
}
