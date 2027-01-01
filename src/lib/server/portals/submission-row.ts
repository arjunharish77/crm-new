import { randomUUID } from "node:crypto";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import type { Answers, PortalForm } from "@/lib/portals/forms";
import type { SiteSubmissionState } from "@/lib/portals/site-types";
import type { StaffAnswers } from "@/lib/portals/staff-access";
import { PortalError } from "./errors";
import type { AccountRow, SiteContext } from "./site";

// The submission as the code sees it, its timeline and the daily counts. No rules here.

export type Subject = { programId?: string | null; intakeId?: string | null; courseId?: string | null; opportunityTypeId?: string | null } & Record<string, unknown>;
export type Waiting = { from: "IN_PROGRESS" | "WAITING_CONFIRM" | "REOPENED"; openSections: string[]; reopenNote: string | null; by: string; at: string; /** Sent in by staff for the person. */ staff?: { id: string; name: string } };
export type SubmissionRow = {
  id: string; tenantId: string; portalId: string; accountId: string; isTest: boolean; number: number; packKey: string; formId: string; versionId: string | null; form: PortalForm; title: string; subject: Subject; answers: Answers;
  revision: number; progress: number; lastStep: string | null; /** Which answers staff filled in, never what. */ staffAnswers: StaffAnswers; status: SiteSubmissionState; openSections: string[]; reopenNote: string | null; /** While it waits for a payment: what it was before, and who asked. */ waiting: Waiting | null; backNote: string | null; leadId: string | null; applicationId: string | null; opportunityId: string | null; caseId: string | null; stageId: string | null;
  partnerId: string | null; partnerAccountId: string | null; confirmedAt: Date | null; syncStatus: "DONE" | "PENDING" | "FAILED"; syncAttempts: number; syncWanted: number; requestKey: string | null; submittedAt: Date | null; withdrawnAt: Date | null; createdAt: Date; updatedAt: Date;
};
export const SUBMISSION_COLS = ["id", "tenantId", "portalId", "accountId", "isTest", "number", "packKey", "formId", "versionId", "form", "title", "subject", "answers", "revision", "progress", "lastStep", "staffAnswers", "status", "openSections", "reopenNote", "waiting", "backNote", "leadId", "applicationId",
  "opportunityId", "caseId", "stageId", "partnerId", "partnerAccountId", "confirmedAt", "syncStatus", "syncAttempts", "syncWanted", "requestKey", "submittedAt", "withdrawnAt", "createdAt", "updatedAt"].map((name) => `s."${name}"`).join(", ");

export const submissionNotFound = () => new PortalError("This isn't here, or it belongs to somebody else.", 404);
// Locked with "no key update": a payment that is being written down for it at that moment isn't held up, nor holds it up.
/** Whose it is: the person's own, or for a partner the ones they started. Never by id alone. */
const OWN_SQL = `s."tenantId" = $1 and s."portalId" = $2 and s."isTest" = $3 and case when $4 = 'PARTNER' then s."partnerAccountId" = $5 else s."accountId" = $5 end and ($6::text is null or s.id = $6)`;
type Whose = Pick<AccountRow, "id" | "kind" | "staff">;
// Staff who fill in reach that one submission, whatever else the person has.
const own = (site: Pick<SiteContext, "tenantId" | "portalId" | "isTest">, account: Whose) => [site.tenantId, site.portalId, site.isTest, account.kind, account.id, account.staff?.mode === "FILL" ? account.staff.submissionId ?? "" : null];
export async function ownSubmission(site: Pick<SiteContext, "tenantId" | "portalId" | "isTest">, account: Whose, id: unknown, client?: Queryable, lock = false): Promise<SubmissionRow> {
  const row = typeof id === "string" && id.length <= 64 ? await queryOne<SubmissionRow>(`select ${SUBMISSION_COLS} from "PortalSubmission" s where ${OWN_SQL} and s.id = $7${lock ? " for no key update of s" : ""}`, [...own(site, account), id], client) : null;
  if (!row) throw submissionNotFound();
  return row;
}
export const ownSubmissions = (site: Pick<SiteContext, "tenantId" | "portalId" | "isTest">, account: Whose, client?: Queryable) =>
  query<SubmissionRow>(`select ${SUBMISSION_COLS} from "PortalSubmission" s where ${OWN_SQL} order by s."createdAt" desc limit 200`, own(site, account), client);
