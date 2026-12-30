import { query, queryOne } from "@/lib/db/query";
import { FieldRuleError } from "@/lib/field-rules";
import { allFields } from "@/lib/portals/forms";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { logEvent } from "@/lib/server/logger";
import { createOpportunityForTenant, updateOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { answersToOpportunity, answersToRecord, moveOnce, onlyChanged } from "../record-answers";
import type { SubmissionRow } from "../submission-row";
import type { PackServer, PackSite } from "./types";

// Requests of any kind: a form, files and a fee, that become an opportunity of the lead. The type and the stage it
// starts in are the portal's settings, so a workspace of any trade can use it as it is.

const mapped = (submission: SubmissionRow, target: string) => {
  const field = allFields(submission.form).find((entry) => entry.mapTo === target);
  return field ? submission.answers[field.key] : undefined;
};
export const requestTitle = (submission: SubmissionRow, person = "") => {
  const said = mapped(submission, "opportunity.title");
  return (typeof said === "string" && said.trim() ? said.trim() : [submission.form.name, person].filter(Boolean).join(" - ")).slice(0, 200);
};
/** What the answers say about the opportunity itself; what they don't say isn't in it. */
const titleAndAmount = (submission: SubmissionRow): { title?: string; amount?: number } => {
  const amount = mapped(submission, "opportunity.value");
  return { ...(mapped(submission, "opportunity.title") ? { title: requestTitle(submission) } : {}), ...(typeof amount === "number" && amount >= 0 ? { amount } : {}) };
};

async function opportunityType(site: PackSite) {
  // The chosen type, or the workspace's first one, so that a new portal works before anybody opened its settings.
  return queryOne<{ id: string; stageId: string | null }>(
    `select t.id, (select s.id from "StageDefinition" s where s."tenantId" = t."tenantId" and s."opportunityTypeId" = t.id and s."archivedAt" is null and (s.id = $3 or not s."isClosed") order by (s.id = $3) desc nulls last, s."order" limit 1) as "stageId"
       from "OpportunityType" t where t."tenantId" = $1 and t."isActive" order by (t.id = $2) desc nulls last, t."order", t."createdAt" limit 1`, [site.tenantId, site.settings.pack.opportunityTypeId ?? null, site.settings.pack.stageId ?? null]);
}

export const request: PackServer = {
  async about() { return { subject: {}, title: "" }; },
  subjectFrom: (_form, _answers, subject) => subject,
  async ensureRecord(actor, site, submission, leadId) {
    if (submission.opportunityId) {
      const record = await queryOne<{ id: string }>(`select id from "Opportunity" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [site.tenantId, submission.opportunityId]);
      if (record && submission.status === "SUBMITTED") {
        // Only what the person changed since the last time: staff may have put the title or the amount right.
        await onlyChanged(submission, "sentToRequest", titleAndAmount(submission), async (values) => { if (Object.keys(values).length) await updateOpportunityForTenant(actor as never, record.id, values, { stageRules: false }); });
      }
      return record ? { opportunityId: record.id } : null;
    }
    // The opportunity has no key of its own for this, so the one an earlier try made is found by its audit entry.
    const made = await queryOne<{ id: string }>(`select o.id from "AuditLog" a join "Opportunity" o on o."tenantId" = a."tenantId" and o.id = a."entityId" and o."deletedAt" is null where a."tenantId" = $1 and a."entityType" = 'OPPORTUNITY' and a.action = 'PORTAL_REQUEST' and a.after->>'submissionId' = $2 limit 1`, [site.tenantId, submission.id]);
    if (made) return { opportunityId: made.id };
    const type = await opportunityType(site);
    if (!type?.stageId) throw new Error("The workspace has no active opportunity type with an open stage. Choose one in the portal's settings.");
    const lead = await queryOne<{ name: string | null }>(`select name from "Lead" where "tenantId" = $1 and id = $2`, [site.tenantId, leadId]);
    // Both or neither: without the entry a later try would make a second opportunity.
    const afterCommit: Array<() => Promise<unknown>> = [];
    const created = await withTransaction({ id: actor.id, tenantId: site.tenantId }, async (tx) => {
      const opportunity = await createOpportunityForTenant(actor as never, { opportunityTypeId: type.id, stageId: type.stageId, leadId, title: requestTitle(submission, lead?.name ?? ""), amount: titleAndAmount(submission).amount ?? null }, { tx, afterCommit } as never);
      await writeAuditRow(actor as never, { action: "PORTAL_REQUEST", entityType: "OPPORTUNITY", entityId: opportunity.id, after: { submissionId: submission.id } }, tx);
      return opportunity;
    });
    for (const step of afterCommit) await step().catch((error) => logEvent("warn", "portal_request_after_commit", { tenantId: site.tenantId, error: error instanceof Error ? error.message.slice(0, 160) : "" }));
    if (submission.status === "SUBMITTED") await onlyChanged(submission, "sentToRequest", titleAndAmount(submission), async () => undefined);
    return { opportunityId: created.id };
  },
  async sentIn(actor, site, submission) {
    const wanted = site.settings.pack.submittedStageId, { opportunityId } = submission;
    if (!opportunityId) return;
    await answersToRecord(submission, (values) => answersToOpportunity(actor, site.tenantId, opportunityId, values.custom));
    if (wanted) await moveOnce(submission, () => request.moveTo(actor, site.tenantId, submission, wanted, "Sent in on the portal", true));
  },
  async moveTo(actor, tenantId, { opportunityId }, wanted, _reason, onlyForward = false) {
    const record = opportunityId ? await queryOne<{ stageId: string; isBack: boolean | null }>(`select o."stageId", c."isClosed" or s."order" < c."order" as "isBack" from "Opportunity" o left join "StageDefinition" c on c."tenantId" = o."tenantId" and c.id = o."stageId" join "StageDefinition" s on s."tenantId" = o."tenantId" and s."opportunityTypeId" = o."opportunityTypeId" and s.id = $3 and s."archivedAt" is null where o."tenantId" = $1 and o.id = $2 and o."deletedAt" is null`, [tenantId, opportunityId, wanted]) : null;
    if (!record) return false;
    if (record.stageId === wanted) return true;
    if (onlyForward && record.isBack) return false;
    try { await updateOpportunityForTenant(actor as never, opportunityId!, { stageId: wanted }, { stageRules: false }); return true; } catch (error) {
      // A fee has to be paid before that stage: staff move it when that is done.
      if (!(error instanceof FieldRuleError)) throw error;
      return false;
    }
  },
  async isStageOf(_tenantId, stage, stageIds) { return stageIds.includes(stage.id); },
  async stages(tenantId, submissions, client) {
    const rows = submissions.length ? await query<{ recordId: string; id: string; name: string; isClosed: boolean; isLost: boolean }>(`select o.id as "recordId", s.id, s.name, s."isClosed", s."isClosed" and not coalesce(s."isWon", false) as "isLost" from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" and s."tenantId" = o."tenantId" where o."tenantId" = $1 and o."deletedAt" is null and o.id = any($2::text[])`, [tenantId, submissions.flatMap((entry) => entry.opportunityId ?? [])], client) : [];
    const byRecord = new Map(rows.map(({ recordId, ...stage }) => [recordId, stage]));
    return new Map(submissions.flatMap((entry) => { const stage = entry.opportunityId ? byRecord.get(entry.opportunityId) : null; return stage ? [[entry.id, stage] as const] : []; }));
  },
  async requirements() { return []; },
  recordHref: (submission) => (submission.opportunityId ? `/dashboard/opportunities/${submission.opportunityId}` : null),
};
