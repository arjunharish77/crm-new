import { z } from "zod";
import { execute, query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { answerText, idsIn, type AnswerNames } from "@/lib/portals/answer-words";
import { allFields } from "@/lib/portals/forms";
import { packOf } from "@/lib/portals/packs";
import { templateAllows } from "@/lib/template-actions";
import { isLeadNameHidden, shownPerson } from "./person-access";
import { hideContactsInText, isFieldHidden, maskFormAnswers } from "@/lib/server/record-privacy";
import { assertPortals, mayUsePortals, submissionScopeSql, type PortalUser } from "./access";
import { PortalError, portalInputError } from "./errors";
import { fileById, filesOf, openFile, shownFile, type FileRow } from "./files";
import { accountPageLink, tellPerson } from "./mail";
import { answerQuestion, mirrorCaseReplies } from "./messages";
import { packServer } from "./packs";
import { reviewOnApplication } from "./packs/education";
import { chargesForSubmission, closeSubmissionPayments } from "./payments/charges";
import { closePagesAtGateway } from "./payments/orders";
import { statusOf } from "./page";
import { siteForPortal } from "./site";
import { mayFillIn, mayMakeLinks, whyNot } from "./staff-session";
import { addEvent, SUBMISSION_COLS, submissionById, type SubmissionRow } from "./submission-row";
import { answersShown } from "./submissions";
import { accountById, markForSync, portalInfo, syncSubmission } from "./sync";

// What staff see and do with what people sent in. Whose submissions somebody may open follows the lead (access.ts);
// fields of the lead that are hidden from them are hidden here too.

const PAGE = 50;
export const LIST_STATES = ["OPEN", "IN_PROGRESS", "WAITING_CONFIRM", "WAITING_PAYMENT", "SUBMITTED", "REOPENED", "WITHDRAWN", "CLOSED", "FILES", "QUESTIONS", "TROUBLE", "ALL"] as const;
const FILES_SQL = `exists (select 1 from "PortalFile" f where f."tenantId" = $1 and f."submissionId" = s.id and f."deletedAt" is null and f."scanStatus" in ('CLEAN', 'NOT_SCANNED') and f."reviewStatus" = 'NEW')`;
const QUESTIONS_SQL = `exists (select 1 from "PortalMessage" m where m."tenantId" = $1 and m."submissionId" = s.id and m."from" = 'PERSON' and m."readAt" is null)`;
const STATE_SQL: Record<(typeof LIST_STATES)[number], string> = {
  OPEN: `s.status in ('SUBMITTED', 'REOPENED', 'WAITING_CONFIRM', 'WAITING_PAYMENT')`, IN_PROGRESS: `s.status = 'IN_PROGRESS'`, WAITING_CONFIRM: `s.status = 'WAITING_CONFIRM'`, WAITING_PAYMENT: `s.status = 'WAITING_PAYMENT'`, SUBMITTED: `s.status = 'SUBMITTED'`, REOPENED: `s.status = 'REOPENED'`, WITHDRAWN: `s.status = 'WITHDRAWN'`, CLOSED: `s.status = 'CLOSED'`,
  FILES: `s.status <> 'IN_PROGRESS' and ${FILES_SQL}`, QUESTIONS: QUESTIONS_SQL, TROUBLE: `s."syncStatus" = 'FAILED'`, ALL: "true",
};
export type StaffSubmission = {
  id: string; number: number; portalId: string; portalName: string; packKey: string; title: string; formName: string; person: { id: string; name: string; email: string | null; phone: string | null }; status: SubmissionRow["status"]; stage: string | null; progress: number; isTest: boolean;
  leadId: string | null; recordHref: string | null; ownerName: string | null; partnerName: string | null; newFiles: number; questions: number; hasTrouble: boolean; submittedAt: Date | null; createdAt: Date; updatedAt: Date;
};
const LIST_FROM = `from "PortalSubmission" s join "PortalAccount" a on a."tenantId" = $1 and a.id = s."accountId" join "Portal" po on po."tenantId" = $1 and po.id = s."portalId" and po.status <> 'ARCHIVED'
  left join "Lead" l on l."tenantId" = $1 and l.id = s."leadId" left join "User" o on o."tenantId" = $1 and o.id = l."ownerId" left join "PartnerProfile" pp on pp."tenantId" = $1 and pp.id = s."partnerId"`;
const like = (text: string) => `%${text.replace(/[\\%_]/g, (sign) => `\\${sign}`)}%`;

export async function listSubmissions(user: PortalUser, params: URLSearchParams, all?: number, ids?: string[]) {
  const tenantId = await assertPortals(user), values: unknown[] = [tenantId], where = [`s."tenantId" = $1`];
  const add = (sql: (at: string) => string, value: unknown) => { values.push(value); where.push(sql(`$${values.length}`)); };
  add((at) => `s."isTest" = ${at}`, params.get("test") === "1");
  if (params.get("portalId")) add((at) => `s."portalId" = ${at}`, params.get("portalId"));
  if (params.get("leadId")) add((at) => `s."leadId" = ${at}`, params.get("leadId"));
  if (params.get("programId")) add((at) => `s.subject->>'programId' = ${at}`, params.get("programId"));
  if (ids) add((at) => `s.id = any(${at}::text[])`, ids);
  const search = params.get("q")?.trim().slice(0, 100);
  if (search) {
    // What is hidden from somebody can't be found out by searching for it either.
    const columns = [...(isLeadNameHidden(user) ? [] : ["a.name"]), ...(isFieldHidden(user as never, "leads", "email") ? [] : ["a.email"]), ...(isFieldHidden(user as never, "leads", "phone") ? [] : ["a.phone"]), "s.title", "s.number::text"];
    add((at) => `(${columns.map((column) => `${column} ilike ${at}`).join(" or ")})`, like(search));
  }
  where.push(submissionScopeSql(user, values));
  const base = where.join(" and "), state = LIST_STATES.find((entry) => entry === params.get("state")) ?? "ALL";
  const page = Math.max(1, Math.min(10_000, Number(params.get("page")) || 1)), limit = all ?? PAGE;
  const [rows, counts] = await Promise.all([
    query<any>(`select ${SUBMISSION_COLS}, a.name as "personName", a.email as "personEmail", a.phone as "personPhone", po.name as "portalName", o.name as "ownerName", pp."legalBusinessName" as "partnerName",
        (select count(*)::int from "PortalFile" f where f."tenantId" = $1 and f."submissionId" = s.id and f."deletedAt" is null and f."scanStatus" in ('CLEAN', 'NOT_SCANNED') and f."reviewStatus" = 'NEW') as "newFiles",
        (select count(*)::int from "PortalMessage" m where m."tenantId" = $1 and m."submissionId" = s.id and m."from" = 'PERSON' and m."readAt" is null) as questions
      ${LIST_FROM} where ${base} and ${STATE_SQL[state]} order by coalesce(s."submittedAt", s."updatedAt") desc, s.id limit ${limit} offset ${all ? 0 : (page - 1) * PAGE}`, values),
    all ? Promise.resolve([]) : query<Record<string, number>>(`select ${LIST_STATES.map((entry) => `count(*) filter (where ${STATE_SQL[entry]})::int as "${entry}"`).join(", ")} ${LIST_FROM} where ${base}`, values),
  ]);
  const byPack = new Map<string, SubmissionRow[]>();
  for (const row of rows) byPack.set(row.packKey, [...(byPack.get(row.packKey) ?? []), row]);
  const stages = new Map((await Promise.all([...byPack].map(([key, list]) => packServer(key).stages(tenantId, list)))).flatMap((entry) => [...entry]));
  const submissions = rows.map((row): StaffSubmission => ({
    id: row.id, number: row.number, portalId: row.portalId, portalName: row.portalName, packKey: row.packKey, title: row.title, formName: row.form.name, person: { id: row.accountId, ...shownPerson(user, { name: row.personName, email: row.personEmail, phone: row.personPhone }) }, status: row.status, stage: stages.get(row.id)?.name ?? null, progress: row.progress, isTest: row.isTest,
    leadId: row.leadId, recordHref: packServer(row.packKey).recordHref(row), ownerName: row.ownerName, partnerName: row.partnerName, newFiles: row.newFiles, questions: row.questions, hasTrouble: row.syncStatus === "FAILED", submittedAt: row.submittedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
  }));
  return { submissions, counts: counts[0] ?? {}, total: counts[0]?.[state] ?? submissions.length, page, pageSize: PAGE, can: { manage: mayUsePortals(user, "full"), fill: !user.isImpersonating && mayFillIn(user), signInLink: mayMakeLinks(user) } };
}

/** Names of the programmes and intakes in some answers. */
export async function answerNames(tenantId: string, rows: Array<Pick<SubmissionRow, "form" | "answers">>) {
  const ids = rows.map((row) => idsIn(allFields(row.form), row.answers)), programmes = ids.flatMap((entry) => entry.programmes), intakes = ids.flatMap((entry) => entry.intakes);
  const read = async (table: "Program" | "Intake", list: string[]) => new Map(list.length ? (await query<{ id: string; name: string }>(`select id, name from "${table}" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, [...new Set(list)]])).map((entry) => [entry.id, entry.name] as const) : []);
  const [programmeNames, intakeNames] = await Promise.all([read("Program", programmes), read("Intake", intakes)]);
  return { programmes: programmeNames, intakes: intakeNames };
}

/** The answers as this person may see them: a question that fills a field hidden from them is hidden too. */
export function sectionsFor(user: PortalUser, row: Pick<SubmissionRow, "form" | "answers">, names: AnswerNames, files: Array<Pick<FileRow, "fieldKey" | "fileName">>) {
  const leadField = new Map(allFields(row.form).map((field) => [field.key, field.mapTo?.replace(/^lead\.(custom\.)?/, "").replace(/^(first|last)Name$/, "name")]));
  const recordField = new Map(allFields(row.form).flatMap((field) => { const [, record, key] = /^(application|opportunity)\.custom\.(.+)$/.exec(field.mapTo ?? "") ?? []; return key ? [[field.key, isFieldHidden(user as never, record === "application" ? "applications" : "opportunities", key)] as const] : []; }));
  const answers = Object.fromEntries(Object.entries(maskFormAnswers(user as never, row.answers, (key) => leadField.get(key) ?? null)).map(([key, value]) => [key, recordField.get(key) ? null : value])), isHidden = (key: string) => answers[key] === null && (row.answers[key] ?? null) !== null;
  return answersShown(row.form, row.answers).map((step) => ({ id: step.id, title: step.title, fields: step.fields.map(({ field }) => ({ key: field.key, label: field.label, type: field.type, text: field.type === "file" ? files.filter((file) => file.fieldKey === field.key).map((file) => file.fileName).join(", ") || null : answerText(field, answers[field.key], names), isHidden: isHidden(field.key) })) }));
}

/** One this person may open, or "isn't here". */
export async function openSubmission(user: PortalUser, id: string): Promise<SubmissionRow> {
  const tenantId = await assertPortals(user), values: unknown[] = [tenantId, id], scope = submissionScopeSql(user, values);
  const row = await queryOne<SubmissionRow>(`select ${SUBMISSION_COLS} from "PortalSubmission" s where s."tenantId" = $1 and s.id = $2 and ${scope}`, values);
  if (!row) throw new PortalError("This submission doesn't exist, or you don't have access to it.", 404);
  return row;
}
const EVENTS_SHOWN = 200;
export async function submissionForStaff(user: PortalUser, id: string) {
  const row = await openSubmission(user, id), { tenantId } = row, pack = packServer(row.packKey);
  const [portal, account, files, papers, stages, events, charges, owner, sync] = await Promise.all([
    portalInfo(tenantId, row.portalId), accountById(tenantId, row.accountId), filesOf(tenantId, [row.id]), pack.requirements(tenantId, row), pack.stages(tenantId, [row]),
    query<{ id: string; kind: string; actorKind: string; actorName: string | null; details: Record<string, unknown>; createdAt: Date }>(`select id, kind, "actorKind", "actorName", details, "createdAt" from "PortalSubmissionEvent" where "tenantId" = $1 and "submissionId" = $2 order by "createdAt" desc limit ${EVENTS_SHOWN}`, [tenantId, row.id]),
    chargesForSubmission(null, tenantId, row.id),
    row.leadId ? queryOne<{ name: string | null; ownerName: string | null }>(`select l.name, u.name as "ownerName" from "Lead" l left join "User" u on u.id = l."ownerId" and u."tenantId" = l."tenantId" where l."tenantId" = $1 and l.id = $2 and l."deletedAt" is null`, [tenantId, row.leadId]) : null,
    queryOne<{ syncError: string | null; nextSyncAt: Date | null; partnerName: string | null; hasInterviews: boolean }>(`select s."syncError", s."nextSyncAt", p."legalBusinessName" as "partnerName", exists (select 1 from "PortalInterview" i where i."tenantId" = s."tenantId" and i."submissionId" = s.id) as "hasInterviews" from "PortalSubmission" s left join "PartnerProfile" p on p."tenantId" = s."tenantId" and p.id = s."partnerId" where s."tenantId" = $1 and s.id = $2`, [tenantId, row.id]),
  ]);
  if (!portal || !account) throw new PortalError("This submission doesn't exist, or you don't have access to it.", 404);
  const stage = stages.get(row.id), nameHidden = isLeadNameHidden(user), names = await answerNames(tenantId, [row]), isOn = account.status === "ACTIVE" && !user.isImpersonating, sections = sectionsFor(user, row, names, files);
  return {
    submission: {
      id: row.id, number: row.number, title: row.title, formName: row.form.name, packKey: row.packKey, words: packOf(row.packKey).words, portal: { id: portal.id, name: portal.name }, isTest: row.isTest, status: row.status, stage: stage?.name ?? null, shownStatus: statusOf(portal, row, stage), progress: row.progress,
      submittedAt: row.submittedAt, createdAt: row.createdAt, updatedAt: row.updatedAt, openSections: row.openSections, reopenNote: row.reopenNote, backNote: row.backNote, partnerName: sync?.partnerName ?? null, confirmedAt: row.confirmedAt,
      lead: owner && row.leadId ? { id: row.leadId, name: nameHidden ? null : owner.name, ownerName: owner.ownerName } : null, recordHref: pack.recordHref(row), trouble: row.syncStatus === "FAILED" ? { message: hideContactsInText(user as never, sync?.syncError ?? "") } : null, waiting: row.syncStatus === "PENDING",
    },
    person: { id: account.id, ...shownPerson(user, account), emailVerified: !!account.emailVerifiedAt, phoneVerified: !!account.phoneVerifiedAt, status: account.status, createdAt: account.createdAt },
    // Who filled in an answer for the person, when it wasn't them.
    sections: sections.map((section) => ({ ...section, fields: section.fields.map((field) => ({ ...field, filledBy: row.staffAnswers[field.key]?.name ?? null })) })),
    steps: row.form.steps.map((step) => ({ id: step.id, title: step.title })),
    files: files.map((file) => ({ ...shownFile(file), label: labelOf(row, file, papers), byteSize: file.byteSize, contentType: file.contentType, scanStatus: file.scanStatus, reviewStatus: file.reviewStatus, canOpen: file.scanStatus === "CLEAN" || (row.isTest && file.scanStatus === "NOT_SCANNED"), inRecord: !!file.applicationDocumentId })),
    papers: papers.map(({ key, name, required, state, reason, fieldKey }) => ({ key, name, required, state, reason, hasFile: files.some((file) => file.fieldKey === `doc:${key}` || (!!fieldKey && file.fieldKey === fieldKey)) })), charges,
    events: events.map((event) => ({ ...event, actorName: nameHidden && event.actorKind === "PERSON" ? null : event.actorName })), interviews: { shown: portal.settings.interviews.on || !!sync?.hasInterviews, canBook: portal.settings.interviews.on && !!row.submittedAt && !["WITHDRAWN", "CLOSED"].includes(row.status) }, can: { manage: mayUsePortals(user, "full"), fill: isOn && mayFillIn(user) && ["IN_PROGRESS", "REOPENED"].includes(row.status), signInLink: isOn && mayMakeLinks(user), export: templateAllows(user as never, "leads", "export") },
    // Looking at the portal as this person: null when they may, else why not.
    noView: isOn ? await whyNot(user, "VIEW", account, row.id) : account.status !== "ACTIVE" ? "This person can't sign in, so there is nothing to look at." : "You are signed in as somebody else.",
  };
}
const labelOf = (row: SubmissionRow, file: FileRow, papers: Array<{ key: string; name: string }>) =>
  file.fieldKey.startsWith("doc:") ? papers.find((paper) => paper.key === file.fieldKey.slice(4))?.name ?? "Document" : allFields(row.form).find((field) => field.key === file.fieldKey)?.label ?? "File";

const reopenInput = z.object({ sections: z.array(z.string().max(64)).min(1, "Choose at least one section").max(60), note: z.string().trim().min(1, "Say what has to change").max(2000) });
/** Sections the person can change again; what they see is the note. */
export async function reopenSubmission(user: PortalUser, id: string, raw: unknown) {
  const checked = reopenInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const row = await openSubmission(user, id), known = new Set(row.form.steps.map((step) => step.id)), sections = [...new Set(checked.data.sections)].filter((step) => known.has(step));
  if (!sections.length) throw new PortalError("Choose at least one section.");
  await withTransaction({ id: user.id, tenantId: row.tenantId }, async (tx) => {
    const now = await submissionById(row.tenantId, row.id, tx, true);
    if (!now || !["SUBMITTED", "REOPENED"].includes(now.status)) throw new PortalError(now?.status === "IN_PROGRESS" ? "It hasn't been sent in yet, so everything can still be changed." : now?.status === "WAITING_PAYMENT" ? "It isn't sent in yet: it waits for the payment. The person can still take it back to change something." : "This can't be opened again.", 409);
    await execute(`update "PortalSubmission" set status = 'REOPENED', "openSections" = $3::jsonb, "reopenNote" = $4, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, JSON.stringify(sections), checked.data.note], tx);
    await addEvent(tx, row, "REOPENED", { kind: "STAFF", id: user.id, name: user.name ?? user.email ?? null }, true, { note: checked.data.note, sections });
  });
  await tell(row, "REOPENED", (words) => ({ subject: `Something to change in your ${words} no. ${row.number}`, lines: ["Please look at this again and send it in once more:", checked.data.note], key: `reopened.${row.id}.${Date.now()}`, detail: "please change something" }));
}
async function tell(row: SubmissionRow, what: "REOPENED" | "DOCUMENT", message: (words: string) => { subject: string; lines: string[]; key: string; detail: string }) {
  const [site, account] = await Promise.all([siteForPortal(row.tenantId, row.portalId, row.isTest), accountById(row.tenantId, row.accountId)]);
  if (site && account) await tellPerson(site, account, { ...message(packOf(row.packKey).words.one), news: what, submission: row, link: accountPageLink(site, row.id) }).catch(() => undefined);
}

