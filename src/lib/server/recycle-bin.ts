import type { QueryResultRow } from "pg";
import { execute, executeAsSystem, jsonbParam, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { RECYCLE_BIN_DAYS, RECYCLE_BIN_MAX_IDS, type RecycleBinEntry, type RecycleBinType, type RestoreResult } from "@/lib/recycle-bin";
import { invalidateReportRollupsForTenant } from "@/lib/server/report-rollups";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { makeRoomForBookings } from "@/lib/server/booking/erase";
import { makeRoomForCaptures, markCapturesOfLeads } from "@/lib/server/capture/gone";
import { clearLeadAnswersSql } from "@/lib/server/internal-tickets/lead-answers";
import { assertNotImpersonating } from "@/lib/server/sessions";
import { deletePrivateFile } from "@/lib/storage/file-storage";

// Deleted leads and opportunities, kept for 30 days (owner decision, 23 Dec 2026; migration 0211).
//
// Deleting still deletes the row, so lists, reports, duplicates and sends need no "is it deleted?"
// check. Before that, the record is copied here with everything the delete touches. What that is comes
// from the database's own foreign keys, not from a list in this file: a table added later is covered.
//   - rows deleted along with it (`on delete cascade`) are copied whole;
//   - rows that lose their link (`on delete set null`) are remembered by id and linked again;
//   - its tasks and notes go to the bin with it and come back with it (owner decision, 25 Dec 2026);
//   - other rows that block the delete (a lead's opportunities, commission entries) still block it.
// Data that points at the record without a foreign key (custom field values, scores, files, messages)
// is left where it is, so it is there again when the record comes back with the same id.

type BinUser = AuditWriter & { roleId?: string | null };
type Link = { table: string; sql: string; column: string; action: string; idType: string };
type Taken = { record: Record<string, unknown>; rows?: Record<string, Array<Record<string, unknown>>>; links?: Record<string, string[]> };
type Snapshot = Taken & { carried?: Record<string, Taken[]> };

const TABLES: Record<RecycleBinType, { table: "Lead" | "Opportunity"; name: string }> = {
  LEAD: { table: "Lead", name: "name" },
  OPPORTUNITY: { table: "Opportunity", name: "title" },
};
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Every single-column foreign key that points at the table. */
async function linksTo(tx: Queryable, table: string): Promise<Link[]> {
  const { rows } = await tx.query<Link>(
    `select child.relname as "table", con.conrelid::regclass::text as sql, col.attname as "column", con.confdeltype as action, format_type(key.atttypid, null) as "idType"
     from pg_constraint con
     join pg_class child on child.oid = con.conrelid
     join pg_attribute col on col.attrelid = con.conrelid and col.attnum = con.conkey[1]
     join pg_attribute key on key.attrelid = con.conrelid and key.attname = 'id' and not key.attisdropped
     where con.contype = 'f' and con.confrelid = $1::regclass and cardinality(con.conkey) = 1
     order by 1, 3`, [quote(table)]);
  return rows;
}
const cascades = (link: Link) => link.action === "c";
const unlinks = (link: Link) => link.action === "n";
const keyOf = (link: Link) => `${link.table}.${link.column}`;

// These would block the delete; they go to the bin inside their record's entry instead. Notes first:
// the database checks their link at once, a task's at the end of the statement.
const CARRIED = ["Note", "Task"];
const carries = (link: Link) => !cascades(link) && !unlinks(link) && CARRIED.includes(link.table);
const carriedLinks = (links: Link[]) => CARRIED.flatMap((table) => links.filter((link) => link.table === table && carries(link)));

const BLOCKERS: Record<string, string> = { Opportunity: "opportunities", CommissionLedger: "commission entries" };

/** Of `ids`, those the database won't let go, with what still holds on to them. */
export async function heldRecords(tx: Queryable, type: RecycleBinType, ids: string[]): Promise<Map<string, string>> {
  const held = new Map<string, Set<string>>();
  for (const link of await linksTo(tx, TABLES[type].table)) {
    if (cascades(link) || unlinks(link) || carries(link)) continue;
    const { rows } = await tx.query<{ id: string }>(`select distinct ${quote(link.column)} as id from ${link.sql} where ${quote(link.column)} = any($1::text[])`, [ids]);
    for (const row of rows) held.set(row.id, (held.get(row.id) ?? new Set()).add(BLOCKERS[link.table] ?? "other records"));
  }
  return new Map([...held].map(([id, by]) => {
    const names = [...by];
    return [id, `Still linked to ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]}`];
  }));
}

/**
 * Copies the records to the bin and deletes them, in the caller's transaction. The caller has already
 * chosen `ids` by what this person may delete, and locked those rows. Their tasks and notes go along.
 * Anything else that still holds on to one of them fails the whole statement with the database's
 * foreign-key error, as a plain delete does.
 */
export async function moveToRecycleBin(tx: TransactionClient, user: BinUser, type: RecycleBinType, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const { table, name } = TABLES[type];
  const links = await linksTo(tx, table);
  // Without the tables that had nothing. (jsonb_strip_nulls would also strip empty columns of the rows.)
  const object = (parts: string[]) => (parts.length ? `(select coalesce(jsonb_object_agg(part.key, part.value) filter (where part.value <> 'null'::jsonb), '{}'::jsonb) from jsonb_each(jsonb_build_object(${parts.join(", ")})) part)` : `'{}'::jsonb`);
  // What deleting row `of` takes along: the rows that go with it, whole, and the ids of those that lose their link.
  const taken = (its: Link[], of: string) => `'record', to_jsonb(${of}), 'rows', ${object(its.filter(cascades).map((link) => `${literal(keyOf(link))}, (select jsonb_agg(to_jsonb(c)) from ${link.sql} c where c.${quote(link.column)} = ${of}.id)`))}, 'links', ${object(its.filter(unlinks).map((link) => `${literal(keyOf(link))}, (select jsonb_agg(c.id) from ${link.sql} c where c.${quote(link.column)} = ${of}.id)`))}`;
  const carried: string[] = [];
  for (const link of carriedLinks(links)) {
    carried.push(`${literal(keyOf(link))}, (select jsonb_agg(jsonb_build_object(${taken(await linksTo(tx, link.table), "k")})) from ${link.sql} k where k.${quote(link.column)} = r.id)`);
  }
  await tx.query(
    `insert into "RecycleBinItem" (id, "tenantId", "recordType", "recordId", name, snapshot, "deletedBy", "deletedAt", "expiresAt")
     select gen_random_uuid()::text, r."tenantId", $2, r.id, coalesce(r.${quote(name)}, ''),
       jsonb_build_object(${taken(links, "r")}, 'carried', ${object(carried)}),
       (select u.id from "User" u where u.id = $3), now(), now() + make_interval(days => $4)
     from ${quote(table)} r where r.id = any($1::text[]) and r."tenantId" is not null
     on conflict ("tenantId", "recordType", "recordId") do update
       set name = excluded.name, snapshot = excluded.snapshot, "deletedBy" = excluded."deletedBy", "deletedAt" = excluded."deletedAt", "expiresAt" = excluded."expiresAt"`,
    [ids, type, user.id, RECYCLE_BIN_DAYS]);
  if (type === "LEAD") await markCapturesOfLeads(tx, ids);
  for (const link of carriedLinks(links)) await tx.query(`delete from ${link.sql} where ${quote(link.column)} = any($1::text[])`, [ids]);
  await tx.query(`delete from ${quote(table)} where id = any($1::text[])`, [ids]);
}

function binTenant(user: { tenantId: string | null }) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  return user.tenantId;
}

