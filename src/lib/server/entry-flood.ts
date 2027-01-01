import { query, queryOne } from "@/lib/db/query";
import { logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { countInLastMinutes, hasMark, setMark } from "@/lib/server/rate-limit";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// A flood of entries on one public form, or on the enquiry form of a portal (audit of January 2027, ATK-03; owner, 1 Jan
// 2027): more than 30 in ten minutes, and at least five times what it usually gets in that time. From then on it asks for
// a code by itself, until an hour has gone by without one, and the workspace's admins hear of it once. The count and the
// mark are in Redis and end by themselves. Nothing here ever stops an entry: whatever goes wrong, the answer is "no flood".

export type EntryPlace = { kind: "FORM" | "PORTAL"; tenantId: string; id: string; name: string };
export const FLOOD = { entries: 30, minutes: 10, times: 5, lastsSeconds: 3600 } as const;
const keyOf = (place: EntryPlace) => `entry-flood:${place.kind.toLowerCase()}:${place.id}`;

export async function isFlooded(place: EntryPlace): Promise<boolean> {
  try { return (await hasMark(keyOf(place))) === true; } catch { return false; }
}

/** What came in, of each kind of place, as `at` and `"tenantId"`: spam that was recognised isn't counted. */
const ENTRIES = {
  FORM: `select "createdAt" as at from "FormSubmission" where "tenantId" = $1 and "formId" = $2 and status <> 'SPAM'`,
  // An enquiry makes or finds a lead, and each time that is one capture from this portal. Sign-ups are captures too, so this is a little high.
  PORTAL: `select "createdAt" as at from "CaptureEvent" where "tenantId" = $1 and way = 'PORTAL' and origin->>'id' = $2`,
} as const;
/**
 * What this form usually gets in ten minutes, when it is busy: the busiest ten minutes of each day with entries in the
 * last four weeks, today left out, and of those days the one in the middle. So one day of a flood doesn't become usual.
 * A form with entries on fewer than three days has no usual yet: 0, and then the 30 alone decide.
 */
async function findUsual(place: EntryPlace): Promise<number> {
  const row = await queryOne<{ usual: number | string | null; days: number }>(
    `select percentile_cont(0.5) within group (order by busiest) as usual, count(*)::int as days from (
       select day, max(n) as busiest from (
         select date_trunc('day', e.at) as day, floor(extract(epoch from e.at) / ${FLOOD.minutes * 60}) as slot, count(*) as n from (${ENTRIES[place.kind]}) e
          where e.at > now() - interval '28 days' and e.at < date_trunc('day', now()) group by 1, 2) slots group by day) days`, [place.tenantId, place.id]);
  return row && row.days >= 3 ? Number(row.usual ?? 0) : 0;
}
const KEPT_MS = 60 * 60 * 1000, MOST_KEPT = 500;
const kept = new Map<string, { until: number; usual: Promise<number> }>();
/** Looked up at most once an hour for one form, and only once it has more than 30: nobody else waits for it. */
export function usualOf(place: EntryPlace): Promise<number> {
  const key = keyOf(place), now = Date.now(), known = kept.get(key);
  if (known && known.until > now) return known.usual;
  for (const [other, { until }] of kept) if (until <= now || kept.size >= MOST_KEPT) kept.delete(other);
  const usual = findUsual(place).catch((error) => { kept.delete(key); throw error; });
  kept.set(key, { until: now + KEPT_MS, usual });
  return usual;
}
export const forgetUsualForTests = () => kept.clear();

/** Why a form can't ask for a code, for the alert; null when it can. */
export type CannotAsk = "NO_QUESTION" | "NO_CHANNEL" | null;
const WORDS = {
  FORM: { the: "the form", it: "This form", href: (id: string) => `/dashboard/forms/${id}` },
  PORTAL: { the: "the enquiry form of the portal", it: "This form", href: (id: string) => `/dashboard/portals/${id}` },
} as const;
async function tellAdmins(place: EntryPlace, cannot: CannotAsk) {
  const words = WORDS[place.kind];
  const what = `More than ${FLOOD.entries} entries came in within ${FLOOD.minutes} minutes on ${words.the} "${place.name}", far more than usual.`;
  const now = cannot === null ? "Until an hour has passed without that, it asks every visitor for a code that we send to the email address or phone number they typed."
    : `${cannot === "NO_QUESTION" ? `${words.it} has no email or phone question that everybody sees, so it can't ask visitors for a code.` : `${words.it} only asks for a phone number, and codes can't be sent by SMS or WhatsApp yet, so it can't ask visitors for a code.`} Only its limits hold them back.`;
  const admins = await query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and ${TENANT_ADMIN_ROLE_SQL} limit 20`, [place.tenantId]);
  for (const admin of admins) {
    await createUserNotification({
      tenantId: place.tenantId, userId: admin.id, category: "SECURITY", title: `Many entries on "${place.name}"`.slice(0, 200), message: `${what} ${now} Look at the latest entries: if they aren't from people, switch the form off for a while.`,
      data: { type: "entries.flood", source: place.kind, sourceId: place.id, asksForCode: cannot === null, href: words.href(place.id) },
    }).catch(() => undefined);
  }
}

/** Counts one entry, or one try at it. True when the form is in a flood now. `cannotAsk` is only asked when one begins. */
export async function countEntry(place: EntryPlace, cannotAsk: () => Promise<CannotAsk>): Promise<boolean> {
  try {
    const key = keyOf(place), count = await countInLastMinutes(key, FLOOD.minutes);
    if (count === null || count <= FLOOD.entries) return await isFlooded(place);
    if (count < FLOOD.times * (await usualOf(place))) return await isFlooded(place);
    const isNew = await setMark(key, FLOOD.lastsSeconds);
    if (isNew) {
      logEvent("warn", "entry_flood", { tenantId: place.tenantId, source: place.kind, sourceId: place.id, count });
      await tellAdmins(place, await cannotAsk());
    }
    return isNew !== null;
  } catch (error) {
    logEvent("error", "entry_flood_failed", { tenantId: place.tenantId, source: place.kind, sourceId: place.id, code: error instanceof Error ? error.message.slice(0, 80) : "ERROR" });
    return false;
  }
}
