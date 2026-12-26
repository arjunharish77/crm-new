import { queryAsSystem } from "@/lib/db/query";
import { enqueueExportJob, enqueueImportJob, isTransferInQueue, requeueLostTransfer } from "@/lib/server/job-queue";
import { failStaleImportJob } from "@/lib/server/crm";
import { failStaleExportRequest } from "@/lib/server/exports";
import { MAX_TRANSFER_ATTEMPTS } from "@/lib/server/transfer-limits";

// Round-2 plan wave 3, B4 (worker job "transfers.recoverStale", every 5 minutes). An import or
// export whose lease ran out was being processed when its worker stopped. It is queued again under
// a new job id (an import resumes from its saved progress, an export starts again), or -- after
// MAX_TRANSFER_ATTEMPTS runs -- marked failed and the person who asked is told. Before this, such a
// job stayed "processing" for good.
export async function recoverStaleTransfers(limit = 50) {
  const imports = await queryAsSystem<{ id: string; tenantId: string; attempts: number }>(
    `select id, "tenantId", attempts from "ImportJob" where status = 'PROCESSING' and "leaseExpiresAt" < now() order by "leaseExpiresAt" limit $1`,
    [limit],
  );
  const exports = await queryAsSystem<{ id: string; tenantId: string; attempts: number }>(
    `select id, "tenantId", attempts from "ExportRequest" where status = 'RUNNING' and "leaseExpiresAt" < now() order by "leaseExpiresAt" limit $1`,
    [limit],
  );
  let requeued = 0;
  let failed = 0;
  for (const job of imports) {
    if (job.attempts >= MAX_TRANSFER_ATTEMPTS) {
      await failStaleImportJob(job.id, job.attempts + 1);
      failed++;
    } else {
      await enqueueImportJob(job.id, job.tenantId, job.attempts);
      requeued++;
    }
  }
  for (const request of exports) {
    if (request.attempts >= MAX_TRANSFER_ATTEMPTS) {
      await failStaleExportRequest(request.id, request.attempts + 1);
      failed++;
    } else {
      await enqueueExportJob(request.id, request.tenantId, request.attempts);
      requeued++;
    }
  }
  // Five minutes at "Queued": normally waiting its turn, and then nothing is done. When the push to the
  // queue failed it used to stay there for good (BE-29). After a day it is too late to run it: an old file
  // could overwrite what changed since, so it is marked failed and the person who asked decides.
  const waitingIn = (kind: string, table: string) => `(select '${kind}' as kind, w.id, w."tenantId", w."updatedAt" < now() - interval '1 day' as "tooOld"
      from "${table}" w join "Tenant" t on t.id = w."tenantId" and t.status = 'ACTIVE'
      where w.status = 'QUEUED' and w."updatedAt" < now() - interval '5 minutes' order by w."updatedAt" limit $1)`;
  const waiting = await queryAsSystem<{ kind: "import" | "export"; id: string; tenantId: string | null; tooOld: boolean }>(
    `${waitingIn("import", "ImportJob")} union all ${waitingIn("export", "ExportRequest")}`,
    [limit],
  );
  for (const row of waiting) {
    if (row.tooOld) {
      if (await isTransferInQueue(row.kind, row.id)) continue;
      await (row.kind === "import" ? failStaleImportJob(row.id, 0, true) : failStaleExportRequest(row.id, 0, true));
      failed++;
      continue;
    }
    if (!(await requeueLostTransfer(row.kind, row.id, row.tenantId)).alreadyQueued) requeued++;
  }
  return { requeued, failed };
}
