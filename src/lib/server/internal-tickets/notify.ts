import { query, queryOne, type Queryable } from "@/lib/db/query";
import { ticketCode, ticketPath, type TicketTab } from "@/lib/internal-tickets/types";
import { redactForLog } from "@/lib/log-redaction";
import { accessOf, viewersOf } from "@/lib/server/internal-tickets/people";
import { ticketRun, type WaitingAlert } from "@/lib/server/internal-tickets/run";
import type { TicketRow } from "@/lib/server/internal-tickets/store";
import { sendRunAlert } from "@/lib/server/bulk-actions";
import { createUserNotification } from "@/lib/server/notifications";
import { signalRecordChanged } from "@/lib/server/realtime-record-refs";

// Alerts and live signals of internal tickets. Never an email (owner, 29 Dec 2026). An alert is only ever made for
// somebody who can open the ticket; one about a private ticket gives its number, never its subject.

export type TicketAlert = { userIds: ReadonlyArray<string | null | undefined>; title: string; detail?: string | null; type: string };

const MOST_PEOPLE = 60;

/** Of the people the alerts name, those who may have them: asked of the ticket as it is now, with each one's own access. */
async function mayBeTold(ticket: TicketRow, alerts: readonly TicketAlert[]): Promise<{ any: Set<string>; canOpen: Set<string> }> {
  const { canOpen } = await accessOf(ticket, alerts.flatMap((alert) => alert.userIds));
  // Whoever it was taken from may not open it any more; they are told all the same, while the module is open to them.
  const taken = await viewersOf(ticket.tenantId, alerts.filter((alert) => alert.type === "REASSIGNED").flatMap((alert) => alert.userIds));
  return { canOpen, any: new Set([...canOpen, ...taken.map((viewer) => viewer.id)]) };
}

/** After the change is saved. One failing alert never stops the others, nor the change. */
export async function sendTicketAlerts(tenantId: string, ticket: TicketRow, alerts: readonly TicketAlert[], actorId: string | null) {
  if (!alerts.some((alert) => alert.userIds.some((id) => id && id !== actorId))) return;
  const may = await mayBeTold(ticket, alerts).catch((error) => { console.error("[internal-tickets] alerts failed", redactForLog(error instanceof Error ? error.message : error)); return null; });
  if (!may) return;
  const told = new Set<string>();
  for (const alert of alerts) {
    for (const userId of new Set(alert.userIds)) {
      // One change, one alert each: the first that fits (the most personal one comes first).
      if (!userId || userId === actorId || told.has(userId) || told.size >= MOST_PEOPLE) continue;
      if (!(alert.type === "REASSIGNED" ? may.any : may.canOpen).has(userId)) continue;
      told.add(userId);
      await sendOne(tenantId, ticket, userId, alert).catch(() => undefined);
    }
  }
}

/** What one alert about several tickets says, and the tab it opens. `me` is who did it. */
const FOR_MANY: Record<string, { title: (me: string, count: number) => string; tab: TicketTab; closed?: boolean }> = {
  ASSIGNED: { title: (me, count) => `${me} assigned ${count} tickets to you`, tab: "assigned" },
  WAITING_IN_TEAM: { title: (_, count) => `${count} tickets are waiting in your team`, tab: "team" },
  REASSIGNED: { title: (me, count) => `${me} assigned ${count} of your tickets to someone else`, tab: "all" },
  HANDLER: { title: () => "Your tickets were assigned", tab: "raised" },
  WAITING: { title: (me) => `${me} is waiting for your answers`, tab: "raised" },
  RESOLVED: { title: (me, count) => `${me} marked ${count} of your tickets resolved`, tab: "raised" },
  REOPENED: { title: (me, count) => `${me} reopened ${count} tickets`, tab: "assigned" },
  REOPENED_AGAIN: { title: (_, count) => `${count} tickets were reopened again and again`, tab: "all" },
  CANCELLED: { title: (me, count) => `${me} cancelled ${count} tickets`, tab: "all", closed: true },
  MENTION: { title: (me, count) => `${me} mentioned you in ${count} tickets`, tab: "all" },
  MESSAGE: { title: (me, count) => `${me} wrote a team note in ${count} tickets`, tab: "all" },
  PRIORITY: { title: (me, count) => `${me} changed the priority of ${count} of your tickets`, tab: "assigned" },
  FOLLOWED_RESOLVED: { title: (me, count) => `${me} resolved ${count} tickets you follow`, tab: "following" },
  FOLLOWED_REOPENED: { title: (me, count) => `${me} reopened ${count} tickets you follow`, tab: "following" },
  FOLLOWED_CANCELLED: { title: (me, count) => `${me} cancelled ${count} tickets you follow`, tab: "following", closed: true },
  FOLLOWER: { title: (me, count) => `${me} added you to ${count} tickets`, tab: "following" },
};