export async function listRecycleBinForTenant(user: BinUser, input: { type?: string | null; search?: string | null; page?: number; limit?: number }) {
  const values: unknown[] = [binTenant(user)];
  const clauses = [`b."tenantId" = $1`, `b."expiresAt" > now()`];
  if (input.type === "LEAD" || input.type === "OPPORTUNITY") { values.push(input.type); clauses.push(`b."recordType" = $${values.length}`); }
  const search = input.search?.trim().slice(0, 200);
  if (search) { values.push(`%${search.replace(/[\\%_]/g, "\\$&")}%`); clauses.push(`b.name ilike $${values.length}`); }
  const where = clauses.join(" and ");
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(input.limit)) || 25));
  const page = Math.max(1, Math.trunc(Number(input.page)) || 1);
  const [count, rows] = await Promise.all([
    queryOne<{ total: number }>(`select count(*)::int as total from "RecycleBinItem" b where ${where}`, values),
    query<RecycleBinEntry>(
      `select b.id, b."recordType", b."recordId", b.name, coalesce(nullif(btrim(u.name), ''), case when u.id is not null then 'No name' end) as "deletedByName", b."deletedAt", b."expiresAt"
       from "RecycleBinItem" b left join "User" u on u.id = b."deletedBy"
       where ${where} order by b."deletedAt" desc, b.id limit $${values.length + 1} offset $${values.length + 2}`, [...values, limit, (page - 1) * limit]),
  ]);
  const total = count?.total ?? 0;
  return { data: rows, meta: { total, page, limit, last_page: Math.max(1, Math.ceil(total / limit)) } };
}

