import { z } from "zod";
import { query, queryOne } from "@/lib/db/query";
import { BULK_AT_ONCE, shortList, type BulkAnswer } from "@/lib/bulk-actions";
import { reportWarning } from "@/lib/server/error-reporting";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { createUserNotification, type NotificationCategory } from "@/lib/server/notifications";

// Changing many records at once: each by itself, with the same function and the same access as one alone. One that
// is refused never stops the others.

export const bulkIds = z.array(z.string().regex(/^[\w-]{1,100}$/)).min(1).max(BULK_AT_ONCE).transform((ids) => [...new Set(ids)]);
/** One press of the button, however many requests it takes. */
export const bulkRunKey = z.string().regex(/^[\w-]{8,64}$/);

// A request whose answer was lost may still be at work when the person presses again: the second one waits for it, so
// that it finds what is done already. Kept in this process; the CRM runs in one.
const atWork = new Map<string, Promise<unknown>>();
export async function oneAtATime<T>(run: string, work: () => Promise<T>): Promise<T> {
  const before = atWork.get(run);
  const mine = (async () => { await before?.catch(() => undefined); return work(); })();
  atWork.set(run, mine);
  try { return await mine; } finally { if (atWork.get(run) === mine) atWork.delete(run); }
}

const TIME_FOR_ONE_REQUEST = 8000;
const WENT_WRONG = "Something went wrong with this one. Try it again.";

export type BulkOutcome = "changed" | "same" | { reason: string };
/** `known` is called with the record's number as soon as this person is known to be able to open it: only then is it named in the answer. */
export async function runBulk(ids: readonly string[], what: string, work: (id: string, known: (label: string) => void) => Promise<BulkOutcome>, time = TIME_FOR_ONE_REQUEST): Promise<BulkAnswer> {
  const answer: BulkAnswer = { changed: 0, same: 0, refused: [], rest: [] };
  const until = Date.now() + time;
  for (const [index, id] of ids.entries()) {
    if (index && Date.now() >= until) { answer.rest = ids.slice(index); break; }
    let label: string | null = null, failed = false;
    const outcome = await work(id, (value) => { label = value; }).catch((error: unknown): BulkOutcome => {
      logEvent("error", "bulk_action_failed", { what, id, error: errorDetail(error) });
      reportWarning(`Bulk action failed: ${what}`, `bulk-action:${what}`, { what });
      failed = true;
      return { reason: WENT_WRONG };
    });
    if (outcome === "changed") answer.changed += 1;
    else if (outcome === "same") answer.same += 1;
    else answer.refused.push({ id, label, reason: outcome.reason, ...(failed ? { again: true } : {}) });
  }
  return answer;
}

type RunAlert = { title: string; message: string; data: Record<string, unknown> };
/**
 * One alert for one person about all the records of a run. A later request of the same run replaces the alert, while it
 * is unread, by one about all so far: a new row, because only those reach the open screens, which then drop the old one
 * by its `bulkKey` (notification-provider.tsx). `key` says who, which run and what kind, so nobody's run ever touches another's alert.
 */
export async function sendRunAlert({ tenantId, userId, category, key, labels, alert }: {
  tenantId: string; userId: string; category: NotificationCategory; key: string; labels: readonly string[];
  /** `list` is ready to show: "IT-1, IT-2, IT-3 and 37 more". */
  alert: (total: number, list: string) => RunAlert;
}): Promise<void> {
  const before = await queryOne<{ id: string; total: number; labels: string[] | null }>(
    `select id, (data ->> 'bulkTotal')::int as total, data -> 'bulkLabels' as labels from "Notification"
      where "tenantId" = $1 and "userId" = $2 and "isRead" = false and category = $3 and "createdAt" > now() - interval '1 hour' and data ->> 'bulkKey' = $4 order by "createdAt" desc limit 1`,
    [tenantId, userId, category, key]);
  const total = (before?.total ?? 0) + labels.length;
  const first = [...(before?.labels ?? []), ...labels].slice(0, 3);
  const { title, message, data } = alert(total, shortList(first, total));
  const stored = { ...data, bulkKey: key, bulkTotal: total, bulkLabels: first };
  await createUserNotification({ tenantId, userId, category, title, message, data: stored });
  if (before) await query(`delete from "Notification" where "tenantId" = $1 and "userId" = $2 and id = $3 returning id`, [tenantId, userId, before.id]);
}
