import { createHash } from "node:crypto";
import { execute, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { answersByTarget, newAnswers, type RecordAnswers } from "@/lib/portals/record-answers";
import { packOf } from "@/lib/portals/packs";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { backgroundStep } from "@/lib/server/background-step";
import { recordCapture, saysNothingNew, updateOwnOpportunity, type CaptureOrigin } from "@/lib/server/capture/capture";
import { loadCaptureSettings } from "@/lib/server/capture/settings";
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

/** Later answers on the opportunity of a request, by the workspace's capture rules; what the person said themselves they may correct. */
export async function answersToOpportunity(actor: StandIn, submission: Pick<SubmissionRow, "id" | "tenantId" | "number" | "packKey">, opportunityId: string, values: Record<string, unknown>, isStandIn: (title: string) => boolean) {
  const { tenantId } = submission, afterCommit: CreateUnitOfWork["afterCommit"] = [];
  await withTransaction({ id: actor.id, tenantId }, async (tx) => {
    const origin: CaptureOrigin = { way: "PORTAL", externalId: `submission:${submission.id}`, lenient: true };
    const opportunity = await updateOwnOpportunity({ actor, origin, settings: await loadCaptureSettings(tenantId, tx), unit: { tx, afterCommit }, opportunityId, values, isStandIn });
    if (!opportunity || (await saysNothingNew(tx, tenantId, { opportunityId }, origin.externalId!, opportunity.fields))) return;
    const lead = await queryOne<{ leadId: string | null }>(`select "leadId" from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, opportunityId], tx);
    await recordCapture(tx, { actor, tenantId, origin, leadId: lead?.leadId ?? null, opportunity, note: `Sent in the ${packOf(submission.packKey).words.one} no. ${submission.number}.` });
  });
  for (const hook of afterCommit) await backgroundStep("portal_opportunity_after", async () => { await hook(); }).catch(() => undefined);
}
