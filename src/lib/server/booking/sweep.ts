import { BOOKING_START, KIND_WORDS } from "@/lib/booking/settings";
import { whenText } from "@/lib/booking/times";
import { execute, executeAsSystem, queryAsSystem, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { bookedCallOver, offerBookedCall } from "@/lib/server/first-call/signals";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { currentLead } from "@/lib/server/portals/people";
import { bookingById, endBooking, howLines, manageAddress, pageOfBooking, tellHost, writeToVisitor } from "./book";

// The round of every minute: reminders, booked calls whose time has come, bookings nobody closed, and what has ended.

type Due = { id: string; tenantId: string };
/** Workspaces that are open only. One that fails never holds up the others. */
const FROM = `from "Booking" b join "Tenant" t on t.id = b."tenantId" and t.status = 'ACTIVE'`;
async function each(rows: Due[], work: (row: Due) => Promise<boolean>): Promise<number> {
  let done = 0;
  for (const row of rows) await runInWorkspace(row.tenantId, async () => { if (await work(row)) done += 1; }).catch((error) => logEvent("warn", "booking_sweep_item", { tenantId: row.tenantId, id: row.id, error: errorDetail(error) }));
  return done;
}

/** Once per time, and only when the time was booked before the reminder was due: else the confirmation has just gone out. */
async function remind({ tenantId, id }: Due, now: number): Promise<boolean> {
  const row = await bookingById(tenantId, id);
  if (!row || row.status !== "BOOKED" || row.remindedAt) return false;
  const page = await pageOfBooking(row), before = page.settings.reminderMinutes, dueAt = before === null ? null : +row.startsAt - before * 60_000;
  if (dueAt === null || now < dueAt || now >= +row.startsAt || +row.updatedAt > dueAt) return false;
  if (!(await execute(`update "Booking" set "remindedAt" = now() where "tenantId" = $1 and id = $2 and round = $3 and status = 'BOOKED' and "remindedAt" is null`, [tenantId, id, row.round]))) return false;
  await writeToVisitor(row, page, `${row.id}.${row.round}.reminder`, `Reminder: your ${KIND_WORDS[row.kind].one} is soon`, [`Your ${KIND_WORDS[row.kind].one} is on ${whenText(row.startsAt, row.timeZone)}.`, ...howLines(row), `See or change your booking here: ${manageAddress(row)}`]);
  return true;
}
/** Its time has come: the call is offered to whoever holds it, ready to start, and they are told. A meeting is only told. */
async function begin({ tenantId, id }: Due): Promise<boolean> {
  const row = await bookingById(tenantId, id);
  if (!row || row.status !== "BOOKED") return false;
  if (!(await execute(`update "Booking" set "offeredAt" = now() where "tenantId" = $1 and id = $2 and round = $3 and status = 'BOOKED' and "offeredAt" is null`, [tenantId, id, row.round]))) return false;
  const lead = row.kind === "PHONE" ? await currentLead(tenantId, row.leadId) : null;
  if (lead) await offerBookedCall(tenantId, { leadId: lead.id, opportunityId: row.opportunityId, userId: row.userId, bookingId: row.id });
  await tellHost(row, row.kind === "PHONE" ? "Your booked call starts now" : "Your online meeting starts now", (when, who) => `${who}, ${when}${row.meetingUrl ? `. Join: ${row.meetingUrl}` : ""}`, `${row.id}.${row.round}.now`);
  return true;
}
/** Nobody said what became of it. A call that was answered around that time says it took place. */
async function close({ tenantId, id }: Due): Promise<boolean> {
  const closed = await withTransaction({ id: "", tenantId }, async (tx) => {
    const row = await bookingById(tenantId, id, tx, true);
    if (row?.status !== "BOOKED") return false;
    const talked = row.leadId && (await queryOne(`select id from "TelephonyCallLog" where "tenantId" = $1 and "leadId"::text = $2 and status = 'completed' and "startedAt" between $3::timestamptz - interval '15 minutes' and $4::timestamptz + interval '1 hour' limit 1`, [tenantId, row.leadId, row.startsAt, row.endsAt], tx));
    return endBooking(tx, null, row, talked ? "DONE" : "MISSED", "SYSTEM");
  });
  if (closed) await bookedCallOver(tenantId, id, "The booking is over.");
  return closed;
}

export async function sweepBookings(now = Date.now()): Promise<{ reminded: number; offered: number; closed: number; removed: number }> {
  const at = new Date(now);
  const due = `b."startsAt" - make_interval(mins => case when p.settings ? 'reminderMinutes' then (p.settings->>'reminderMinutes')::int else ${BOOKING_START.reminderMinutes} end)`;
  const reminded = await each(await queryAsSystem<Due>(`select b.id, b."tenantId" ${FROM} left join "BookingPage" p on p."tenantId" = b."tenantId" and p.id = b."pageId" where b.status = 'BOOKED' and b."remindedAt" is null and b.email is not null and b."startsAt" > $1 and ${due} <= $1 and b."updatedAt" <= ${due} order by b."startsAt" limit 500`, [at]), (row) => remind(row, now));
  // A server that was down for longer than that: too late to say that it starts now.
  const offered = await each(await queryAsSystem<Due>(`select b.id, b."tenantId" ${FROM} where b.status = 'BOOKED' and b."offeredAt" is null and b."startsAt" <= $1 and b."endsAt" > $1 order by b."startsAt" limit 500`, [at]), begin);
  const closed = await each(await queryAsSystem<Due>(`select b.id, b."tenantId" ${FROM} where b.status = 'BOOKED' and b."endsAt" < $1::timestamptz - interval '2 days' order by b."endsAt" limit 500`, [at]), close);
  const removed = (await executeAsSystem(`delete from "BookingCode" where id in (select id from "BookingCode" where "expiresAt" < $1::timestamptz - interval '1 hour' limit 5000)`, [at]))
    + (await executeAsSystem(`delete from "BookingLink" where id in (select id from "BookingLink" where "expiresAt" < $1 limit 5000)`, [at]));
  return { reminded, offered, closed, removed };
}