type Column = { name: string; nullable: boolean; parent: string | null };
/** The columns a row can be written with, and the table each one points at. */
async function columnsOf(tx: Queryable, sqlTable: string): Promise<Column[]> {
  const { rows } = await tx.query<Column>(
    `select a.attname as name, not a.attnotnull as nullable,
       (select con.confrelid::regclass::text from pg_constraint con where con.contype = 'f' and con.conrelid = a.attrelid and con.conkey = array[a.attnum] limit 1) as parent
     from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''`, [sqlTable]);
  return rows;
}

/**
 * Puts copied rows back as they were. A link to something deleted in the meantime is left empty; when
 * the row can't be without it, the row is left out (a list that is gone) and returned.
 */
async function putBack(tx: TransactionClient, sqlTable: string, rows: Array<Record<string, unknown>>) {
  if (!rows.length) return [];
  // Only columns the copy has: one added to the table since then gets its default.
  const columns = (await columnsOf(tx, sqlTable)).filter((column) => rows.some((row) => column.name in row));
  const missing: Array<{ row: Record<string, unknown>; parent: string }> = [];
  let ready = rows.map((row) => ({ ...row }));
  for (const column of columns) {
    if (!column.parent) continue;
    const wanted = [...new Set(ready.map((row) => row[column.name]).filter((value) => value !== null && value !== undefined).map(String))];
    if (!wanted.length) continue;
    const found = new Set((await tx.query<{ id: string }>(`select id::text as id from ${column.parent} where id::text = any($1::text[])`, [wanted])).rows.map((row) => row.id));
    // A row of the same batch counts as there (a subtask and its parent task come back together).
    if (column.parent === sqlTable) for (const row of ready) found.add(String(row.id));
    ready = ready.filter((row) => {
      const value = row[column.name];
      if (value === null || value === undefined || found.has(String(value))) return true;
      if (column.nullable) { row[column.name] = null; return true; }
      missing.push({ row, parent: column.parent! });
      return false;
    });
  }
  if (ready.length) {
    const names = columns.map((column) => quote(column.name)).join(", ");
    await tx.query(`insert into ${sqlTable} (${names}) select ${names} from jsonb_populate_recordset(null::${sqlTable}, $1::jsonb)`, [jsonbParam(ready)]);
  }
  return missing;
}

class RestoreRefused extends Error {}

