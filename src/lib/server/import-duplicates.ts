// The import's duplicate lookup: which existing record a row of the file is a duplicate of.
//
//   - a lead row with an email: the oldest lead of the workspace with that email (capitals and
//     spaces around it don't make it another person), not merged away;
//   - an opportunity row with a lead and a title: the oldest opportunity of that lead with exactly
//     that title, not merged away;
//   - an activity row with a lead, a type and a due time: an activity of that lead and type due then.
// A row without those values has no duplicate. (The phone and the workspace's own duplicate rules
// are not part of this lookup: they act when the lead is created.)
//
// Until 26 Dec 2026 the preview and the run asked once per row (`findDuplicateForImport`). With
// workspace isolation enforced each such query reads the workspace's records (the email comparison
// can't use its index under row security), 3 to 10 ms a row and more as the workspace grows:
// 20,000 rows took about 110 seconds to preview. `findDuplicatesForImport` answers a batch of rows
// in one query, with the same answer for every row; scripts/import-preview-rules-smoke.ts runs both
// over the same rows and compares them one by one.
//
// The single lookup stays, for three uses: a row whose key an earlier row of the same batch has
// just written (the run must see that record, as it did when it asked row by row), a batch whose
// query fails (so only the row with the bad value fails, with the message it always had), and the
// comparison in the check.
import { query, queryOne } from "@/lib/db/query";

export type ImportDuplicateModule = "LEAD" | "OPPORTUNITY" | "ACTIVITY";
type ImportDuplicateUser = { tenantId?: string | null };
type ImportPayload = Record<string, unknown>;

/** One row's lookup, as it has always been. */
export async function findDuplicateForImport(user: ImportDuplicateUser, module: ImportDuplicateModule, payload: ImportPayload): Promise<string | null> {
  if (module === "LEAD" && payload.email) {
    const row = await queryOne<{ id: string }>(
      // Capitals and spaces don't make it another person, and a merged-away lead is not the one to update.
      `select id from "Lead"
       where lower(btrim(email)) = lower(btrim($1)) and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'} and "mergedIntoId" is null
       order by "createdAt" asc, id
       limit 1`,
      user.tenantId ? [String(payload.email), user.tenantId] : [String(payload.email)],
    );
    return row?.id ?? null;
  }
  if (module === "OPPORTUNITY" && payload.leadId && payload.title) {
    const row = await queryOne<{ id: string }>(
      `select id from "Opportunity"
       where "leadId" = $1 and title = $2 and ${user.tenantId ? '"tenantId" = $3' : '"tenantId" is null'} and "mergedIntoId" is null
       order by "createdAt" asc, id
       limit 1`,
      user.tenantId ? [String(payload.leadId), String(payload.title), user.tenantId] : [String(payload.leadId), String(payload.title)],
    );
    return row?.id ?? null;
  }
  if (module === "ACTIVITY" && payload.leadId && payload.typeId && payload.dueAt) {
    const row = await queryOne<{ id: string }>(
      `select id from "Activity"
       where "leadId" = $1 and "typeId" = $2 and "dueAt" = $3 and ${user.tenantId ? '"tenantId" = $4' : '"tenantId" is null'}
       limit 1`,
      user.tenantId
        ? [String(payload.leadId), String(payload.typeId), String(payload.dueAt), user.tenantId]
        : [String(payload.leadId), String(payload.typeId), String(payload.dueAt)],
    );
    return row?.id ?? null;
  }

  return null;
}

export type ImportDuplicateAnswer = {
  /** The record this row is a duplicate of, as the workspace was when the batch was looked up; null for none. */
  id: string | null;
  /** What the lookup threw for this row: the row fails with it, as it did when rows were looked up one by one. */
  error?: unknown;
  /**
   * The key the lookup matches this row by, when it is known exactly: a record created from an
   * earlier row with the same key is this row's duplicate. Leads: the email as PostgreSQL compares
   * it; opportunities: lead and title. Null for a row without the key, and for activities (their
   * key holds a time that PostgreSQL reads here and JavaScript reads when the activity is created).
   */
  sameAs: string | null;
  /**
   * Coarser keys, for the run: once a row of a batch writes a record, a later row of the batch
   * that shares one of these is looked up again by itself, because that write may be its duplicate.
   * Deliberately wider than the lookup's own comparison, so no such row is missed.
   */
  touches: string[];
  /** The batch's query failed and this row was looked up by itself: the run looks it up again when its turn comes. */
  alone?: boolean;
};

const text = (value: unknown) => String(value);
const loose = (value: unknown) => text(value).trim().replace(/\s+/g, " ").toLowerCase();

// Whether the single lookup would ask the database about this row at all.
function hasKey(module: ImportDuplicateModule, payload: ImportPayload | null | undefined): payload is ImportPayload {
  if (!payload) return false;
  if (module === "LEAD") return !!payload.email;
  if (module === "OPPORTUNITY") return !!(payload.leadId && payload.title);
  return !!(payload.leadId && payload.typeId && payload.dueAt);
}

function touchesOf(module: ImportDuplicateModule, payload: ImportPayload): string[] {
  if (module === "LEAD") return [`email:${loose(payload.email)}`];
  if (module === "OPPORTUNITY") return [`deal:${text(payload.leadId).trim()}\u0000${loose(payload.title)}`];
  return [`activity:${text(payload.leadId).trim()}\u0000${text(payload.typeId).trim()}`];
}

