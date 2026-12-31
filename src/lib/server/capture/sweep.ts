import { executeAsSystem } from "@/lib/db/query";
import { processDue } from "@/lib/server/capture/intake";
import { sweepMeta } from "@/lib/server/capture/meta";
import { sweepSpend } from "@/lib/server/capture/spend";
import { logEvent } from "@/lib/server/logger";

/** The worker's minute for the lead sources. A part that fails doesn't stop the others. */
export async function sweepLeadSources(): Promise<Record<string, unknown>> {
  const started = Date.now(), result: Record<string, unknown> = {};
  const part = async (name: string, run: () => Promise<unknown>) => {
    try { result[name] = await run(); } catch (error) { result[name] = "failed"; logEvent("error", "capture_sweep_failed", { part: name, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }); }
  };
  // What is here already first: a slow answer from Meta mustn't hold up anybody's new lead.
  await part("leads", () => processDue({ until: started + 32_000 }));
  await part("missed", () => sweepMeta(started + 44_000));
  await part("files", closeUploads);
  await part("spend", () => sweepSpend(started + 52_000));
  await part("access", () => executeAsSystem(`delete from "CaptureAccess" where "expiresAt" < now() - interval '1 day'`));
  return result;
}

/** A file whose rows are all done. One whose sending broke off counts as done with the rows that came. */
export const closeUploads = () => executeAsSystem(
  `update "CaptureUpload" u set status = 'DONE', "finishedAt" = now() where (u.status = 'WORKING' or (u.status = 'RECEIVING' and u."createdAt" < now() - interval '1 day'))
      and not exists (select 1 from "CaptureEvent" e where e."uploadId" = u.id and e.status = 'WAITING')`);