/** Runs `work` and sends the alerts it gave rise to at the end, also when it failed half way: one for each person and kind. */
export async function togetherInOneAlert<T>(run: { tenantId: string; actorId: string; me: string; runKey: string }, work: () => Promise<T>): Promise<T> {
  const waiting: WaitingAlert[] = [];
  try {
    return await ticketRun.run({ alerts: waiting, viewers: new Map() }, work);
  } finally {
    const groups = new Map<string, WaitingAlert[]>();
    for (const entry of waiting) groups.set(`${entry.alert.type}:${entry.userId}`, [...(groups.get(`${entry.alert.type}:${entry.userId}`) ?? []), entry]);
    for (const entries of groups.values()) await sendTogether(run, entries).catch((error) => console.error("[internal-tickets] alert failed", redactForLog(error instanceof Error ? error.message : error)));
  }
}
async function sendTogether({ tenantId, actorId, me, runKey }: { tenantId: string; actorId: string; me: string; runKey: string }, entries: WaitingAlert[]) {
  const [{ userId, ticket, alert }] = entries;
  const many = FOR_MANY[alert.type];
  if (!many) { for (const entry of entries) await sendOne(tenantId, entry.ticket, userId, entry.alert); return; }
  await sendRunAlert({
    tenantId, userId, category: "TICKETS", key: `${actorId}:${runKey}:${alert.type}`, labels: entries.map((entry) => ticketCode(entry.ticket.number)),
    // Only numbers: the subjects are on the tickets, and a private one never gives its own.
    alert: (total, list) => (total === 1 ? oneAlert(ticket, alert) : { title: many.title(me, total), message: list, data: { type: "INTERNAL_TICKETS", tab: many.tab, ...(many.closed ? { show: "all" } : {}) } }),
  });
}

const oneAlert = (ticket: TicketRow, alert: TicketAlert) => ({
  title: alert.title,
  message: `${ticketCode(ticket.number)}${ticket.visibility === "PRIVATE" ? "" : `: ${ticket.subject}${alert.detail ? `. ${alert.detail}` : ""}`}`,
  data: { type: `INTERNAL_TICKET_${alert.type}`, entityType: "INTERNAL_TICKET", ticketId: ticket.id, entityId: ticket.id, link: ticketPath(ticket.id) },
});

async function sendOne(tenantId: string, ticket: TicketRow, userId: string, alert: TicketAlert) {
  const run = ticketRun.getStore();
  if (run) { run.alerts.push({ userId, ticket, alert }); return; }
  // A chat of twenty messages is one line in the bell, not twenty: the older unread ones of this ticket count as read.
  if (alert.type === "MESSAGE") {
    await query(
      `update "Notification" set "isRead" = true, "readAt" = now() where "tenantId" = $1 and "userId" = $2 and "isRead" = false and category = 'TICKETS' and data ->> 'ticketId' = $3 and data ->> 'type' = 'INTERNAL_TICKET_MESSAGE' returning id`,
      [tenantId, userId, ticket.id]);
  }
  await createUserNotification({ tenantId, userId, category: "TICKETS", ...oneAlert(ticket, alert) });
}

/** Opening a ticket is reading its alerts. */
export async function readTicketAlerts(tenantId: string, userId: string, ticketId: string) {
  await query(`update "Notification" set "isRead" = true, "readAt" = now() where "tenantId" = $1 and "userId" = $2 and "isRead" = false and category = 'TICKETS' and data ->> 'ticketId' = $3 returning id`, [tenantId, userId, ticketId]);
}

/** Tells open screens to read again: the ticket, the lists, and these people's counts. In the change's own transaction. */
export async function signalTicket(client: Queryable, tenantId: string, ticketId: string, userIds: ReadonlyArray<string | null | undefined>) {
  const ids = new Set([ticketId, "list", ...userIds.filter((id): id is string => !!id).map((id) => `user:${id}`)]);
  for (const entityId of ids) await signalRecordChanged(client, { tenantId, entityType: "TICKET", entityId });
}

/** The nearest manager who still works here. */
export async function managerOf(tenantId: string, userId: string | null | undefined, client?: Queryable): Promise<string | null> {
  if (!userId) return null;
  return (await queryOne<{ id: string }>(
    `with recursive above(id, "managerId", status, "deletedAt", step) as (
       select m.id, m."managerId", m.status, m."deletedAt", 1 from "User" u join "User" m on m.id = u."managerId" and m."tenantId" = $1 where u."tenantId" = $1 and u.id = $2 and m.id <> $2
       union select m.id, m."managerId", m.status, m."deletedAt", above.step + 1 from above join "User" m on m.id = above."managerId" and m."tenantId" = $1 where above.step < 20
     ) select id from above where status = 'ACTIVE' and "deletedAt" is null and id <> $2 order by step limit 1`, [tenantId, userId], client))?.id ?? null;
}
