import { AsyncLocalStorage } from "node:async_hooks";
import { query, queryOne } from "@/lib/db/query";
import type { PublicEntry } from "@/lib/public-entry";

// Whether what is happening now was set off by an entry that anybody on the internet can make, a public form or a
// portal's enquiry, and that nobody proved with a code (audit of January 2027, ATK-03). Kept beside the work, as
// ai-origin.ts does it for AI apps, and written down with work that goes on later. What it may set off in a day, and what
// happens above that, is in entry-hold.ts. A proven entry, a person, an import, a key or a signed webhook has no origin.
//
// It ends with a change a person makes, and where somebody opened, clicked or answered a message: the address is a real
// one then, and that message was counted.

export type EntryOrigin = {
  source: PublicEntry["source"];
  /** The form or the portal. */
  sourceId: string;
  /** The automation run it is in, also after its waits. */
  run?: string;
  /** A held step that was released, and nothing else of its run is left to do: the rest went on without it. */
  only?: true;
  /** Written on the queue row of a released step that its run waited for. The worker takes it off again before anything runs. */
  waits?: true;
};

const store = new AsyncLocalStorage<EntryOrigin>();

export const withEntryOrigin = <T>(origin: EntryOrigin | null, run: () => Promise<T>): Promise<T> => (origin ? store.run(origin, run) : run());

export const entryOriginOf = (entry: PublicEntry | null | undefined): EntryOrigin | null => (entry && !entry.provenBy ? { source: entry.source, sourceId: entry.sourceId } : null);

/** `user`: an actor marked by the form or the portal counts wherever it comes from. */
export const currentEntryOrigin = (user?: { publicEntry?: PublicEntry | null } | null): EntryOrigin | null => store.getStore() ?? entryOriginOf(user?.publicEntry);

const kept = ({ source, sourceId }: EntryOrigin) => ({ source, sourceId });

/** As it was stored with waiting work. Anything else reads as none. */
export function readEntryOrigin(value: unknown): EntryOrigin | null {
  const raw = value && typeof value === "object" ? value as Partial<EntryOrigin> : null;
  if (!raw || (raw.source !== "FORM" && raw.source !== "PORTAL") || typeof raw.sourceId !== "string") return null;
  return { source: raw.source, sourceId: raw.sourceId, ...(typeof raw.run === "string" ? { run: raw.run } : {}), ...(raw.only === true ? { only: true as const } : {}), ...(raw.waits === true ? { waits: true as const } : {}) };
}

/** For the metadata of a task: what it starts when it is late was set off by the same entry. */
export const entryMark = () => { const origin = currentEntryOrigin(); return origin ? { entryOrigin: kept(origin) } : {}; };
/** For the audit log, beside the source. */
export const entryAuditMark = (): { entry: EntryOrigin } | null => { const origin = store.getStore(); return origin ? { entry: kept(origin) } : null; };

/** For what the worker starts by itself (a case or a task that is late): the entry behind the record's last change. `madeWith`: what the record itself keeps, for one without a history. */
export async function entryOriginOfRecord(tenantId: string, entityType: string, entityId: string, madeWith: EntryOrigin | null = null): Promise<EntryOrigin | null> {
  const row = await queryOne<{ metadata: { entry?: unknown } | null }>(
    `select metadata from "AuditLog" where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3 and action in ('CREATE', 'UPDATE', 'ASSIGN') order by "createdAt" desc, id desc limit 1`, [tenantId, entityType, entityId]);
  return row ? readEntryOrigin(row.metadata?.entry) : madeWith && kept(madeWith);
}

/** How long after an entry it still counts as the one that brought a lead into a journey, or that a first call is about. */
const ENTRY_DAYS = 7;
type Captured = { record: string; source: unknown; sourceId: unknown };
const asOrigins = (rows: Captured[]) => new Map(rows.flatMap((row) => { const origin = readEntryOrigin(row); return origin ? [[row.record, origin] as const] : []; }));

/**
 * For a journey that takes in new people by itself: those whose lead last came in through such an entry, and that no
 * person made or changed since. Found in the captures ("CaptureEvent"), by the mark that recordCapture writes.
 */
export async function entryOriginsAround(tenantId: string, recordType: "LEAD" | "OPPORTUNITY", ids: readonly string[]): Promise<Map<string, EntryOrigin>> {
  if (!ids.length) return new Map();
  return asOrigins(await query<Captured>(
    `select r.id as record, last.origin -> 'entry' ->> 'source' as source, last.origin -> 'entry' ->> 'sourceId' as "sourceId"
       from unnest($2::text[]) as r(id)
       ${recordType === "LEAD" ? "" : `join "Opportunity" o on o."tenantId" = $1 and o.id = r.id`}
       cross join lateral (select e.origin, e."createdAt" from "CaptureEvent" e where e."leadId" = ${recordType === "LEAD" ? "r.id" : `o."leadId"`} and e."tenantId" = $1 and e."createdAt" > now() - make_interval(days => $4) order by e."createdAt" desc limit 1) last
      where last.origin -> 'entry' is not null
        and not exists (select 1 from "AuditLog" p where p."tenantId" = $1 and p."entityType" = $3 and p."entityId" = r.id and p."createdAt" > last."createdAt" and p.action in ('CREATE', 'UPDATE') and p.metadata -> 'entry' is null and coalesce(p.metadata -> 'source' ->> 'kind', 'USER') in ('USER', 'API_KEY', 'AI_APP'))`,
    [tenantId, [...ids], recordType, ENTRY_DAYS]));
}

/** The entry a first call is about: the last one of its lead when the call was started. */
export async function entryOriginOfCall(call: { tenantId: string; leadId: string; createdAt: Date | string }): Promise<EntryOrigin | null> {
  const found = await query<Captured>(
    `select "leadId" as record, origin -> 'entry' ->> 'source' as source, origin -> 'entry' ->> 'sourceId' as "sourceId" from "CaptureEvent"
      where "leadId" = $2 and "tenantId" = $1 and "createdAt" <= $3::timestamptz + interval '1 second' and "createdAt" > $3::timestamptz - make_interval(days => $4) order by "createdAt" desc limit 1`,
    [call.tenantId, call.leadId, new Date(call.createdAt).toISOString(), ENTRY_DAYS]);
  return asOrigins(found).get(call.leadId) ?? null;
}
