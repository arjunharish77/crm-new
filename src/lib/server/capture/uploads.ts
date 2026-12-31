import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryOne } from "@/lib/db/query";
import { LEAVE_OUT, matchFields, MOST_ROWS, ROWS_AT_ONCE } from "@/lib/capture/sources";
import { noteReceived, personKeysIn } from "@/lib/server/capture/intake";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { sourceOptions, SourceError, targetsFor, type SourceRow } from "@/lib/server/capture/sources";

// A file of an agency. It is read in the browser and comes here in parts; each row is one lead that the worker makes,
// by the source's matching and the capture rules. A row that can't become a lead is listed with the reason.

export const uploadStart = z.object({ fileName: z.string().trim().min(1).max(200), total: z.number().int().min(1, "There are no rows in this file").max(MOST_ROWS, `A file can have at most ${MOST_ROWS.toLocaleString("en-IN")} rows. Split it in two.`), columns: z.array(z.string().max(200)).min(1).max(200) }).strict();
export const uploadPart = z.object({ rows: z.array(z.object({ number: z.number().int().min(1).max(10_000_000), values: z.record(z.string().max(200), z.string().max(5000)).refine((values) => Object.keys(values).length <= 200) }).strict()).max(ROWS_AT_ONCE), last: z.boolean() }).strict();
type By = { contactId?: string | null; userId?: string | null };

/** Where each column goes, in words. Null: it isn't used. */
export async function columnsOf(source: SourceRow, columns: string[]): Promise<Array<{ column: string; goesTo: string | null; leftOut: boolean }>> {
  const fields = targetsFor(source.settings, await sourceOptions(source.tenantId)), label = new Map(fields.map((field) => [field.key, field.label]));
  return matchFields(columns.slice(0, 200), source.settings, fields).map(({ from, to }) => ({ column: from, goesTo: to && to !== LEAVE_OUT ? label.get(to) ?? null : null, leftOut: to === LEAVE_OUT }));
}
/** The columns a template of this source has: what was matched by hand, else the usual ones. */
export async function templateColumns(source: SourceRow): Promise<string[]> {
  const chosen = source.settings.mapping.filter((item) => item.to !== LEAVE_OUT).map((item) => item.from), to = new Set(source.settings.mapping.map((item) => item.to));
  return [...new Set([...(to.has("name") || to.has("firstName") ? [] : ["Name"]), ...(to.has("phone") ? [] : ["Phone"]), ...(to.has("email") ? [] : ["Email"]), ...chosen])];
}