export const submissionById = (tenantId: string, id: string, client?: Queryable, lock = false) =>
  queryOne<SubmissionRow>(`select ${SUBMISSION_COLS} from "PortalSubmission" s where s."tenantId" = $1 and s.id = $2${lock ? " for no key update of s" : ""}`, [tenantId, id], client);

export type EventActor = { kind: "PERSON" | "PARTNER" | "STAFF" | "SYSTEM"; id?: string | null; name?: string | null };
export const SYSTEM_ACTOR: EventActor = { kind: "SYSTEM" };
export const actorOfAccount = (account: Pick<AccountRow, "id" | "kind" | "name" | "staff">): EventActor => (account.staff ? { kind: "STAFF", id: account.staff.user.id, name: account.staff.name } : { kind: account.kind, id: account.id, name: account.name });
/** Who works on it: the person, their partner, or a staff member who fills it in for them. */
export type Side = "PERSON" | "PARTNER" | "STAFF";
export const sideOf = (account: Pick<AccountRow, "kind" | "staff">): Side => (account.staff?.mode === "FILL" ? "STAFF" : account.kind);
export type SubmissionEventKind = "STARTED" | "SUBMITTED" | "SUBMITTED_AGAIN" | "WAITING_CONFIRM" | "WAITING_PAYMENT" | "TAKEN_BACK" | "SENT_BACK" | "CONFIRMED" | "WITHDRAWN" | "REOPENED" | "STAGE" | "FILE_UPLOADED" | "FILE_ACCEPTED" | "FILE_REFUSED" | "FILE_UNSAFE" | "FILE_REMOVED" | "PAID" | "REFUNDED" | "CLOSED" | "SYNC_FAILED" | "PDF_MADE" | "REMINDER" | "INTERVIEW_BOOKED" | "INTERVIEW_MOVED" | "INTERVIEW_CANCELLED" | "INTERVIEW_DONE" | "INTERVIEW_MISSED" | "STAFF_FILLED" | "STAFF_LOOKED" | "NEWS";
/** `shown`: also on the person's own timeline. The details never hold an answer. */
export const addEvent = (tx: Queryable | undefined, submission: Pick<SubmissionRow, "id" | "tenantId">, kind: SubmissionEventKind, actor: EventActor, shown: boolean, details: Record<string, unknown> = {}) =>
  execute(`insert into "PortalSubmissionEvent" (id, "tenantId", "submissionId", kind, "isShown", "actorKind", "actorId", "actorName", details) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [randomUUID(), submission.tenantId, submission.id, kind, shown, actor.kind, actor.id ?? null, actor.name ?? null, jsonbParam(details)], tx);

export type CountKind = "VISIT" | "CODE_SENT" | "SIGN_UP" | "SIGN_IN" | "STARTED" | "STEP" | "SUBMITTED" | "PAID";
/** Live only; a number per day with nobody's name. Never fails what it counts. */
export const count = (site: Pick<SiteContext, "tenantId" | "portalId" | "isTest" | "timeZone">, kind: CountKind, key = "") =>
  site.isTest ? Promise.resolve() : execute(`insert into "PortalDailyCount" ("tenantId", "portalId", day, kind, key, count) values ($1, $2, (now() at time zone $5)::date, $3, $4, 1) on conflict ("portalId", day, kind, key) do update set count = "PortalDailyCount".count + 1`, [site.tenantId, site.portalId, kind, key.slice(0, 200), site.timeZone]).then(() => undefined, () => undefined);

/** Files per question that count as an answer: not taken away, not found unsafe, not refused. */
export async function fileCounts(tenantId: string, submissionId: string, client?: Queryable): Promise<Record<string, number>> {
  const rows = await query<{ fieldKey: string; count: number }>(`select "fieldKey", count(*)::int as count from "PortalFile" where "tenantId" = $1 and "submissionId" = $2 and "deletedAt" is null and "scanStatus" not in ('INFECTED', 'FAILED') and "reviewStatus" <> 'REFUSED' group by 1`, [tenantId, submissionId], client);
  return Object.fromEntries(rows.map((row) => [row.fieldKey, row.count]));
}
