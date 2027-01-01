import type { Queryable } from "@/lib/db/query";
import type { Answers, PortalForm } from "@/lib/portals/forms";
import type { PortalSettings } from "@/lib/portals/settings";
import type { SiteDocument, SiteFile } from "@/lib/portals/site-types";
import type { StandIn } from "../people";
import type { Subject, SubmissionRow } from "../submission-row";

// The server half of a pack: what a submission is about and what it becomes in the CRM. The rest of the module calls
// these and knows nothing else about an industry. Every step here can run twice: the worker tries again what failed.

export type PackSite = { tenantId: string; settings: PortalSettings; timeZone: string };
export type Stage = { id: string; name: string; isClosed: boolean; /** Closed without success; `isClosed` alone can also be won. */ isLost?: boolean };
export type Requirement = Pick<SiteDocument, "key" | "name" | "description" | "required"> & { maxMb: number; state: "MISSING" | "SENT" | "ACCEPTED" | "REFUSED" | "EXPIRED"; reason: string | null; /** The form's own file question that answers it, so nobody is asked twice. */ fieldKey: string | null };
export type PackServer = {
  /** Checks what somebody wants to start (or picked in the form) and names it. Throws words for the person. */
  about(site: PackSite, wanted: Subject, client?: Queryable): Promise<{ subject: Subject; title: string }>;
  /** What the answers say it is about. */
  subjectFrom(form: PortalForm, answers: Answers, subject: Subject): Subject;
  /** The record in the CRM: made once, found again on a second try. Null: not enough is known yet. */
  ensureRecord(actor: StandIn, site: PackSite, submission: SubmissionRow, leadId: string): Promise<{ applicationId?: string; opportunityId?: string } | null>;
  /** Sent in: the record moves on when the portal says so. */
  sentIn(actor: StandIn, site: PackSite, submission: SubmissionRow): Promise<void>;
  /** To a stage the portal names (in a programme: the one of the same name). False: it stays, a rule of the stage holds it. */
  moveTo(actor: StandIn, tenantId: string, submission: Pick<SubmissionRow, "applicationId" | "opportunityId">, stageId: string, reason: string, /** Never back, and never out of a closed stage. */ onlyForward?: boolean): Promise<boolean>;
  /** Whether the stage is one of these, or in a programme one of the same name. */
  isStageOf(tenantId: string, stage: Stage, stageIds: string[], client?: Queryable): Promise<boolean>;
  /** Where the records of these submissions stand now. */
  stages(tenantId: string, submissions: SubmissionRow[], client?: Queryable): Promise<Map<string, Stage>>;
  /** Papers asked for besides the form's own questions. */
  requirements(tenantId: string, submission: SubmissionRow, client?: Queryable): Promise<Requirement[]>;
  /** A clean file goes to the record. Returns its id there. */
  fileToRecord?(actor: StandIn, submission: SubmissionRow, file: { id: string; documentTypeId: string; fileName: string }, bytes: Buffer): Promise<string | null>;
  /** Reviews made on the record itself, for files that came from here. */
  reviews?(tenantId: string, submissionIds: string[]): Promise<Array<{ fileId: string; status: "ACCEPTED" | "REFUSED" | "NEW"; reason: string | null }>>;
  recordHref(submission: Pick<SubmissionRow, "applicationId" | "opportunityId">): string | null;
};
export type { SiteFile };
