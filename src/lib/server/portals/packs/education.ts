import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { allFields } from "@/lib/portals/forms";
import { ApplicationError, createApplication, reviewApplicationDocument, saveApplicationAnswers, transitionApplication, uploadApplicationDocument } from "@/lib/repositories/applications-postgres";
import { PortalError } from "../errors";
import { answersToRecord, moveOnce } from "../record-answers";
import type { SubmissionRow } from "../submission-row";
import { getTenantTimeZone } from "@/lib/server/date-format";
import type { PackServer, PackSite } from "./types";

// Admissions: a submission is about a programme of the catalogue (and maybe an intake and a course) and becomes an
// application of the lead. Its papers are the programme's checklist.

const same = (name: string) => name.trim().toLowerCase().replace(/[\s-]+/g, " ");
export const mayApplyFor = (site: PackSite, programId: string) => !site.settings.pack.programIds.length || site.settings.pack.programIds.includes(programId);

async function firstStage(tenantId: string, programId: string, client?: Queryable) {
  return queryOne<{ id: string }>(`select id from "ApplicationStage" where "tenantId" = $1 and "programId" = $2 and not "isClosed" and not "isWon" and not "requiresVerifiedDocuments" and not "requiresEligibility" order by "order", name, id limit 1`, [tenantId, programId], client);
}
const recordNow = (tenantId: string, id: string, client?: Queryable) => queryOne<{ id: string; stageId: string; programId: string; intakeId: string | null; courseId: string | null }>(`select id, "stageId", "programId", "intakeId", "courseId" from "Application" where "tenantId" = $1 and id = $2`, [tenantId, id], client);