async function staffFile(user: PortalUser, id: string, fileId: string) {
  const row = await openSubmission(user, id), file = await fileById(row.tenantId, fileId);
  if (!file || file.submissionId !== row.id || file.deletedAt) throw new PortalError("This file isn't there any more.", 404);
  return { row, file };
}
export async function openStaffFile(user: PortalUser, id: string, fileId: string): Promise<Response> {
  const { row, file } = await staffFile(user, id, fileId);
  return openFile(file, row.isTest);
}
const reviewInput = z.object({ accept: z.boolean(), reason: z.string().trim().max(1000).nullish() }).refine((value) => value.accept || !!value.reason, { path: ["reason"], message: "Say what is wrong with it: the person sees these words" });
export async function reviewFile(user: PortalUser, id: string, fileId: string, raw: unknown) {
  const checked = reviewInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { row, file } = await staffFile(user, id, fileId), { accept } = checked.data, reason = accept ? null : checked.data.reason!;
  if (file.scanStatus === "WAITING") throw new PortalError("This file is still being checked for viruses.", 409);
  if (file.scanStatus === "INFECTED" || file.scanStatus === "FAILED") throw new PortalError("This file was refused by the scanner.", 409);
  // The application's own rules (who may review, on which stage) decide first.
  if (file.applicationDocumentId && row.applicationId) await reviewOnApplication(user as never, row, file.applicationDocumentId, { accept, reason });
  await recordReview(row, file, accept ? "ACCEPTED" : "REFUSED", reason, { kind: "STAFF", id: user.id, name: user.name ?? user.email ?? null });
}
/** Writes a review down once, and tells the person when their file was sent back. */
export async function recordReview(row: SubmissionRow, file: Pick<FileRow, "id" | "fileName">, status: "ACCEPTED" | "REFUSED" | "NEW", reason: string | null, actor: { kind: "STAFF" | "SYSTEM"; id?: string | null; name?: string | null }) {
  const changed = await execute(`update "PortalFile" set "reviewStatus" = $3, "reviewReason" = $4, "reviewedBy" = $5, "reviewedAt" = now() where "tenantId" = $1 and id = $2 and ("reviewStatus" <> $3 or "reviewReason" is distinct from $4)`, [row.tenantId, file.id, status, reason, actor.id ?? null]);
  if (!changed || status === "NEW") return;
  await addEvent(undefined, row, status === "ACCEPTED" ? "FILE_ACCEPTED" : "FILE_REFUSED", actor, true, { fileName: file.fileName, ...(reason ? { reason } : {}) });
  if (status === "REFUSED") await tell(row, "DOCUMENT", (words) => ({ subject: "Please upload a document again", lines: [`We looked at "${file.fileName}" for your ${words} no. ${row.number} and need another copy.`, ...(reason ? [reason] : []), "You can upload it here:"], key: `refused.${file.id}.${Date.now()}`, detail: file.fileName }));
}