export async function startUpload(source: SourceRow, input: unknown, by: By): Promise<string> {
  const parsed = uploadStart.safeParse(input);
  if (!parsed.success) throw new SourceError(parsed.error.issues[0]?.message ?? "This file can't be read.");
  if (!source.isActive) throw new SourceError("This source is switched off, so it takes no files.");
  const { fileName, total, columns } = parsed.data;
  const matched = await columnsOf(source, columns);
  const reach = new Set(targetsFor(source.settings, await sourceOptions(source.tenantId)).filter((field) => ["phone", "email"].includes(field.key)).map((field) => field.label));
  if (!matched.some((item) => item.goesTo && reach.has(item.goesTo))) throw new SourceError("There is no column with a phone number or an email address in this file.");
  const today = await queryOne<{ count: number }>(`select count(*)::int as count from "CaptureUpload" where "tenantId" = $1 and "sourceId" = $2 and "createdAt" > now() - interval '1 day'`, [source.tenantId, source.id]);
  if (today!.count >= 30) throw new SourceError("30 files were sent in the last 24 hours. Send the rest tomorrow, or put them in one file.");
  const id = randomUUID();
  await execute(`insert into "CaptureUpload" (id, "tenantId", "sourceId", "fileName", columns, total, "contactId", "userId") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, source.tenantId, source.id, fileName, columns, total, by.contactId ?? null, by.userId ?? null]);
  return id;
}

/** One part of the rows, listed later in the order of the file. The same part again, after a broken connection, changes nothing. */
export async function addRows(source: SourceRow, uploadId: string, input: unknown): Promise<{ received: number }> {
  const parsed = uploadPart.safeParse(input);
  if (!parsed.success) throw new SourceError("These rows can't be read. Try the file again.");
  const { rows, last } = parsed.data;
  const upload = await queryOne<{ status: string; total: number }>(`select status, total from "CaptureUpload" where "tenantId" = $1 and "sourceId" = $2 and id = $3`, [source.tenantId, source.id, uploadId]);
  if (!upload) throw new Error("UPLOAD_NOT_FOUND");
  if (upload.status !== "RECEIVING") { if (last) return { received: upload.total }; throw new SourceError("This file was sent already."); }
  if (rows.length) {
    const country = await getTenantPhoneCountry(source.tenantId);
    await execute(
      `insert into "CaptureEvent" (id, "tenantId", way, "sourceId", "uploadId", "rowNumber", "externalId", status, payload, "personKeys", "nextAttemptAt", "createdAt")
       select gen_random_uuid()::text, $1, $2, $3, $4, number, 'file:' || $4 || ':' || number, 'WAITING', jsonb_build_object('values', data), capture_keys, now() + number * interval '1 microsecond',
              (select "createdAt" from "CaptureUpload" where id = $4) - number * interval '1 microsecond'
         from (select (item->>'number')::int as number, item->'values' as data, array(select jsonb_array_elements_text(item->'keys')) as capture_keys from jsonb_array_elements($5::jsonb) item) rows
       on conflict ("sourceId", "externalId") where "sourceId" is not null and "externalId" is not null do nothing`,
      [source.tenantId, source.kind, source.id, uploadId, JSON.stringify(rows.map((row) => ({ ...row, keys: personKeysIn(row.values, country) })))]);
    await noteReceived(source, [...new Set(rows.flatMap((row) => Object.keys(row.values)))]);
  }
  const { count } = (await queryOne<{ count: number }>(`select count(*)::int as count from "CaptureEvent" where "tenantId" = $1 and "uploadId" = $2`, [source.tenantId, uploadId]))!;
  // More rows than were announced: somebody plays with the address.
  if (count > upload.total) { await execute(`delete from "CaptureEvent" where "tenantId" = $1 and "uploadId" = $2 and status = 'WAITING' and "rowNumber" = any($3::int[])`, [source.tenantId, uploadId, rows.map((row) => row.number)]); throw new SourceError("There are more rows than the file has. Try the file again."); }
  if (last) await execute(`update "CaptureUpload" set status = 'WORKING', total = $3 where "tenantId" = $1 and id = $2 and status = 'RECEIVING'`, [source.tenantId, uploadId, Math.max(1, count)]);
  return { received: count };
}

export type UploadShown = { id: string; fileName: string; status: "RECEIVING" | "WORKING" | "DONE"; total: number; waiting: number; made: number; again: number; refused: number; by: string | null; createdAt: Date; finishedAt: Date | null };
export async function listUploads(tenantId: string, sourceId: string, options: { staffNames?: boolean } = {}): Promise<UploadShown[]> {
  return query<UploadShown>(
    `select u.id, u."fileName", u.status, u.total, u."createdAt", u."finishedAt", ${options.staffNames ? `coalesce(c.name, c.email, p.name, p.email)` : `coalesce(c.name, c.email)`} as by,
            coalesce(n.waiting, 0)::int as waiting, coalesce(n.made, 0)::int as made, coalesce(n.again, 0)::int as again, coalesce(n.refused, 0)::int as refused
       from "CaptureUpload" u left join "CaptureContact" c on c.id = u."contactId" left join "User" p on p.id = u."userId" and p."tenantId" = u."tenantId"
       left join lateral (select count(*) filter (where e.status = 'WAITING') as waiting, count(*) filter (where e."leadResult" = 'CREATED') as made, count(*) filter (where e."leadResult" in ('UPDATED', 'UNCHANGED')) as again, count(*) filter (where e.status in ('REFUSED', 'FAILED')) as refused
                            from "CaptureEvent" e where e."uploadId" = u.id) n on true
      where u."tenantId" = $1 and u."sourceId" = $2 order by u."createdAt" desc limit 50`, [tenantId, sourceId]);
}
