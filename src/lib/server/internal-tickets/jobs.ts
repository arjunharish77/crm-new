import { query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { redactForLog } from "@/lib/log-redaction";
import { INTERNAL_TICKETS_MODULE_KEY } from "@/lib/module-availability";
import { closedValues, followerAlert, handlersManager } from "@/lib/server/internal-tickets/actions";
import { ACTIVE_STAFF_SQL, getCategory, type CategoryRow } from "@/lib/server/internal-tickets/categories";
import { dropUnsentFiles, tenantsWithUnsentFiles } from "@/lib/server/internal-tickets/files";
import { sendTicketAlerts, signalTicket, type TicketAlert } from "@/lib/server/internal-tickets/notify";
import { addEvent, adminIds, arrivalAlerts, lockTicket, peopleOf, personNames, shareOutTicket, updateTicket, waitingTeam, type TicketRow } from "@/lib/server/internal-tickets/store";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";

// What happens to a ticket by itself, looked at once a minute: warnings before a deadline, missed deadlines,
// closing three days after "resolved", reminding whoever has to approve, and sharing out what nobody has (somebody
// is back, or its handler left). Each ticket is locked and looked at again before anything is done, so two runs at
// once do nothing twice.

const MOST = 200;
type Kind = "CLOSE" | "FIRST_WARN" | "FIRST_MISSED" | "SOLVE_WARN" | "SOLVE_MISSED" | "REMIND" | "HANDLER_LEFT" | "SHARE";
const WORKING = `t.status in ('OPEN', 'IN_PROGRESS', 'WAITING_RAISER')`;
const number = (path: string, fallback: number) => `coalesce((case when jsonb_typeof(c."config" #> '${path}') = 'number' then (c."config" #>> '${path}')::numeric end), ${fallback})::double precision`;
const WARN = `make_interval(mins => ${number("{deadlines,warnMinutes}", 60)}::int)`;
const handlerLeft = `t."handlerId" is not null and not exists (select 1 from "User" u where u."tenantId" = t."tenantId" and u.id = t."handlerId" and ${ACTIVE_STAFF_SQL})`;
/** When each is due. The same words choose the tickets and check them again once locked. */
const DUE: Record<Kind, string> = {
  CLOSE: `t.status = 'RESOLVED' and t."closeAt" <= now()`,
  HANDLER_LEFT: `${WORKING} and ${handlerLeft}`,
  FIRST_MISSED: `t.status in ('OPEN', 'IN_PROGRESS') and t."firstRepliedAt" is null and t."firstReplyMissedAt" is null and t."firstReplyDueAt" <= now()`,
  SOLVE_MISSED: `t.status in ('OPEN', 'IN_PROGRESS') and t."solveMissedAt" is null and t."solveDueAt" <= now()`,
  // A deadline shorter than the warning gets none: it would come at once.
  FIRST_WARN: `t.status in ('OPEN', 'IN_PROGRESS') and t."firstRepliedAt" is null and t."firstReplyWarnedAt" is null and t."firstReplyDueAt" > now() and t."firstReplyDueAt" - ${WARN} <= now() and t."openedAt" < t."firstReplyDueAt" - ${WARN}`,
  SOLVE_WARN: `t.status in ('OPEN', 'IN_PROGRESS') and t."solveWarnedAt" is null and t."solveDueAt" > now() and t."solveDueAt" - ${WARN} <= now() and t."openedAt" < t."solveDueAt" - ${WARN}`,
  REMIND: `t.status = 'WAITING_APPROVAL' and t."approvalRemindedAt" is null and t."approvalAskedAt" + make_interval(hours => ${number("{approval,remindAfterHours}", 24)}::int) <= now()`,
  SHARE: `${WORKING} and t."handlerId" is null and t."openedAt" is not null and coalesce(c."config" #>> '{sharing,method}', 'TURNS') <> 'NONE'`,
};

async function work(kind: Kind, tx: Queryable, row: TicketRow, category: CategoryRow, seen: { empty?: boolean }): Promise<TicketAlert[]> {
  const now = new Date();
  const holders = async () => (row.handlerId ? [row.handlerId] : waitingTeam(row, tx));
  switch (kind) {
    case "CLOSE": {
      await updateTicket(tx, row, closedValues(category, now, null));
      await addEvent(tx, row, null, { event: "CLOSED_BY_ITSELF" });
      return [{ userIds: [row.raiserId, row.raisedForId], title: "Your ticket was closed", detail: category.config.reopenDays ? `You can reopen it for ${category.config.reopenDays === 1 ? "1 day" : `${category.config.reopenDays} days`}` : null, type: "CLOSED" }, await followerAlert(row, "A ticket you follow was closed", "CLOSED", tx)];
    }
    case "FIRST_WARN": await updateTicket(tx, row, { firstReplyWarnedAt: now }, { quiet: true }); return [{ userIds: await holders(), title: "A first reply is due soon", type: "DUE_SOON" }];
    case "SOLVE_WARN": await updateTicket(tx, row, { solveWarnedAt: now }, { quiet: true }); return [{ userIds: await holders(), title: "A ticket is due soon", type: "DUE_SOON" }];
    case "FIRST_MISSED":
    case "SOLVE_MISSED": {
      const first = kind === "FIRST_MISSED";
      await updateTicket(tx, row, first ? { firstReplyMissedAt: now } : { solveMissedAt: now, wasLate: true }, { quiet: true });
      await addEvent(tx, row, null, { event: kind === "FIRST_MISSED" ? "FIRST_REPLY_MISSED" : "SOLVE_MISSED", teamOnly: true });
      return [
        { userIds: await holders(), title: first ? "A first reply is late" : "A ticket is late", type: "LATE" },
        { userIds: await handlersManager(row, tx), title: first ? "A first reply is late in your team" : "A ticket is late in your team", type: "LATE" },
      ];
    }
    case "REMIND": {
      const here = (await query<{ id: string }>(`select u.id from "User" u where u."tenantId" = $1 and u.id = any($2::text[]) and ${ACTIVE_STAFF_SQL}`, [row.tenantId, row.approverIds], tx)).map((person) => person.id);
      // Everyone asked has left: an admin decides, except on a private ticket, where the named people choose someone.
      const admins = here.length || row.visibility === "PRIVATE" ? [] : (await adminIds(row.tenantId, tx)).filter((id) => id !== row.raiserId && id !== row.raisedForId);
      await updateTicket(tx, row, { approvalRemindedAt: now, ...(admins.length ? { approverIds: admins } : {}) }, { quiet: true });
      if (admins.length) await addEvent(tx, row, null, { event: "APPROVAL_ASKED", names: [...(await personNames(row.tenantId, admins, tx)).values()] });
      if (here.length || admins.length) return [{ userIds: here.length ? here : admins, title: "A ticket still needs your approval", type: "APPROVAL" }];
      const named = row.visibility === "PRIVATE" ? await waitingTeam(row, tx) : [];
      if (named.length) return [{ userIds: named, title: "Nobody is left to approve a ticket. Choose someone", type: "APPROVAL" }];
      return [{ userIds: [row.raiserId, row.raisedForId], title: "Nobody can approve your ticket right now. Ask an admin", type: "APPROVAL" }];
    }
    case "HANDLER_LEFT": {
      const from = (await personNames(row.tenantId, [row.handlerId], tx)).get(row.handlerId!);
      await addEvent(tx, row, null, { event: "HANDLER_LEFT", ...(from ? { from } : {}) });
      await shareOutTicket(tx, row, category.config);
      return arrivalAlerts(row, (await personNames(row.tenantId, [row.raiserId], tx)).get(row.raiserId ?? "") ?? "a colleague", tx);
    }
    case "SHARE": {
      const given = await shareOutTicket(tx, row, category.config, { trying: true });
      seen.empty = given.empty;
      return given.handlerId ? arrivalAlerts(row, (await personNames(row.tenantId, [row.raiserId], tx)).get(row.raiserId ?? "") ?? "a colleague", tx) : [];
    }
  }
}

async function runKind(tenantId: string, kind: Kind): Promise<number> {
  // By turns among the teams they wait in: one with hundreds waiting and nobody there doesn't hold up the others.
  // Within a team by turns among who raised them, as nobody gets their own ticket.
  const found = await query<{ id: string; team: string; waits: string }>(
    `select id, team, waits from (select id, "createdAt", team, waits, row_number() over (partition by team order by turn, "createdAt", id) as place
       from (select t.id, t."createdAt", w.team, w.waits, row_number() over (partition by w.waits order by t."createdAt", t.id) as turn
       from "InternalTicket" t join "InternalTicketCategory" c on c.id = t."categoryId"
       cross join lateral (select jsonb_build_array(t."categoryId", t."queueKind", t."queueId")::text as team, jsonb_build_array(t."categoryId", t."queueKind", t."queueId", t."raiserId", t."raisedForId", t."previousHandlerId")::text as waits) w
      where t."tenantId" = $1 and ${DUE[kind]}) y) x order by place, "createdAt" limit ${MOST}`, [tenantId]);
  let done = 0;
  const nobodyFor = new Set<string>();
  for (const { id, team, waits } of found) {
    if (nobodyFor.has(team) || nobodyFor.has(waits)) continue;
    // One ticket that fails doesn't keep the others waiting.
    try {
      const result = await withTransaction({ id: null, tenantId, roleId: null } as any, async (tx) => {
        const row = await lockTicket(tenantId, id, tx);
        const still = row && (await queryOne(`select t.id from "InternalTicket" t join "InternalTicketCategory" c on c.id = t."categoryId" where t."tenantId" = $1 and t.id = $2 and ${DUE[kind]}`, [tenantId, id], tx));
        const category = still ? await getCategory(tenantId, row.categoryId, tx) : null;
        if (!row || !category) return null;
        const before = await peopleOf(row, tx);
        const seen: { empty?: boolean } = {};
        const alerts = await work(kind, tx, row, category, seen);
        // Nobody was free this time either: nothing changed.
        if (kind === "SHARE" && !row.handlerId) { nobodyFor.add(seen.empty ? team : waits); return null; }
        await signalTicket(tx, tenantId, id, [...before, ...(await peopleOf(row, tx)), ...alerts.flatMap((alert) => alert.userIds)]);
        return { row, alerts };
      });
      if (!result) continue;
      done += 1;
      await sendTicketAlerts(tenantId, result.row, result.alerts, null);
    } catch (error) {
      console.error(`[internal-tickets] ${kind} failed for ticket ${id}`, redactForLog(error instanceof Error ? error.message : error));
    }
  }
  return done;
}

/** The worker's job, every minute, for every active workspace that has the module on. */
export async function sweepInternalTickets(): Promise<Record<string, number>> {
  const totals: Record<string, number> = {};
  const add = (key: string, count: number) => { if (count) totals[key] = (totals[key] ?? 0) + count; };
  const tenants = (await queryAsSystem<{ id: string }>(`select t.id from "Tenant" t where t.status = 'ACTIVE' and exists (select 1 from "InternalTicket" x where x."tenantId" = t.id and x.status in ('WAITING_APPROVAL', 'OPEN', 'IN_PROGRESS', 'WAITING_RAISER', 'RESOLVED'))`)).map((row) => row.id);
  for (const tenantId of tenants) {
    await runWithTenantContext({ tenantId, userId: null, roleId: null }, async () => {
      if (!(await isModuleEnabledForTenant(tenantId, INTERNAL_TICKETS_MODULE_KEY))) return;
      for (const kind of Object.keys(DUE) as Kind[]) add(kind, await runKind(tenantId, kind));
    }).catch((error) => console.error("[internal-tickets] sweep failed for a workspace", redactForLog(error instanceof Error ? error.message : error)));
  }
  for (const tenantId of await tenantsWithUnsentFiles()) add("UNSENT_FILES", await runWithTenantContext({ tenantId, userId: null, roleId: null }, () => dropUnsentFiles(tenantId)).catch(() => 0));
  return totals;
}