/** A new try at making the record in the CRM. */
export async function retrySync(user: PortalUser, id: string) {
  const row = await openSubmission(user, id);
  if (row.isTest) throw new PortalError("Test submissions don't make records in the CRM.", 409);
  await markForSync(undefined, row.tenantId, row.id);
  await syncSubmission(row.tenantId, row.id);
  const now = await queryOne<{ syncStatus: string; syncError: string | null }>(`select "syncStatus", "syncError" from "PortalSubmission" where "tenantId" = $1 and id = $2`, [row.tenantId, row.id]);
  if (now?.syncStatus !== "DONE") throw new PortalError(`It didn't work yet: ${hideContactsInText(user as never, now?.syncError || "the record is being made at this moment")}`, 409);
}
export async function closeSubmission(user: PortalUser, id: string, raw: unknown) {
  const close = z.object({ closed: z.boolean() }).parse(raw).closed, row = await openSubmission(user, id);
  let pages: string[] = [];
  const changed = await withTransaction({ id: user.id, tenantId: row.tenantId }, async (tx) => {
    const changed = await execute(`update "PortalSubmission" set status = case when $3 then 'CLOSED' else 'SUBMITTED' end, "openSections" = '[]'::jsonb, "reopenNote" = null, waiting = null, "backNote" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2 and case when $3 then status in ('SUBMITTED', 'REOPENED', 'WAITING_CONFIRM', 'WAITING_PAYMENT', 'IN_PROGRESS') else status = 'CLOSED' and "submittedAt" is not null end`, [row.tenantId, row.id, close], tx);
    if (changed && close) pages = await closeSubmissionPayments(tx, row.tenantId, [row.id]);
    return changed;
  });
  void closePagesAtGateway(row.tenantId, pages).catch(() => undefined);
  if (!changed) throw new PortalError(close ? "This is closed already." : "This was never sent in, so it can't be opened again.", 409);
  await addEvent(undefined, row, close ? "CLOSED" : "REOPENED", { kind: "STAFF", id: user.id, name: user.name ?? user.email ?? null }, close, {});
}
/** Somebody who shouldn't get in any more: signed out everywhere at once; what they sent stays. */
export async function blockAccount(user: PortalUser, accountId: string, raw: unknown) {
  const said = z.object({ blocked: z.boolean() }).safeParse(raw);
  if (!said.success) throw new PortalError("Say whether the account is blocked or not.");
  const { blocked } = said.data, tenantId = await assertPortals(user, "full");
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const changed = await execute(`update "PortalAccount" set status = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = $4`, [tenantId, accountId, blocked ? "BLOCKED" : "ACTIVE", blocked ? "ACTIVE" : "BLOCKED"], tx);
    if (!changed) throw new PortalError("This person isn't here, or that is done already.", 404);
    if (blocked) await execute(`update "PortalSession" set "revokedAt" = now() where "tenantId" = $1 and "accountId" = $2 and "revokedAt" is null`, [tenantId, accountId], tx);
    // Links to sign in with, and staff who are on their part of the portal at this moment.
    if (blocked) await execute(`update "PortalAccess" set "revokedAt" = now() where "tenantId" = $1 and "accountId" = $2 and "revokedAt" is null and ("usedAt" is null or "sessionHash" is not null)`, [tenantId, accountId], tx);
  });
}

