import { query, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { readResultSettings, resultKey, type ResultSettings } from "@/lib/capture/results";
import { errorDetail, logEvent } from "@/lib/server/logger";

// Finding results: what "RecordHistory" says happened to a lead or an opportunity since the plan was switched on. Asked
// once right after a save, for that record, and again by the worker for everything: whoever comes first writes the row,
// the other one finds it there ("planId", "leadId", "resultKey").

export type PlanRow = {
  id: string; tenantId: string; sourceId: string | null; connectionId: string; isActive: boolean; settings: ResultSettings; consentBy: string | null; consentAt: Date | null;
  startedAt: Date | null; lastSentAt: Date | null; lastErrorAt: Date | null; lastError: string | null; version: number;
};
export const planRow = (item: Record<string, any>): PlanRow => ({ ...item, settings: readResultSettings(item.settings) }) as PlanRow;

type Look = { recordType?: "LEAD" | "OPPORTUNITY"; recordId?: string; since?: Date };
/** Writes the results of a plan that aren't there yet. Returns how many. */
export async function noticeForPlan(plan: PlanRow, look: Look = {}): Promise<number> {
  if (!plan.isActive || !plan.startedAt || !plan.settings.results.length) return 0;
  const from = look.since && look.since > plan.startedAt ? look.since : plan.startedAt;
  const wanted = plan.settings.results.map((item) => ({
    key: resultKey(item.when), kind: item.when.kind, status: item.when.kind === "STATUS" ? item.when.status : null, stage: item.when.kind === "STAGE" ? item.when.stageId : null, type: item.when.kind === "WON" ? item.when.typeId : null,
    name: item.action?.name || item.name, fixed: item.value.kind === "FIXED" ? item.value.amount : null, amount: item.value.kind === "AMOUNT", since: item.since ?? null,
  }));
  // The ad's own leads: only what happened after the ad brought them. Others: nobody an ad's form ever brought.
  const theirs = (plan.sourceId
    ? `exists (select 1 from "CaptureEvent" e where e."tenantId" = $1 and e."leadId" = l.id and e."sourceId" = $4 and e.status = 'DONE' and e."createdAt" <= h.at)`
    : `$4::text is null and not exists (select 1 from "CaptureEvent" e where e."tenantId" = $1 and e."leadId" = l.id and e.way in ('META', 'GOOGLE_ADS') and e.status <> 'TEST')`)
    // Told already for a double that was merged into this lead.
    + ` and not exists (select 1 from "Lead" m join "AdResult" x on x."leadId" = m.id and x."planId" = $2 and x."resultKey" = r.key and x.status = 'SENT' where m."tenantId" = $1 and m."mergedIntoId" = l.id)`;
  // A record that comes back from the recycle bin is "created" again long after it was made: that is no result.
  const changed = (record: string) => `(h."previousState" is distinct from h.state) and (not h.created or h.at < ${record}."createdAt" + interval '10 minutes')`;
  const start = `greatest($3::timestamptz, coalesce(r.since::timestamptz, $3::timestamptz))`;
  const list = `jsonb_to_recordset($5::jsonb) as r(key text, kind text, status text, stage text, type text, name text, fixed numeric, amount boolean, since text)`;
  const write = (rows: string) => query<{ id: string }>(
    `insert into "AdResult" (id, "tenantId", "planId", "leadId", "opportunityId", "resultKey", "eventName", "happenedAt", value, status, "nextAttemptAt")
     select gen_random_uuid()::text, $1, $2, found."leadId", found."opportunityId", found.key, found.name, found.at, found.value, 'WAITING', now() from (${rows}) found
     on conflict ("planId", "leadId", "resultKey") do nothing returning id`, [plan.tenantId, plan.id, from, plan.sourceId, JSON.stringify(wanted), look.recordId ?? null]);
  let count = 0;
  if (look.recordType !== "OPPORTUNITY" && wanted.some((item) => item.kind === "STATUS")) count += (await write(
    `select distinct on (l.id, r.key) l.id as "leadId", null::text as "opportunityId", r.key, r.name, h.at, r.fixed as value
       from ${list} join "RecordHistory" h on h."tenantId" = $1 and h."recordType" = 'LEAD' and h.at >= ${start} and h.state = crm_lead_status_key(r.status)
       join "Lead" l on l."tenantId" = $1 and l.id = h."recordId"
      where r.kind = 'STATUS' and ($6::text is null or h."recordId" = $6) and ${changed("l")} and ${theirs}
      order by l.id, r.key, h.at`)).length;
  if (look.recordType !== "LEAD" && wanted.some((item) => item.kind !== "STATUS")) count += (await write(
    `select distinct on (l.id, r.key) l.id as "leadId", o.id as "opportunityId", r.key, r.name, h.at, case when r.amount then nullif(least(greatest(o.amount, 0), 999999999999.99), 0) else r.fixed end as value
       from ${list} join "RecordHistory" h on h."tenantId" = $1 and h."recordType" = 'OPPORTUNITY' and h.at >= ${start}
       join "StageDefinition" s on s."tenantId" = $1 and s.id = h.state and ((r.kind = 'STAGE' and s.id = r.stage) or (r.kind = 'WON' and s."isWon" and (r.type is null or s."opportunityTypeId" = r.type)))
       join "Opportunity" o on o."tenantId" = $1 and o.id = h."recordId" join "Lead" l on l."tenantId" = $1 and l.id = o."leadId"
      where ($6::text is null or h."recordId" = $6) and ${changed("o")} and ${theirs}
        -- Moved because its stage was deleted: nobody did well by that (stages-postgres.ts).
        and not exists (select 1 from "OpportunityStageHistory" m where m."tenantId" = $1 and m."opportunityId" = o.id and m."toStageId" = h.state and m."changedAt" between h.at - interval '2 seconds' and h.at + interval '2 seconds' and m.notes like 'Moved because the stage "%" was removed')
      order by l.id, r.key, h.at`)).length;
  return count;
}

export const PLAN_LIVES = `p."isActive" and p."startedAt" is not null and (p."sourceId" is null or exists (select 1 from "CaptureSource" s where s."tenantId" = p."tenantId" and s.id = p."sourceId" and s."archivedAt" is null))`;
export const activePlans = async (tenantId: string) => (await query<Record<string, any>>(`select p.* from "AdResultPlan" p where p."tenantId" = $1 and ${PLAN_LIVES}`, [tenantId])).map(planRow);

/** After a save that changed a lead's status or an opportunity's stage. Never throws: the worker finds what is missed here. */
export async function noticeAdResult(tenantId: string | null | undefined, recordType: "LEAD" | "OPPORTUNITY", recordId: string): Promise<void> {
  if (!tenantId) return;
  try {
    await runInWorkspace(tenantId, async () => {
      if (!(await queryOne(`select 1 as found from "AdResultPlan" where "tenantId" = $1 and "isActive" limit 1`, [tenantId]))) return;
      for (const plan of await activePlans(tenantId)) await noticeForPlan(plan, { recordType, recordId });
    });
  } catch (error) { logEvent("warn", "ad_result_notice_failed", { tenantId, recordType, error: errorDetail(error) }); }
}