/** Of these rows, the ones that aren't in the table. A row can hang on two records and come back with the other. */
async function notThere<R extends Record<string, unknown>>(tx: TransactionClient, sqlTable: string, rows: R[], idOf: (row: R) => unknown): Promise<R[]> {
  if (!rows.length) return rows;
  const there = new Set((await tx.query<{ id: string }>(`select id::text as id from ${sqlTable} where id::text = any($1::text[])`, [rows.map((row) => String(idOf(row)))])).rows.map((row) => row.id));
  return rows.filter((row) => !there.has(String(idOf(row))));
}

/**
 * What went with a row when it was deleted comes back: the rows deleted along with it, and the links
 * other rows lost. `untouchedSince`: a row of the record's own table is linked again only if nobody
 * has worked on it since.
 */
async function bringBackLinked(tx: TransactionClient, table: string, id: string, taken: Taken, untouchedSince?: Date) {
  const { rows = {}, links = {} } = taken;
  for (const link of await linksTo(tx, table)) {
    const key = keyOf(link);
    if (cascades(link) && rows[key]?.length) await putBack(tx, link.sql, await notThere(tx, link.sql, rows[key], (row) => row.id));
    if (unlinks(link) && links[key]?.length) {
      const untouched = untouchedSince && link.table === table ? ` and "updatedAt" <= $3` : "";
      await tx.query(`update ${link.sql} set ${quote(link.column)} = $1 where id = any($2::text[]::${link.idType}[]) and ${quote(link.column)} is null${untouched}`,
        [id, links[key], ...(untouched ? [untouchedSince] : [])]);
    }
  }
}

async function restoreItem(user: BinUser, tenantId: string, id: string): Promise<void> {
  await withTransaction(user, async (tx) => {
    const item = (await tx.query<{ recordType: RecycleBinType; recordId: string; name: string; snapshot: Snapshot; deletedAt: Date }>(
      `select "recordType", "recordId", name, snapshot, "deletedAt" from "RecycleBinItem" where "tenantId" = $1 and id = $2 and "expiresAt" > now() for update`, [tenantId, id])).rows[0];
    if (!item) throw new RestoreRefused("No longer in the recycle bin");
    const { table } = TABLES[item.recordType];
    const { record, carried = {} } = item.snapshot;
    if ((await tx.query(`select 1 from ${quote(table)} where id = $1`, [item.recordId])).rowCount) throw new RestoreRefused("It is already back");

    const [gone] = await putBack(tx, quote(table), [record]);
    if (gone) {
      const words: Record<string, string> = { '"Lead"': "Its lead was deleted. Restore the lead first", '"OpportunityType"': "Its opportunity type no longer exists", '"StageDefinition"': "Its stage no longer exists" };
      throw new RestoreRefused(words[gone.parent] ?? "Something it belongs to no longer exists");
    }
    // Writing the row sets the closing date to today for a closed stage; put the real one back.
    if (item.recordType === "OPPORTUNITY") await tx.query(`update "Opportunity" set "closedAt" = $2 where id = $1`, [item.recordId, record.closedAt ?? null]);

    if (item.recordType === "LEAD") await makeRoomForCaptures(tx, item.snapshot.rows?.["CaptureEvent.leadId"] ?? []);
    if (item.recordType === "LEAD") await makeRoomForBookings(tx, item.snapshot.rows?.["Booking.leadId"] ?? []);
    // A first call that was going on comes back ended: nobody expects the student to be called because of a restore.
    if (item.recordType === "LEAD") for (const row of item.snapshot.rows?.["FirstCall.leadId"] ?? []) if (!row.endedAt) Object.assign(row, { status: "ENDED", endedAt: new Date().toISOString(), endReason: "CLOSED", nextAt: null });
    // A duplicate that had been merged into this record came back to the lists when it was deleted.
    // If someone has worked on it since, it stays; otherwise it is merged again.
    await bringBackLinked(tx, table, item.recordId, item.snapshot, item.deletedAt);
    // Its tasks and notes. Tasks first, all at once: one may be the parent of another, or wait for it.
    for (const name of [...CARRIED].reverse()) {
      const back = await notThere(tx, quote(name), Object.entries(carried).filter(([key]) => key.startsWith(`${name}.`)).flatMap(([, list]) => list), (one) => one.record.id);
      await putBack(tx, quote(name), back.map((one) => one.record));
      for (const one of back) await bringBackLinked(tx, name, String(one.record.id), one);
    }
    await tx.query(`delete from "RecycleBinItem" where "tenantId" = $1 and id = $2`, [tenantId, id]);
    await writeAuditRow(user, { action: "RESTORE", entityType: item.recordType, entityId: item.recordId, after: { [TABLES[item.recordType].name]: item.name } }, tx);
  });
}