// ---- Questions -------------------------------------------------------------------------------------------------
/** Conversations with their last message; the ones that wait for an answer first. */
export async function listConversations(user: PortalUser, params: URLSearchParams) {
  const tenantId = await assertPortals(user), values: unknown[] = [tenantId], where: string[] = [];
  if (params.get("portalId")) { values.push(params.get("portalId")); where.push(`m."portalId" = $${values.length}`); }
  // One that isn't about a submission follows the person's own lead.
  const scope = submissionScopeSql(user, values, "w");
  const rows = await query<any>(
    `select * from (select distinct on (m."accountId", m."submissionId") m."accountId", m."submissionId", m."portalId", m."from", m.body, m."createdAt", m."caseId", a.name, a.email, a.phone, a."isTest", po.name as "portalName", s.number, s.title,
        (select count(*)::int from "PortalMessage" u where u."tenantId" = $1 and u."accountId" = m."accountId" and u."submissionId" is not distinct from m."submissionId" and u."from" = 'PERSON' and u."readAt" is null) as unread
       from "PortalMessage" m join "PortalAccount" a on a."tenantId" = $1 and a.id = m."accountId" join "Portal" po on po."tenantId" = $1 and po.id = m."portalId" and po.status <> 'ARCHIVED' left join "PortalSubmission" s on s."tenantId" = $1 and s.id = m."submissionId"
       cross join lateral (select coalesce(s."leadId", a."leadId") as "leadId") w
      where m."tenantId" = $1 and a."isTest" = ${params.get("test") === "1"} ${where.map((clause) => `and ${clause}`).join(" ")} and ${scope} order by m."accountId", m."submissionId", m."createdAt" desc) c order by (unread > 0) desc, "createdAt" desc limit 200`, values);
  return { conversations: rows.map(({ name, email, phone, body, ...row }) => ({ ...row, person: shownPerson(user, { name, email, phone }), body: hideContactsInText(user as never, String(body).slice(0, 200)) })) };
}
async function mayAnswer(user: PortalUser, accountId: string, submissionId: string | null) {
  const tenantId = await assertPortals(user), values: unknown[] = [tenantId, accountId, submissionId], scope = submissionScopeSql(user, values, "w");
  const row = await queryOne<{ portalId: string; name: string; email: string | null; phone: string | null }>(`select a."portalId", a.name, a.email, a.phone from "PortalAccount" a left join "PortalSubmission" s on s."tenantId" = $1 and s.id = $3 and s."accountId" = a.id cross join lateral (select coalesce(s."leadId", a."leadId") as "leadId") w where a."tenantId" = $1 and a.id = $2 and ($3::text is null or s.id is not null) and ${scope}`, values);
  if (!row) throw new PortalError("This conversation doesn't exist, or you don't have access to it.", 404);
  return { tenantId, ...row };
}
export async function conversation(user: PortalUser, accountId: string, submissionId: string | null) {
  const { tenantId, portalId, name, email, phone } = await mayAnswer(user, accountId, submissionId);
  await mirrorCaseReplies(tenantId, accountId);
  const rows = await query<{ id: string; from: "PERSON" | "STAFF"; authorName: string | null; body: string; createdAt: Date; caseId: string | null; readAt: Date | null }>(`select * from (select id, "from", "authorName", body, "createdAt", "caseId", "readAt" from "PortalMessage" where "tenantId" = $1 and "accountId" = $2 and "submissionId" is not distinct from $3 order by "createdAt" desc limit 300) m order by "createdAt"`, [tenantId, accountId, submissionId]);
  const person = shownPerson(user, { name, email, phone });
  return { portalId, person, caseId: rows.findLast((row) => row.caseId)?.caseId ?? null, messages: rows.map((row) => ({ ...row, authorName: row.from === "PERSON" ? person.name : row.authorName, body: hideContactsInText(user as never, row.body) })) };
}
const answerInput = z.object({ accountId: z.string().max(64), submissionId: z.string().max(64).nullish(), body: z.string().trim().min(1, "Write the answer").max(5000), requestKey: z.string().uuid() });
export async function sendAnswer(user: PortalUser, raw: unknown) {
  const checked = answerInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { accountId, submissionId = null, body, requestKey } = checked.data, { portalId, tenantId } = await mayAnswer(user, accountId, submissionId);
  await answerQuestion({ id: user.id, tenantId, name: user.name, email: user.email }, { portalId, accountId, submissionId }, body, requestKey);
  return conversation(user, accountId, submissionId);
}
