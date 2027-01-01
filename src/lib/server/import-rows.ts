import { randomUUID } from "crypto";
import { execute, executeAsSystem, jsonbParam, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import type { ImportReportEntry } from "@/lib/server/import-report";

// INT-21 (audit Jan 2027): an import saves where it is every 25 rows, and a run that went on after a stop wrote the
// rows since then a second time. A row that writes a record now says so in the transaction of that record, in the
// table of repeated requests: source "import:<job>", key "<row>". The next run goes on after the last such row, and a
// run that another has taken over can't write any more: the line is only written for the run that holds the import.
// With the row's own outcome go those of the rows before it that wrote nothing (skipped, failed), so the report and
// the counts have them too. Gone when the import is over (housekeeping.ts removes what is left after 30 days).

export type ImportRowError = { row: number; message: string };
export type KeptImportRows = { entries: ImportReportEntry[]; errors: ImportRowError[]; created: number; updated: number; skipped: number; /** The last row that wrote (1-based); 0 for none. */ last: number };

/** Another run has this import now: this one stops, and what it was writing is dropped. */
export class ImportTakenOverError extends Error { constructor() { super("IMPORT_TAKEN_OVER"); } }

/** What a saved row says when the import can't tell whether what follows a new record was done. */
export const STEPS_UNSURE_NOTE = "The record was saved, but its assignment or automations may not have finished.";
export const withNote = ([row, outcome, recordId, reason, notes]: ImportReportEntry, note: string): ImportReportEntry => [row, outcome, recordId, reason, [...(notes ?? []), note]];

const sourceOf = (importJobId: string) => `import:${importJobId}`;

/** Last in the transaction that writes the row's record. Throws ImportTakenOverError when this run isn't the import's any more. */
export async function keepImportRow(client: Queryable, run: { importJobId: string; attempt: number }, entries: ImportReportEntry[], errors: ImportRowError[]) {
  const [row, , recordId] = entries[entries.length - 1];
  // The lock lasts until the record is saved: a run that takes the import over waits for it, and then sees this row.
  const kept = await execute(
    `insert into "RequestIdempotencyKey" (id, "tenantId", source, "idempotencyKey", "requestHash", "entityType", "entityId", "responseSnapshot", "createdAt")
     select $1, "tenantId", $2, $3, '', module, $4, $5::jsonb, now() from "ImportJob" where id = $6 and attempts = $7 and status = 'PROCESSING' for share`,
    [randomUUID(), sourceOf(run.importJobId), String(row), recordId ?? "", jsonbParam({ entries, errors }), run.importJobId, run.attempt],
    client,
  );
  if (!kept) throw new ImportTakenOverError();
}

/** Whether a row was saved after all: the error came from a step after it, or from a connection lost while it was being saved. */
export async function isImportRowKept(tenantId: string, importJobId: string, row: number) {
  return !!(await queryOne(`select id from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`, [tenantId, sourceOf(importJobId), String(row)]));
}

/** What earlier runs wrote after the point the import was last saved at (`from`: that many rows are done). */
export async function keptImportRows(importJobId: string, from?: number): Promise<KeptImportRows> {
  const rows = (await queryAsSystem<{ row: string; next: number | null; kept: { entries: ImportReportEntry[]; errors: ImportRowError[] } }>(
    `select k."idempotencyKey" as row, (j.progress->>'next')::int as next, k."responseSnapshot" as kept
       from "ImportJob" j join "RequestIdempotencyKey" k on k."tenantId" = j."tenantId" and k.source = $2 where j.id = $1`,
    [importJobId, sourceOf(importJobId)],
  )) ?? [];
  const after = rows.filter((one) => Number(one.row) > (from ?? one.next ?? 0)).sort((a, b) => Number(a.row) - Number(b.row));
  const entries = after.flatMap((one) => one.kept.entries);
  const count = (outcome: string) => entries.filter((entry) => entry[1] === outcome).length;
  return { entries, errors: after.flatMap((one) => one.kept.errors), created: count("C"), updated: count("U"), skipped: count("S"), last: Number(after.at(-1)?.row ?? 0) };
}

export async function forgetImportRows(importJobId: string, tenantId: string | null | undefined) {
  if (tenantId) await executeAsSystem(`delete from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2`, [tenantId, sourceOf(importJobId)]);
}