const cleanIds = (ids: unknown) => {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((id): id is string => typeof id === "string" && !!id))];
  if (!list.length) throw new Error("RECYCLE_BIN_NOTHING_CHOSEN");
  if (list.length > RECYCLE_BIN_MAX_IDS) throw new Error("RECYCLE_BIN_TOO_MANY");
  return list;
};

/** Each record on its own, so one that can't come back doesn't stop the others. Leads go first: their opportunities need them. */
export async function restoreFromRecycleBin(user: BinUser, ids: unknown): Promise<RestoreResult> {
  const tenantId = binTenant(user);
  const wanted = cleanIds(ids);
  const items = await query<{ id: string; name: string }>(
    `select id, name from "RecycleBinItem" where "tenantId" = $1 and id = any($2::text[]) order by "recordType", "deletedAt"`, [tenantId, wanted]);
  const failed: RestoreResult["failed"] = wanted.filter((id) => !items.some((item) => item.id === id)).map((id) => ({ id, name: "", reason: "No longer in the recycle bin" }));
  let restored = 0;
  for (const item of items) {
    try {
      await restoreItem(user, tenantId, item.id);
      restored += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (error instanceof RestoreRefused) failed.push({ ...item, reason: message });
      else if (message.startsWith("DUPLICATE_RULE_BLOCK: ")) failed.push({ ...item, reason: `Blocked by the duplicate rule "${message.slice("DUPLICATE_RULE_BLOCK: ".length)}"` });
      else throw error;
    }
  }
  if (restored) await invalidateReportRollupsForTenant(tenantId).catch(() => undefined);
  return { restored, failed };
}

type Gone = { id: string; tenantId: string; recordType: RecycleBinType; recordId: string };
type Run = { rows: <T extends QueryResultRow>(sql: string, values: unknown[]) => Promise<T[]>; run: (sql: string, values: unknown[]) => Promise<unknown> };
const inTransaction = (tx: TransactionClient): Run => ({ rows: async <T extends QueryResultRow>(sql: string, values: unknown[]) => (await tx.query<T>(sql, values)).rows, run: (sql, values) => execute(sql, values, tx) });