export const education: PackServer = {
  async about(site, wanted, client) {
    if (!wanted.programId) return { subject: {}, title: "" };
    const program = mayApplyFor(site, wanted.programId) ? await queryOne<{ name: string; university: string }>(
      `select p.name, u.name as university from "Program" p join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId" and u."isActive" where p."tenantId" = $1 and p.id = $2 and p."isActive"`, [site.tenantId, wanted.programId], client) : null;
    if (!program) throw new PortalError("This programme isn't open for applications. Choose another one.", 400, { code: "PROGRAMME_CLOSED", fields: { programId: "Choose another programme" } });
    const intake = wanted.intakeId ? await queryOne<{ name: string }>(`select i.name from "Intake" i where i."tenantId" = $1 and i.id = $2 and i."programId" = $3 and i."isActive" and (i."applicationDeadline" is null or i."applicationDeadline" >= (now() at time zone $4)::date)`, [site.tenantId, wanted.intakeId, wanted.programId, site.timeZone], client) : null;
    if (wanted.intakeId && !intake) throw new PortalError("This intake is closed. Choose another one.", 400, { code: "INTAKE_CLOSED", fields: { intakeId: "Choose another intake" } });
    if (wanted.courseId && !(await queryOne(`select id from "Course" where "tenantId" = $1 and id = $2 and "programId" = $3 and "isActive"`, [site.tenantId, wanted.courseId, wanted.programId], client))) throw new PortalError("Choose another course.", 400, { fields: { courseId: "Choose another course" } });
    return { subject: { programId: wanted.programId, ...(wanted.intakeId ? { intakeId: wanted.intakeId } : {}), ...(wanted.courseId ? { courseId: wanted.courseId } : {}) }, title: [program.name, intake?.name].filter(Boolean).join(", ") };
  },
  subjectFrom(form, answers, subject) {
    const said = (type: "programme" | "intake") => { const field = allFields(form).find((entry) => entry.type === type); return field ? { asked: true, value: typeof answers[field.key] === "string" ? String(answers[field.key]) : null } : { asked: false, value: null }; };
    const programme = said("programme"), intake = said("intake"), programId = programme.value ?? subject.programId ?? null;
    return { ...subject, programId, courseId: programId === subject.programId ? subject.courseId ?? null : null, intakeId: intake.asked ? intake.value : programId === subject.programId ? subject.intakeId ?? null : null };
  },
  async ensureRecord(actor, site, submission, leadId) {
    const { programId, intakeId, courseId } = submission.subject;
    if (submission.applicationId) {
      const record = await recordNow(site.tenantId, submission.applicationId);
      // The intake may still change until it is sent in; the programme can't.
      if (record && record.programId === programId && (record.intakeId ?? null) !== (intakeId ?? null)) await execute(`update "Application" set "intakeId" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [site.tenantId, record.id, intakeId ?? null]);
      return record ? { applicationId: record.id } : null;
    }
    if (!programId) return null;
    // An earlier try may have made it, under another stand-in.
    const made = await queryOne<{ id: string }>(`select id from "Application" where "tenantId" = $1 and "requestKey" = $2 limit 1`, [site.tenantId, submission.id]);
    if (made) return { applicationId: made.id };
    const stage = await firstStage(site.tenantId, programId);
    if (!stage) throw new Error("The programme has no open first stage. Add one under Settings, Programs.");
    const { record } = await createApplication(actor as never, { leadId, programId, stageId: stage.id, courseId: courseId ?? null, intakeId: intakeId ?? null, opportunityId: null, requestKey: submission.id });
    return { applicationId: record.id };
  },
  async sentIn(actor, site, submission) {
    if (!submission.applicationId) return;
    await execute(`update "Application" set "submittedAt" = coalesce("submittedAt", $3), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [site.tenantId, submission.applicationId, submission.submittedAt ?? new Date()]);
    // Before the stage: it may ask for one of these fields.
    const { applicationId } = submission;
    await answersToRecord(submission, (values) => saveApplicationAnswers(actor as never, applicationId, values));
    const wanted = site.settings.pack.submittedStageId;
    if (wanted) await moveOnce(submission, () => education.moveTo(actor, site.tenantId, submission, wanted, "Sent in on the portal", true));
  },
  async moveTo(actor, tenantId, submission, wanted, reason, onlyForward = false) {
    // The portal names a stage of one programme; the others go to the stage of the same name.
    const record = submission.applicationId ? await recordNow(tenantId, submission.applicationId) : null;
    const target = record ? await queryOne<{ id: string; isBack: boolean }>(`select t.id, c."isClosed" or c."isWon" or t."order" < c."order" as "isBack" from "ApplicationStage" c join "ApplicationStage" t on t."tenantId" = c."tenantId" and c.id = $4 join "ApplicationStage" w on w.id = $3 and w."tenantId" = t."tenantId" where t."tenantId" = $1 and t."programId" = $2 and (t.id = w.id or lower(t.name) = lower(w.name)) order by (t.id = w.id) desc limit 1`, [tenantId, record.programId, wanted, record.stageId]) : null;
    if (!record || !target) return false;
    if (target.id === record.stageId) return true;
    if (onlyForward && target.isBack) return false;
    try { await transitionApplication(actor as never, record.id, { expectedStageId: record.stageId, stageId: target.id, reason }); return true; } catch (error) {
      // The stage asks for checked papers, eligibility or a field first: staff move it when that is there.
      if (!(error instanceof ApplicationError)) throw error;
      return false;
    }
  },
  async isStageOf(tenantId, stage, stageIds, client) {
    if (stageIds.includes(stage.id)) return true;
    return !!stageIds.length && !!(await queryOne(`select id from "ApplicationStage" where "tenantId" = $1 and id = any($2::text[]) and lower(name) = lower($3) limit 1`, [tenantId, stageIds, stage.name], client));
  },
  async stages(tenantId, submissions, client) {
    const rows = submissions.length ? await query<{ applicationId: string; id: string; name: string; isClosed: boolean; isLost: boolean }>(`select a.id as "applicationId", s.id, s.name, s."isClosed" or s."isWon" as "isClosed", s."isClosed" and not s."isWon" as "isLost" from "Application" a join "ApplicationStage" s on s.id = a."stageId" and s."tenantId" = a."tenantId" where a."tenantId" = $1 and a.id = any($2::text[])`, [tenantId, submissions.flatMap((entry) => entry.applicationId ?? [])], client) : [];
    const byRecord = new Map(rows.map(({ applicationId, ...stage }) => [applicationId, stage]));
    return new Map(submissions.flatMap((entry) => { const stage = entry.applicationId ? byRecord.get(entry.applicationId) : null; return stage ? [[entry.id, stage] as const] : []; }));
  },
  async requirements(tenantId, submission, client) {
    if (!submission.subject.programId) return [];
    const rows = await query<{ id: string; name: string; description: string | null; isRequired: boolean; verificationStatus: string | null; rejectionReason: string | null; expired: boolean | null }>(
      `select c.id, c.name, c.description, c."isRequired", d."verificationStatus", d."rejectionReason", d."expiryDate" < (now() at time zone $4)::date as expired from "ApplicationChecklist" c
         left join lateral (select x."verificationStatus", x."rejectionReason", x."expiryDate" from "ApplicationDocument" x where x."tenantId" = c."tenantId" and x."applicationId" = $3 and x."checklistItemId" = c.id and x."uploadStatus" = 'UPLOADED' order by x."createdAt" desc, x.id desc limit 1) d on true
        where c."tenantId" = $1 and c."programId" = $2 and c."isActive" order by c."order", c.name, c.id`, [tenantId, submission.subject.programId, submission.applicationId, await getTenantTimeZone(tenantId, client)], client);
    // A checklist belongs to one programme and the form serves many: a question linked to another programme's paper
    // counts for the one of the same name, and so does a question that simply has the paper's name.
    const asked = allFields(submission.form).filter((field) => field.type === "file"), known = new Set(rows.map((row) => row.id)), others = asked.flatMap((field) => (field.documentTypeId && !known.has(field.documentTypeId) ? [field.documentTypeId] : []));
    const names = new Map((rows.length && others.length ? await query<{ id: string; name: string }>(`select id, name from "ApplicationChecklist" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, others], client) : []).map((entry) => [entry.id, same(entry.name)]));
    const taken = new Set<string>(), fieldFor = (row: { id: string; name: string }) => {
      const free = asked.filter((field) => !taken.has(field.key)), found = free.find((field) => field.documentTypeId === row.id) ?? free.find((field) => field.documentTypeId && names.get(field.documentTypeId) === same(row.name)) ?? free.find((field) => !field.documentTypeId && same(field.label) === same(row.name));
      if (found) taken.add(found.key);
      return found?.key ?? null;
    };
    return rows.map((row) => ({
      fieldKey: fieldFor(row), key: row.id, name: row.name, description: row.description, required: row.isRequired, maxMb: 5, reason: row.verificationStatus === "REJECTED" ? row.rejectionReason : null,
      state: !row.verificationStatus ? "MISSING" as const : row.verificationStatus === "REJECTED" ? "REFUSED" as const : row.verificationStatus === "VERIFIED" ? (row.expired ? "EXPIRED" as const : "ACCEPTED" as const) : "SENT" as const,
    }));
  },
  async fileToRecord(actor, submission, file, bytes) {
    if (!submission.applicationId) return null;
    const there = await queryOne<{ id: string }>(`select id from "ApplicationDocument" where "tenantId" = $1 and "applicationId" = $2 and "uploadRequestKey" = $3 limit 1`, [submission.tenantId, submission.applicationId, file.id]);
    if (there) return there.id;
    const active = await queryOne(`select c.id from "ApplicationChecklist" c join "Application" a on a."tenantId" = c."tenantId" and a."programId" = c."programId" where c."tenantId" = $1 and a.id = $2 and c.id = $3 and c."isActive"`, [submission.tenantId, submission.applicationId, file.documentTypeId]);
    return active ? (await uploadApplicationDocument(actor as never, submission.applicationId, { checklistItemId: file.documentTypeId, filename: file.fileName, requestKey: file.id }, bytes)).id : null;
  },
  async reviews(tenantId, submissionIds) {
    return submissionIds.length ? query(`select f.id as "fileId", case d."verificationStatus" when 'VERIFIED' then 'ACCEPTED' when 'REJECTED' then 'REFUSED' else 'NEW' end as status, d."rejectionReason" as reason from "PortalFile" f join "ApplicationDocument" d on d."tenantId" = f."tenantId" and d.id = f."applicationDocumentId"
      where f."tenantId" = $1 and f."submissionId" = any($2::text[]) and f."deletedAt" is null and f."reviewStatus" <> case d."verificationStatus" when 'VERIFIED' then 'ACCEPTED' when 'REJECTED' then 'REFUSED' else 'NEW' end`, [tenantId, submissionIds]) : [];
  },
  recordHref: (submission) => (submission.applicationId ? `/dashboard/applications/${submission.applicationId}` : null),
};

/** A review made on the portal's own screen, written to the application's document as the person who made it. */
export async function reviewOnApplication(user: Record<string, any>, submission: SubmissionRow, applicationDocumentId: string, decision: { accept: boolean; reason: string | null }) {
  const document = await queryOne<{ reviewVersion: number; comments: string | null; expiryDate: string | null }>(`select "reviewVersion", comments, "expiryDate"::text as "expiryDate" from "ApplicationDocument" where "tenantId" = $1 and id = $2`, [submission.tenantId, applicationDocumentId]);
  if (!document) return;
  await reviewApplicationDocument(user as never, submission.applicationId!, applicationDocumentId, { version: document.reviewVersion, status: decision.accept ? "VERIFIED" : "REJECTED", comments: document.comments ?? "", rejectionReason: decision.accept ? "" : decision.reason, expiryDate: document.expiryDate });
}
