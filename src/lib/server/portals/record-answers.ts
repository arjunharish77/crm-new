import { createHash } from "node:crypto";
import { execute, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { answersByTarget, newAnswers, type RecordAnswers } from "@/lib/portals/record-answers";
import { customFieldsByRecord, saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import type { StandIn } from "./people";
import type { SubmissionRow } from "./submission-row";

// The answers of a submission in the fields of its record, once it is sent in. When something was opened again and
// sent in a second time, only the answers the person changed go there: staff may have put the others right. What went
// there before is kept as a mark of each answer (`subject.sentToRecord`), never the answer itself.

export async function answersToRecord(submission: SubmissionRow, save: (values: RecordAnswers) => Promise<void>) {
  const print = (value: unknown) => createHash("sha256").update(`${submission.id}:${JSON.stringify(value)}`).digest("hex").slice(0, 24);
  const before = (await queryOne<{ sent: Record<string, string> | null }>(`select subject->'sentToRecord' as sent from "PortalSubmission" where "tenantId" = $1 and id = $2`, [submission.tenantId, submission.id]))?.sent ?? {};
  const { values, sent, any } = newAnswers(answersByTarget(submission.packKey, submission.form, submission.answers), before, print);
  if (!any) return;
  await save(values);
  // Failing here only writes the same answers once more.
  await execute(`update "PortalSubmission" set subject = jsonb_set(subject, '{sentToRecord}', $3::jsonb) where "tenantId" = $1 and id = $2`, [submission.tenantId, submission.id, JSON.stringify(sent)]);
}

/**
 * Saves the values whose answer changed since the last time they went to the CRM, for a lead's own fields and an
 * opportunity's title and amount. `mark` names them in `subject`. `save` says false when nothing was written.
 */
export async function onlyChanged(submission: Pick<SubmissionRow, "id" | "tenantId">, mark: "sentToLead" | "sentToRequest", now: Record<string, unknown>, save: (values: Record<string, unknown>) => Promise<boolean | void>): Promise<void> {
  const print = (value: unknown) => createHash("sha256").update(`${submission.id}:${JSON.stringify(value)}`).digest("hex").slice(0, 24);
  const before = (await queryOne<{ sent: Record<string, string> | null }>(`select subject->$3 as sent from "PortalSubmission" where "tenantId" = $1 and id = $2`, [submission.tenantId, submission.id, mark]))?.sent ?? {};
  const marks = Object.fromEntries(Object.entries(now).map(([key, value]) => [key, print(value)])), values = Object.fromEntries(Object.entries(now).filter(([key]) => marks[key] !== before[key]));
  if ((await save(values)) === false || !Object.keys(values).length) return;
  await execute(`update "PortalSubmission" set subject = jsonb_set(subject, array[$3::text], $4::jsonb) where "tenantId" = $1 and id = $2`, [submission.tenantId, submission.id, mark, JSON.stringify({ ...before, ...marks })]);
}
/** To the stage for what was sent in: forward only, never out of a closed one, and once. After that staff decide. */
export async function moveOnce(submission: SubmissionRow, move: () => Promise<boolean>): Promise<void> {
  if (submission.subject.movedIn || !(await move())) return;
  await execute(`update "PortalSubmission" set subject = jsonb_set(subject, '{movedIn}', 'true') where "tenantId" = $1 and id = $2`, [submission.tenantId, submission.id]);
}

/** Written for the person, so without anybody's field rights; an answer the field can't hold stays with the submission only. */
export async function answersToOpportunity(actor: StandIn, tenantId: string, opportunityId: string, custom: Record<string, unknown>) {
  if (!Object.keys(custom).length) return;
  await withTransaction({ id: actor.id, tenantId }, async (tx) => {
    const record = await queryOne<{ typeId: string }>(`select "opportunityTypeId" as "typeId" from "Opportunity" where "tenantId" = $1 and id = $2 and "deletedAt" is null for update`, [tenantId, opportunityId], tx);
    if (!record) return;
    const read = async () => (await customFieldsByRecord(tenantId, "OPPORTUNITY", [opportunityId], tx)).get(opportunityId)?.customFields ?? {};
    const was = await read();
    await saveCustomFieldValues(tenantId, "OPPORTUNITY", opportunityId, record.typeId, custom, tx, { skipInvalid: true, rules: { enforce: false } });
    const now = await read(), diff = Object.fromEntries([...new Set([...Object.keys(was), ...Object.keys(now)])].filter((key) => JSON.stringify(was[key] ?? null) !== JSON.stringify(now[key] ?? null)).map((key) => [`customFields.${key}`, { before: was[key] ?? null, after: now[key] ?? null }]));
    if (!Object.keys(diff).length) return;
    await execute(`update "Opportunity" set "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, opportunityId], tx);
    await writeAuditRow({ ...actor } as never, { action: "UPDATE", entityType: "OPPORTUNITY", entityId: opportunityId, before: { customFields: was }, after: { customFields: now }, diff }, tx);
  });
}