// What was left in place for a restore goes now; returns the stored files to remove once that is saved.
// The messages sent and the audit lines stay: they are the workspace's own record of what it did.
// Erasing a person altogether is a data privacy request.
async function forget(db: Run, items: Gone[]): Promise<string[]> {
  const storageKeys: string[] = [];
  for (const type of ["LEAD", "OPPORTUNITY"] as const) {
    for (const tenantId of new Set(items.filter((item) => item.recordType === type).map((item) => item.tenantId))) {
      const ids = items.filter((item) => item.recordType === type && item.tenantId === tenantId).map((item) => item.recordId);
      // An attachment also used as an application's document stays with the application.
      const files = await db.rows<{ id: string; storageKey: string | null }>(
        `select f.id, f."storageKey" from "FileObject" f where f."tenantId" = $1 and f."entityType" = $2 and f."entityId" = any($3::text[])
           and not exists (select 1 from "ApplicationDocument" d where d."fileObjectId" = f.id)`, [tenantId, type, ids]);
      if (files.length) await db.run(`delete from "FileObject" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, files.map((file) => file.id)]);
      for (const file of files) if (file.storageKey) storageKeys.push(file.storageKey);
      await db.run(`delete from "CustomFieldValue" where "tenantId" = $1 and "recordId" = any($2::text[])`, [tenantId, ids]);
      for (const table of ["RecordScoreHistory", "RecordScore", "NextBestActionDecisionLog", "NextBestActionCandidate", "NextBestActionRecommendation"]) {
        await db.run(`delete from "${table}" where "tenantId" = $1 and "recordType" = $2 and "recordId" = any($3::text[])`, [tenantId, type, ids]);
      }
      // The internal tickets that were about the lead. Only one that hasn't been linked to a lead since.
      if (type === "LEAD") {
        await db.run(clearLeadAnswersSql(`t."leadId" is null and t.id in (
          select linked.id from "RecycleBinItem" b, jsonb_array_elements_text(case when jsonb_typeof(b.snapshot #> '{links,InternalTicket.leadId}') = 'array' then b.snapshot #> '{links,InternalTicket.leadId}' else '[]'::jsonb end) linked(id)
           where b."tenantId" = $1 and b."recordType" = 'LEAD' and b."recordId" = any($2::text[]))`), [tenantId, ids]);
      }
    }
  }
  await db.run(`delete from "RecycleBinItem" where id = any($1::text[])`, [items.map((item) => item.id)]);
  return storageKeys;
}
async function removeFiles(storageKeys: string[]) {
  for (const key of storageKeys) await deletePrivateFile(key).catch(() => undefined);
}

/** "Delete for good" by an admin. Returns how many went. */
export async function emptyFromRecycleBin(user: BinUser, ids: unknown): Promise<number> {
  assertNotImpersonating({ isImpersonating: !!user.isImpersonating }, "recycle_bin_delete");
  const tenantId = binTenant(user);
  const wanted = cleanIds(ids);
  const { count, files } = await withTransaction(user, async (tx) => {
    // Locked, so a record someone is restoring at this moment is either back or gone, not half of each.
    const items = (await tx.query<Gone & { name: string }>(`select id, "tenantId", "recordType", "recordId", name from "RecycleBinItem" where "tenantId" = $1 and id = any($2::text[]) order by id for update`, [tenantId, wanted])).rows;
    if (!items.length) return { count: 0, files: [] };
    const files = await forget(inTransaction(tx), items);
    for (const item of items) await writeAuditRow(user, { action: "PURGE", entityType: item.recordType, entityId: item.recordId, before: { [TABLES[item.recordType].name]: item.name } }, tx);
    return { count: items.length, files };
  });
  await removeFiles(files);
  return count;
}

/** The recurring job: what has been in the bin for 30 days goes for good, a batch at a time. */
export async function purgeExpiredRecycleBin({ batchSize = 200, maxBatches = 25 } = {}) {
  let purged = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const items = await queryAsSystem<Gone>(`select id, "tenantId", "recordType", "recordId" from "RecycleBinItem" where "expiresAt" <= now() order by "expiresAt" limit $1`, [batchSize]);
    if (!items.length) break;
    await removeFiles(await forget({ rows: (sql, values) => queryAsSystem(sql, values), run: (sql, values) => executeAsSystem(sql, values) }, items));
    purged += items.length;
    if (items.length < batchSize) break;
  }
  return purged;
}

/** A data privacy erasure of a lead: its deleted opportunities, and duplicates merged into it, are erased too. */
export async function forgetDeletedRecordsOfLead(tenantId: string, leadId: string): Promise<number> {
  const items = await query<Gone>(
    `select id, "tenantId", "recordType", "recordId" from "RecycleBinItem" where "tenantId" = $1
       and ((snapshot->'record'->>'leadId') = $2 or (snapshot->'record'->>'mergedIntoId') = $2 or ("recordType" = 'LEAD' and "recordId" = $2))`, [tenantId, leadId]);
  if (!items.length) return 0;
  await removeFiles(await forget({ rows: (sql, values) => query(sql, values), run: (sql, values) => execute(sql, values) }, items));
  return items.length;
}
