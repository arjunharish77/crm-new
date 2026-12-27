import { query, queryOne, execute, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { heldRecords } from "@/lib/server/recycle-bin";
import { assertLeadAction, assertOpportunityRecordsAction } from "@/lib/server/template-access";
import { deleteLeadsForTenant } from "@/lib/repositories/leads-postgres";
import { deleteOpportunitiesForTenant } from "@/lib/repositories/opportunities-postgres";
import { importCreatedIds, type UndoKept, type UndoPlan, type UndoStep } from "@/lib/import-undo";

// Undo an import (27 Dec 2026): the leads or opportunities one import CREATED go to the recycle bin,
// where an admin can restore them for 30 days. Its row report says which records those are.
//   - Kept: a record a person has worked on since (changed it, noted it, called, wrote, got a reply...),
//     and a lead that opportunities or commission entries still hang on.
//   - Records the import only updated stay as they are: what they held before isn't kept anywhere.
// A large import is undone in steps: each request works for a few seconds and says where to go on.

type UndoUser = AuditWriter & { [key: string]: any };
type Module = "LEAD" | "OPPORTUNITY";
type Job = { id: string; module: string; filePath: string | null; status: string; stats: Record<string, unknown> | null; report: unknown; createdAt: string };

const FINISHED = new Set(["COMPLETED", "COMPLETED_WITH_ERRORS", "CANCELLED", "FAILED"]);
const BATCH = 500;
const STEP_MS = 12_000;
/** What the CRM does by itself doesn't count as work on the record. */
const AUTOMATIC = ["AUTOMATION", "JOURNEY", "ASSIGNMENT_RULE", "SYSTEM", "RETENTION"];

export class ImportUndoError extends Error {
  constructor(public readonly userMessage: string) { super("IMPORT_NOT_UNDOABLE"); }
}

/** SQL: this change source is a person, an app, a call or a message, and not the CRM's own work or import $4. */
const byOthers = (source: string) => `(coalesce(${source}->>'kind', 'USER') <> all($3::text[]) and not (coalesce(${source}->>'kind', '') = 'IMPORT' and coalesce(${source}->>'id', '') = $4))`;

/** Of `ids`, those somebody has worked on since import `jobId` made them. */
async function workedOn(tenantId: string, module: Module, jobId: string, ids: string[], client?: Queryable): Promise<Set<string>> {
  const link = module === "LEAD" ? "leadId" : "opportunityId";
  const note = module === "LEAD" ? "leadReferenceId" : "opportunityReferenceId";
  const related = module === "LEAD" ? "relatedLeadId" : "relatedOpportunityId";
  const audit = `case when jsonb_typeof(a.metadata->'source') = 'object' then a.metadata->'source' when a.metadata->>'source' = 'distribution_engine' then '{"kind":"ASSIGNMENT_RULE"}'::jsonb end`;
  const rows = await query<{ id: string }>(
    `select a."entityId" as id from "AuditLog" a
      where a."tenantId" = $1 and a."entityType" = '${module}' and a."entityId" = any($2::text[]) and a.action not in ('CREATE', 'VIEW', 'EXPORT') and ${byOthers(`(${audit})`)}
     union select x."${link}" from "Activity" x where x."tenantId" = $1 and x."${link}" = any($2::text[]) and (${byOthers(`x."createdSource"`)} or (x."updatedBy" is not null and ${byOthers(`x."updatedSource"`)}))
     union select n."${note}" from "Note" n where n."tenantId" = $1 and n."${note}" = any($2::text[])
     union select t."${link}" from "Task" t where t."tenantId" = $1 and t."${link}" = any($2::text[])
        and (t.status = 'COMPLETED' or exists (select 1 from "AuditLog" a where a."tenantId" = $1 and a."entityType" = 'TASK' and a."entityId" = t.id and ${byOthers(`(${audit})`)}))
     union select c."${related}" from "Case" c where c."tenantId" = $1 and c."${related}" = any($2::text[])
     union select p."${link}" from "Application" p where p."tenantId" = $1 and p."${link}" = any($2::text[])
     union select d."${link}" from "CallDisposition" d where d."tenantId" = $1 and d."${link}" = any($2::text[])
     union select f."${link}" from "FormSubmission" f where f."tenantId" = $1 and f."${link}" = any($2::text[])
     union select m."mergedIntoId" from "${module === "LEAD" ? "Lead" : "Opportunity"}" m where m."tenantId" = $1 and m."mergedIntoId" = any($2::text[])`,
    [tenantId, ids, AUTOMATIC, jobId], client,
  );
  return new Set(rows.map((row) => String(row.id)));
}

async function undoableJob(user: UndoUser, jobId: string): Promise<{ job: Job; module: Module; tenantId: string; ids: string[] }> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const job = await queryOne<Job>(
    `select id, module, "filePath", status, stats, report, "createdAt" from "ImportJob" where id = $1 and "tenantId" = $2`, [jobId, user.tenantId]);
  if (!job) throw new Error("IMPORT_NOT_FOUND");
  if (job.module !== "LEAD" && job.module !== "OPPORTUNITY") throw new ImportUndoError("Only imports of leads and opportunities can be undone.");
  if (!FINISHED.has(job.status)) throw new ImportUndoError("This import hasn't finished, so there is nothing to undo yet.");
  const ids = importCreatedIds(job.report);
  if (!ids.length) throw new ImportUndoError(Number(job.stats?.created ?? 0) > 0
    ? "This import is from before the CRM kept a list of what each import created, so it can't be undone here."
    : "This import didn't create any records, so there is nothing to undo.");
  if (job.module === "LEAD") assertLeadAction(user as never, "delete");
  return { job, module: job.module, tenantId: user.tenantId, ids };
}