type Found = { ord: number; id: string | null; key?: string | null };

// One query for the batch. Each is the single lookup's comparison and order, joined to the rows'
// keys instead of asked once per key: the oldest match (`createdAt`, then `id`) of each key.
async function lookUpBatch(user: ImportDuplicateUser, module: ImportDuplicateModule, payloads: ImportPayload[]): Promise<Found[]> {
  const tenant = (index: number, alias: string) => (user.tenantId ? `${alias}."tenantId" = $${index}` : `${alias}."tenantId" is null`);
  const withTenant = (values: unknown[]) => (user.tenantId ? [...values, user.tenantId] : values);
  if (module === "LEAD") {
    return (await query<Found>(
      `with keys as (
         select k.ord, lower(btrim(k.email)) as key from unnest($1::text[]) with ordinality as k(email, ord)
       ), found as (
         select distinct on (lower(btrim(l.email))) lower(btrim(l.email)) as key, l.id
           from "Lead" l
          where ${tenant(2, "l")} and l."mergedIntoId" is null and lower(btrim(l.email)) in (select key from keys)
          order by lower(btrim(l.email)), l."createdAt" asc, l.id
       )
       select k.ord::int as ord, k.key, f.id from keys k left join found f on f.key = k.key`,
      withTenant([payloads.map((payload) => text(payload.email))]),
    )) ?? [];
  }
  if (module === "OPPORTUNITY") {
    return (await query<Found>(
      `with keys as (
         select k.ord, k."leadId", k.title from unnest($1::text[], $2::text[]) with ordinality as k("leadId", title, ord)
       ), found as (
         select distinct on (o."leadId", o.title) o."leadId", o.title, o.id
           from "Opportunity" o
          where ${tenant(3, "o")} and o."mergedIntoId" is null and (o."leadId", o.title) in (select "leadId", title from keys)
          order by o."leadId", o.title, o."createdAt" asc, o.id
       )
       select k.ord::int as ord, f.id from keys k left join found f on f."leadId" = k."leadId" and f.title = k.title`,
      withTenant([payloads.map((payload) => text(payload.leadId)), payloads.map((payload) => text(payload.title))]),
    )) ?? [];
  }
  // With several activities of one lead, type and time the single lookup took any one of them;
  // the batch takes the oldest.
  return (await query<Found>(
    `with keys as (
       select k.ord, k."leadId", k."typeId", k."dueAt"::timestamptz as "dueAt"
         from unnest($1::text[], $2::text[], $3::text[]) with ordinality as k("leadId", "typeId", "dueAt", ord)
     ), found as (
       select distinct on (a."leadId", a."typeId", a."dueAt") a."leadId", a."typeId", a."dueAt", a.id
         from "Activity" a
        where ${tenant(4, "a")} and (a."leadId", a."typeId", a."dueAt") in (select "leadId", "typeId", "dueAt" from keys)
        order by a."leadId", a."typeId", a."dueAt", a."createdAt" asc, a.id
     )
     select k.ord::int as ord, f.id from keys k left join found f on f."leadId" = k."leadId" and f."typeId" = k."typeId" and f."dueAt" = k."dueAt"`,
    withTenant([payloads.map((payload) => text(payload.leadId)), payloads.map((payload) => text(payload.typeId)), payloads.map((payload) => text(payload.dueAt))]),
  )) ?? [];
}

/**
 * The duplicates of a batch of rows (as mapped from the file; null for a row that couldn't be
 * mapped), in one query: one answer per row, in the rows' order, each the same as
 * `findDuplicateForImport` gives for that row at that moment.
 */
export async function findDuplicatesForImport(user: ImportDuplicateUser, module: ImportDuplicateModule, payloads: Array<ImportPayload | null | undefined>): Promise<ImportDuplicateAnswer[]> {
  const answers: ImportDuplicateAnswer[] = payloads.map(() => ({ id: null, sameAs: null, touches: [] }));
  const asked: number[] = [];
  payloads.forEach((payload, index) => { if (hasKey(module, payload)) asked.push(index); });
  if (!asked.length) return answers;
  const keyed = asked.map((index) => payloads[index] as ImportPayload);
  for (const [position, index] of asked.entries()) answers[index].touches = touchesOf(module, keyed[position]);
  let found: Found[];
  try {
    found = await lookUpBatch(user, module, keyed);
  } catch {
    // One row's value made the whole query fail (an activity's due time that is no date, a
    // character the database can't hold): each row by itself, so only that row fails.
    for (const [position, index] of asked.entries()) {
      answers[index].alone = true;
      try {
        answers[index].id = await findDuplicateForImport(user, module, keyed[position]);
      } catch (error) {
        answers[index].error = error;
      }
    }
    return answers;
  }
  for (const row of found) {
    const index = asked[Number(row.ord) - 1];
    if (index === undefined) continue;
    const answer = answers[index];
    answer.id = row.id ?? null;
    if (module === "LEAD") {
      // The email as PostgreSQL compares it: two rows are the same person to the lookup exactly when these are equal.
      const key = row.key ?? "";
      answer.sameAs = `email:${key}`;
      answer.touches.push(`email=${key}`);
    } else if (module === "OPPORTUNITY") {
      const payload = keyed[Number(row.ord) - 1];
      answer.sameAs = `deal:${text(payload.leadId)}\u0000${text(payload.title)}`;
    }
  }
  return answers;
}
