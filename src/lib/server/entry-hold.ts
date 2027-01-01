import { randomUUID } from "crypto";
import { getCountingPool } from "@/lib/db/pool";
import { execute, executeAsSystem, jsonbParam, query, queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { ENTRY_CALLS_A_DAY, ENTRY_MESSAGES_A_DAY, HELD_CONTACT_HREF, HOLD_HOURS, type EntryKind } from "@/lib/entry-hold";
import { getTenantTimeZone, zonedWallClockParts } from "@/lib/server/date-format";
import type { EntryOrigin } from "@/lib/server/entry-origin";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// What entries that nobody proved with a code may set off: so many messages and calls in one workspace and day (audit of
// January 2027, ATK-03; owner, 1 Jan 2027). Each one is counted just before it goes out. Above the number it waits in
// "HeldContact" and the admins hear of it once a day. Showing, releasing and dropping it is in entry-held.ts. Nothing is
// sent or called from this file.

/** One that was counted, so that it can be given back. `isUncounted`: counting failed, and it goes out all the same. */
export type EntryTaken = { tenantId: string; kind: EntryKind; day: string; isUncounted?: true };

export const entryKindOf = (stepType: string): EntryKind => (stepType === "call_with_voice_bot" ? "CALL" : "MESSAGE");

/** The workspace's own day. */
export async function entryDay(tenantId: string, client?: Queryable): Promise<string> {
  const zone = client ? await getTenantTimeZone(tenantId, client) : await runInWorkspace(tenantId, () => getTenantTimeZone(tenantId));
  const { year, month, day } = zonedWallClockParts(new Date(), zone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Counts one message or call, or answers null when the day's number is reached: then it has to wait. One statement, so
 * that many at once never go over the number.
 *
 * `here`: counted in this transaction, which must be a short one, because everybody else waits for the day's row. Without
 * it the count is committed at once on a connection of its own, and the caller gives it back (giveBackEntry) when nothing
 * went out after all. Should the process end in between, one too many was counted: never one too few.
 * `reader`: a transaction that is open already, to read the time zone in.
 *
 * When it can't be counted there, it goes out uncounted: a fault of ours never holds up a normal day's messages.
 */
export async function takeEntry(tenantId: string, kind: EntryKind, { here, reader }: { here?: Queryable; reader?: Queryable } = {}): Promise<EntryTaken | null> {
  const day = await entryDay(tenantId, here ?? reader), column = kind === "CALL" ? "callsPerDay" : "messagesPerDay";
  const most = `coalesce((select "${column}" from "PublicEntrySettings" where "tenantId" = $1), ${kind === "CALL" ? ENTRY_CALLS_A_DAY : ENTRY_MESSAGES_A_DAY})`;
  const sql = `insert into "PublicEntryCount" as c ("tenantId", "day", "kind", "used") select $1, $2::date, $3, 1 where ${most} > 0
    on conflict ("tenantId", "day", "kind") do update set "used" = c."used" + 1 where c."used" < ${most} returning c."used"`;
  if (here) return (await queryOne<{ used: number }>(sql, [tenantId, day, kind], here)) ? { tenantId, kind, day } : null;
  try {
    return (await queryOneAsSystem<{ used: number }>(sql, [tenantId, day, kind], getCountingPool())) ? { tenantId, kind, day } : null;
  } catch (error) {
    logEvent("error", "entry_count_failed", { tenantId, kind, error: errorDetail(error) });
    return { tenantId, kind, day, isUncounted: true };
  }
}

/** Nothing went out after all. Never throws: then the day's number is one too high, and nothing else. */
export async function giveBackEntry(taken: EntryTaken): Promise<void> {
  if (taken.isUncounted) return;
  await executeAsSystem(`update "PublicEntryCount" set "used" = "used" - 1 where "tenantId" = $1 and "day" = $2::date and "kind" = $3 and "used" > 0`, [taken.tenantId, taken.day, taken.kind], getCountingPool())
    .catch((error) => logEvent("warn", "entry_count_not_given_back", { tenantId: taken.tenantId, kind: taken.kind, error: errorDetail(error) }));
}

/** What waits. `with`: steps that wait for somebody to open the held message; their time starts when it goes out. */
export type HeldStep = { queueId: string; automationId: string; nodeId: string; step: string; waits: string[] | null };
export type HeldPayload = Partial<HeldStep> & {
  recordType?: string; recordId?: string; run?: string | null; with?: HeldStep[];
  /** FIRST_CALL as a call: what starts it. */
  start?: string; opportunityId?: string | null;
  /** FIRST_CALL as a message: one of the call's own. */
  firstCallId?: string; message?: string; channel?: string;
  /** Written with the decision of a person. */
  decision?: "RELEASE" | "DROP";
};
type Hold = { tenantId: string; origin: EntryOrigin; kind: EntryKind; what: "STEP" | "FIRST_CALL" | "BOT_CALL"; queueId?: string | null; leadId: string | null; opportunityId?: string | null; payload: HeldPayload };

/** Keeps it for a person, in the caller's transaction. `tellAdmins` is for after the commit. A record that was deleted meanwhile isn't linked, and its contact never goes out. */
export async function holdContact(tx: Queryable, hold: Hold): Promise<string> {
  const id = randomUUID();
  await execute(
    `insert into "HeldContact" (id, "tenantId", "kind", "what", "queueId", "source", "sourceId", "leadId", "opportunityId", "payload", "expiresAt")
     values ($1, $2, $3, $4, $5, $6, $7, (select id from "Lead" where "tenantId" = $2 and id = $8), (select id from "Opportunity" where "tenantId" = $2 and id = $9), $10::jsonb, now() + make_interval(hours => $11))`,
    [id, hold.tenantId, hold.kind, hold.what, hold.queueId ?? null, hold.origin.source, hold.origin.sourceId, hold.leadId, hold.opportunityId ?? null, jsonbParam(hold.payload), HOLD_HOURS], tx);
  return id;
}

/** A message of this run that waits, or was dropped, for a step that waits for somebody to open it. Locked, so that no decision comes in between. */
export async function heldOfRun(tx: Queryable, tenantId: string, run: string, leadId: string | null, isIt: (step: HeldStep) => boolean): Promise<{ id: string; isWaiting: boolean } | null> {
  const rows = await query<{ id: string; state: string; payload: HeldPayload }>(
    `select id, "state", "payload" from "HeldContact" where "tenantId" = $1 and "what" = 'STEP' and "payload" ->> 'run' = $2 and ("leadId" = $3 or "leadId" is null) order by "createdAt" desc, id for update`, [tenantId, run, leadId], tx);
  const its = rows.find((row) => isIt(row.payload as HeldStep));
  return !its || its.state === "RELEASED" ? null : { id: its.id, isWaiting: its.state === "WAITING" };
}
export async function waitWithHeld(tx: Queryable, tenantId: string, id: string, step: HeldStep): Promise<void> {
  await execute(`update "HeldContact" set "payload" = jsonb_set("payload", '{with}', coalesce("payload" -> 'with', '[]'::jsonb) || $3::jsonb) where "tenantId" = $1 and id = $2`, [tenantId, id, jsonbParam([step])], tx);
}

const WORDS = {
  MESSAGE: { title: "Messages after public entries wait for you", many: "messages", did: "sent" },
  CALL: { title: "Calls after public entries wait for you", many: "calls", did: "made" },
} as const;
/** The workspace's admins hear once a day of each kind that something waits. Never throws. */
export async function tellAdmins(tenantId: string, kind: EntryKind): Promise<void> {
  try {
    await runInWorkspace(tenantId, async () => {
      // Whoever sets the mark tells them.
      const first = await queryOne(`insert into "PublicEntryCount" as c ("tenantId", "day", "kind", "used", "toldAt") values ($1, $2::date, $3, 0, now())
        on conflict ("tenantId", "day", "kind") do update set "toldAt" = now() where c."toldAt" is null returning 1 as yes`, [tenantId, await entryDay(tenantId), kind]);
      if (!first) return;
      logEvent("warn", "entry_contact_held", { tenantId, kind });
      const words = WORDS[kind];
      const admins = await query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and ${TENANT_ADMIN_ROLE_SQL} limit 20`, [tenantId]);
      for (const admin of admins) {
        await createUserNotification({
          tenantId, userId: admin.id, category: "SECURITY", title: words.title,
          message: `Form entries and portal enquiries without a code set off more ${words.many} today than your daily limit. The leads are saved, and the ${words.many} above the limit wait. Release or drop them: what nobody decides on within ${HOLD_HOURS} hours isn't ${words.did}.`,
          data: { type: "entries.held", kind, href: HELD_CONTACT_HREF },
        }).catch(() => undefined);
      }
    });
  } catch (error) {
    logEvent("error", "entry_hold_alert_failed", { tenantId, kind, error: errorDetail(error) });
  }
}