async function standing(tenantId: string, module: Module, ids: string[]) {
  const rows = await query<{ id: string }>(`select id from "${module === "LEAD" ? "Lead" : "Opportunity"}" where "tenantId" = $1 and id = any($2::text[]) and "mergedIntoId" is null`, [tenantId, ids]);
  return rows.map((row) => String(row.id));
}

const batches = (ids: string[]) => Array.from({ length: Math.ceil(ids.length / BATCH) }, (_, index) => ids.slice(index * BATCH, (index + 1) * BATCH));

/** What undoing would do, counted now. Changes nothing. */
export async function planImportUndo(user: UndoUser, jobId: string): Promise<UndoPlan> {
  const { job, module, tenantId, ids } = await undoableJob(user, jobId);
  const kept: UndoKept = { worked: 0, linked: 0 };
  let remove = 0;
  for (const batch of batches(ids)) {
    const there = await standing(tenantId, module, batch);
    if (!there.length) continue;
    if (module === "OPPORTUNITY") await assertOpportunityRecordsAction(user as never, "delete", there);
    const worked = await workedOn(tenantId, module, job.id, there);
    const free = there.filter((id) => !worked.has(id));
    const held = free.length ? await withTransaction(user as never, (tx) => heldRecords(tx, module, free)) : new Map();
    kept.worked += worked.size;
    kept.linked += held.size;
    remove += free.length - held.size;
  }
  return {
    module, fileName: job.filePath ? String(job.filePath) : null, createdAt: job.createdAt, created: ids.length, remove, kept,
    gone: ids.length - remove - kept.worked - kept.linked,
    updated: Number(job.stats?.updated ?? 0) || 0,
    unlisted: Math.max(0, (Number(job.stats?.created ?? 0) || 0) - ids.length),
  };
}

/** Undoes from the `from`th created record on, for a few seconds; `next` is where to go on, null when done. */
export async function undoImport(user: UndoUser, jobId: string, from = 0): Promise<UndoStep> {
  const { job, module, tenantId, ids } = await undoableJob(user, jobId);
  const until = Date.now() + STEP_MS;
  const kept: UndoKept = { worked: 0, linked: 0 };
  let removed = 0;
  let next = Math.max(0, Math.min(ids.length, Math.trunc(from) || 0));
  while (next < ids.length) {
    const batch = ids.slice(next, next + BATCH);
    const there = await standing(tenantId, module, batch);
    if (there.length) {
      if (module === "OPPORTUNITY") await assertOpportunityRecordsAction(user as never, "delete", there);
      const worked = await workedOn(tenantId, module, job.id, there);
      const free = there.filter((id) => !worked.has(id));
      const result = free.length ? await (module === "LEAD" ? deleteLeadsForTenant : deleteOpportunitiesForTenant)(user as never, free) : { deleted: 0, failed: [] };
      kept.worked += worked.size;
      kept.linked += result.failed.filter((failure) => failure.reason !== "Not found").length;
      removed += result.deleted;
      // Saved with every batch, so the history is right even when the page is closed half-way.
      if (result.deleted) await execute(
        `update "ImportJob" set stats = coalesce(stats, '{}'::jsonb) || jsonb_build_object('undone', coalesce((stats->>'undone')::int, 0) + $3::int), "updatedAt" = now() where id = $1 and "tenantId" = $2`,
        [job.id, tenantId, result.deleted]);
    }
    next += batch.length;
    if (Date.now() >= until) break;
  }
  if (removed) await writeAuditRow(user, { action: "UPDATE", entityType: "IMPORT_JOB", entityId: job.id, diff: { undone: { removed, keptWorkedOn: kept.worked, keptLinked: kept.linked } } });
  return { removed, kept, next: next < ids.length ? next : null };
}

