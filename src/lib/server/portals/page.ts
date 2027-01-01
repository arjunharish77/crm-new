import { query } from "@/lib/db/query";
import { closedSteps, type PortalForm } from "@/lib/portals/forms";
import { feesBeforeForm, feesBeforeSending, journeyOf, opensAfterFees, unpaidFeesOf, waitWords } from "@/lib/portals/journey";
import { placesOf, walkNodes, type PortalDocument, type PortalPage } from "@/lib/portals/document";
import { packOf } from "@/lib/portals/packs";
import { translatableTexts } from "@/lib/portals/problems";
import type { PortalNode } from "@/lib/portals/blocks";
import { wordsForStage } from "@/lib/portals/settings";
import type { SiteDocument, SiteInterview, SiteMode, SitePage, SiteSubmission, SiteSubmissionDetail, SiteTimelineEntry } from "@/lib/portals/site-types";
import { filesOf, shownFile, uploadsOpen, type FileRow } from "./files";
import { interviewShown } from "./interviews";
import { packServer, type Requirement, type Stage } from "./packs";
import { aliveFile, papersFirst, papersOf } from "./papers";
import { chargesForSubmission, chargeTodo } from "./payments/charges";
import { formWithout, lockedKeys } from "@/lib/portals/staff-access";
import { shownFacts } from "./shown-fields";
import { shownAccount, todayOf, type AccountRow, type SiteContext } from "./site";
import { detailForStaff, locksOf, shownStaff } from "./staff-session";
import { ownSubmission, ownSubmissions, sideOf, type SubmissionRow } from "./submission-row";
import { editableSteps, handsOver, mayTakeBack } from "./submissions";

// What the person sees: wording for where something stands, what is left to do, their files. Everything that leaves
// here is meant for the visitor's browser; nothing about owners, notes, other people or how the CRM is set up is in it.

const STATE_WORDS: Record<SubmissionRow["status"], string> = { IN_PROGRESS: "Not sent in yet", WAITING_CONFIRM: "Waiting for your confirmation", WAITING_PAYMENT: "Waiting for your payment", SUBMITTED: "Received", REOPENED: "Something to change", WITHDRAWN: "Withdrawn", CLOSED: "Closed" };
export function statusOf(site: Pick<SiteContext, "settings">, row: Pick<SubmissionRow, "status">, stage: Stage | undefined): SiteSubmission["status"] {
  if (row.status === "WAITING_PAYMENT") return { label: STATE_WORDS.WAITING_PAYMENT, text: "It is sent in by itself as soon as your payment has arrived." };
  if (row.status !== "SUBMITTED" || !stage) return { label: STATE_WORDS[row.status], text: null };
  const words = wordsForStage(site.settings, stage);
  if (words?.hidden) return { label: STATE_WORDS.SUBMITTED, text: null };
  return { label: words?.label || stage.name, text: words?.text || null };
}
type Context = { stages: Map<string, Stage>; files: Map<string, FileRow[]>; unread: Map<string, number>; owed: Awaited<ReturnType<typeof chargeTodo>>; papers: Map<string, Requirement[]>; interviews: Map<string, SiteInterview | null> };
async function contextFor(site: SiteContext, account: AccountRow, rows: SubmissionRow[]): Promise<Context> {
  const ids = rows.map((row) => row.id), pack = packServer(site.portal.packKey);
  const [stages, files, unread, owed, papers] = await Promise.all([
    pack.stages(site.tenantId, rows), filesOf(site.tenantId, ids),
    query<{ submissionId: string; count: number }>(`select "submissionId", count(*)::int as count from "PortalMessage" where "tenantId" = $1 and "accountId" = $2 and "submissionId" = any($3::text[]) and "from" = 'STAFF' and "readAt" is null group by 1`, [site.tenantId, account.id, ids]),
    chargeTodo(site.tenantId, ids), Promise.all(rows.map(async (row) => [row.id, await pack.requirements(site.tenantId, row)] as const)),
  ]);
  const interviews = new Map(await Promise.all(rows.filter((row) => row.submittedAt && account.kind === "PERSON").map(async (row) => [row.id, await interviewShown(site, account, row, stages.get(row.id))] as const)));
  const bySubmission = new Map<string, FileRow[]>();
  for (const file of files) bySubmission.set(file.submissionId!, [...(bySubmission.get(file.submissionId!) ?? []), file]);
  return { stages, files: bySubmission, unread: new Map(unread.map((row) => [row.submissionId, row.count])), owed, papers: new Map(papers), interviews };
}

/** Why files can't be sent in yet: all of them while the form waits for a fee, those of a step while that waits. */
type Holds = { all: string | null; steps: ReadonlyMap<string, string> };
const NO_HOLDS: Holds = { all: null, steps: new Map() };
/** Papers the pack asks for, and the form's file questions, as one list. */
function documentsOf(site: SiteContext, account: AccountRow, row: SubmissionRow, files: FileRow[], papers: Requirement[], holds: Holds = NO_HOLDS): SiteDocument[] {
  const closed = row.status === "WITHDRAWN" || row.status === "CLOSED", open = editableSteps(row, sideOf(account)), canSend = uploadsOpen(site) && !closed;
  return papersOf(row, files, papers).map(({ field, stepId, files: mine, ...paper }): SiteDocument => {
    const common = { ...paper, files: mine.map(shownFile) };
    if (!field) return { ...common, accept: ["pdf", "jpg", "png"], maxFiles: 3, canUpload: canSend && !holds.all && paper.state !== "ACCEPTED", waits: paper.state === "ACCEPTED" ? null : holds.all };
    const waits = open.has(stepId!) ? holds.all ?? holds.steps.get(stepId!) ?? null : null;
    return { ...common, accept: [...(field.accept ?? ["pdf", "jpg", "png"])], maxFiles: field.maxFiles ?? 1, canUpload: canSend && !waits && paper.state !== "ACCEPTED" && (open.has(stepId!) || paper.state === "REFUSED"), waits };
  });
}

function summary(site: SiteContext, account: AccountRow, row: SubmissionRow, context: Context): SiteSubmission {
  const todo: SiteSubmission["todo"] = [], closed = row.status === "WITHDRAWN" || row.status === "CLOSED" || !!context.stages.get(row.id)?.isClosed;
  if (row.status === "IN_PROGRESS") todo.push({ kind: "FORM", text: "Finish it and send it in" });
  if (row.status === "WAITING_CONFIRM") todo.push(sideOf(account) !== "PERSON" ? { kind: "CONFIRM", text: "Waiting for the person's own confirmation" } : { kind: "CONFIRM", text: "Check the answers and send it in" });
  if (row.status === "REOPENED") todo.push({ kind: "FORM", text: "Change what we asked for and send it in again" });
  if (!closed) {
    // Only the payment holds it up: that comes before papers that can follow.
    const owed = context.owed.get(row.id) ?? [], payFirst = row.status === "WAITING_PAYMENT";
    if (payFirst) todo.push(...owed);
    if (row.status !== "IN_PROGRESS") for (const paper of documentsOf(site, account, row, context.files.get(row.id) ?? [], context.papers.get(row.id) ?? [])) {
      if (paper.canUpload && (paper.state === "REFUSED" || paper.state === "EXPIRED" || (paper.state === "MISSING" && paper.required))) todo.push({ kind: "DOCUMENT", text: paper.state === "MISSING" ? `Upload: ${paper.name}` : `Upload again: ${paper.name}` });
    }
    if (!payFirst) todo.push(...owed);
    if (context.interviews.get(row.id)?.canBook) todo.push({ kind: "INTERVIEW", text: "Choose a time for your interview" });
    if (context.unread.get(row.id)) todo.push({ kind: "ANSWER", text: "Read our answer" });
  }
  return {
    id: row.id, number: row.number, title: row.title || row.form.name, state: row.status, progress: row.progress, formId: row.formId, formName: row.form.name, status: statusOf(site, row, context.stages.get(row.id)), lastStep: row.lastStep,
    createdAt: new Date(row.createdAt).toISOString(), submittedAt: row.submittedAt ? new Date(row.submittedAt).toISOString() : null, updatedAt: new Date(row.updatedAt).toISOString(), todo, unreadMessages: context.unread.get(row.id) ?? 0, byPartner: !!row.partnerId,
  };
}
export async function submissionList(site: SiteContext, account: AccountRow): Promise<SiteSubmission[]> {
  const rows = await ownSubmissions(site, account), context = await contextFor(site, account, rows);
  return rows.map((row) => summary(site, account, row, context));
}

/** Questions as the visitor may know them: where an answer goes in the CRM stays here. */
export const publicForm = (form: PortalForm): PortalForm => {
  const bare = <T extends { mapTo?: string; documentTypeId?: string }>({ mapTo: _mapTo, documentTypeId: _documentTypeId, ...field }: T) => field;
  return { ...form, steps: form.steps.map((step) => ({ ...step, fields: step.fields.map((field) => (field.type === "repeat" ? { ...bare(field), fields: field.fields.map(bare) } : bare(field))) })) } as PortalForm;
};

const EVENT_WORDS: Record<string, string> = {
  INTERVIEW_BOOKED: "Interview booked", INTERVIEW_MOVED: "Interview moved", INTERVIEW_CANCELLED: "Interview cancelled", INTERVIEW_DONE: "Interview held", INTERVIEW_MISSED: "Interview missed",
  STARTED: "Started", SUBMITTED: "Sent in", SUBMITTED_AGAIN: "Sent in again", WAITING_CONFIRM: "Filled in for you", WAITING_PAYMENT: "Complete, waiting for the payment", TAKEN_BACK: "Opened again to change something", SENT_BACK: "Couldn't be sent in", CONFIRMED: "Confirmed and sent in", WITHDRAWN: "Withdrawn", REOPENED: "Opened again for changes", FILE_ACCEPTED: "Document accepted", FILE_REFUSED: "Document sent back", FILE_UNSAFE: "File couldn't be accepted",
  PAID: "Payment received", REFUNDED: "Money returned", CLOSED: "Closed",
};
async function timeline(site: SiteContext, row: SubmissionRow): Promise<SiteTimelineEntry[]> {
  const events = await query<{ id: string; kind: string; details: Record<string, unknown>; createdAt: Date }>(`select id, kind, details, "createdAt" from "PortalSubmissionEvent" where "tenantId" = $1 and "submissionId" = $2 and "isShown" order by "createdAt" desc limit 100`, [site.tenantId, row.id]);
  return events.flatMap((event) => {
    const at = new Date(event.createdAt).toISOString(), said = (key: string) => (typeof event.details[key] === "string" ? String(event.details[key]) : null);
    if (event.kind === "STAGE") {
      const { label, text } = statusOf(site, { status: "SUBMITTED" }, { id: String(event.details.stageId ?? ""), name: said("name") ?? "", isClosed: false });
      return label ? [{ id: event.id, at, title: label, text }] : [];
    }
    return EVENT_WORDS[event.kind] ? [{ id: event.id, at, title: EVENT_WORDS[event.kind], text: [said("fileName") ?? said("name"), said("reason") ?? said("note") ?? said("amount")].filter(Boolean).join(": ") || null }] : [];
  });
}

export async function submissionDetail(site: SiteContext, account: AccountRow, id: string): Promise<SiteSubmissionDetail> {
  const row = await ownSubmission(site, account, id), [context, charges, entries, facts] = await Promise.all([contextFor(site, account, [row]), chargesForSubmission(null, site.tenantId, row.id), timeline(site, row), shownFacts(site, account, row)]);
  const files = context.files.get(row.id) ?? [], mayChange = editableSteps(row, sideOf(account)), locks = locksOf(account, row, site.settings), asked = formWithout(row.form, lockedKeys(locks)), first = mayChange.size ? feesBeforeForm(charges) : [], unpaidFees = unpaidFeesOf(charges), counts: Record<string, number> = {};
  for (const file of files) if (aliveFile(file)) counts[file.fieldKey] = (counts[file.fieldKey] ?? 0) + 1;
  const closed = closedSteps(asked, row.answers, { files: counts, unpaidFees: new Set(unpaidFees.map((fee) => fee.id)), today: todayOf(site) }), titleOf = (step: string) => row.form.steps.find((entry) => entry.id === step)?.title ?? "";
  const feeFirst = first.length ? opensAfterFees(first.map((charge) => charge.name)) : null, open = feeFirst ? new Set<string>() : mayChange;
  const documents = documentsOf(site, account, row, files, context.papers.get(row.id) ?? [], { all: feeFirst, steps: new Map([...closed].map(([step, waits]) => [step, waitWords(waits, unpaidFees, titleOf)])) }).filter((entry) => !locks.hidden.has(entry.key));
  const { programId, intakeId, courseId } = row.subject, page = site.document.pages.find((entry) => entry.id === placesOf(site.document).form);
  // A choice in the form: the programme until its record is made, the intake for as long as the form is open.
  const canChooseAgain = !!feeFirst && row.form.steps.some((step) => mayChange.has(step.id) && step.fields.some((field) => field.type === "intake" || (field.type === "programme" && !row.subject.programId)));
  return detailForStaff(site.settings, account, row, {
    ...summary(site, account, row, context), form: publicForm(row.form), answers: row.answers, revision: row.revision, openSections: [...open], reopenNote: row.reopenNote, canEdit: open.size > 0, canSubmit: open.size > 0 && !feesBeforeSending(charges).length,
    canWithdraw: !["WITHDRAWN", "CLOSED"].includes(row.status) && !context.stages.get(row.id)?.isClosed, files: files.map(shownFile), documents, timeline: entries, facts,
    subject: Object.fromEntries(Object.entries({ programId, intakeId, courseId }).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    feeFirst, canChooseAgain, unpaidFees, backNote: row.backNote, interview: context.interviews.get(row.id) ?? null, canTakeBack: mayTakeBack(row, sideOf(account)),
    ...journeyOf({ today: todayOf(site), state: row.status, isPartner: account.kind === "PARTNER", form: asked, answers: row.answers, files: counts, documents, charges, editable: mayChange, needsProgramme: row.packKey === "education" && !programId, papersFirst: papersFirst(site.settings, site.isTest) && !handsOver(site, account, row), formHref: page ? `/${page.path}/${row.id}` : null, interview: context.interviews.get(row.id) ?? null }),
  });
}

// ---- The page itself ------------------------------------------------------------------------------------------
/** Only what this page needs goes to the browser: not the other pages, and forms without their wiring. */
export function trimDocument(document: PortalDocument, pageId: string, language: string, signedIn: boolean): PortalDocument {
  const hidden = (page: PortalPage) => !signedIn && page.id !== pageId && page.kind === "SIGNED_IN";
  const popups = (nodes: PortalNode[]) => { const found: PortalNode[] = []; walkNodes(nodes, (node) => { if (node.type === "popup") found.push(node); }); return found; };
  const trimmed: PortalDocument = {
    ...document, forms: document.forms.map((form) => (form.purpose === "ENQUIRY" || signedIn ? publicForm(form) : { ...publicForm(form), steps: form.steps.slice(0, 1).map((step) => ({ ...step, fields: [] })) })),
    // Pop-ups of pages for everyone may be opened from any page.
    pages: document.pages.map((page) => (page.id === pageId ? page : { ...page, ...(hidden(page) ? { title: "" } : {}), description: undefined, sections: page.kind === "PUBLIC" || page.kind === "LANDING" ? popups(page.sections) : [] })),
    translations: {},
  };
  // A shared part goes out with the pages, headers and pop-ups that show it.
  if (!signedIn) trimmed.parts = partsShown(trimmed);
  const words = language !== document.languages.main ? document.translations[language] : null;
  return words ? { ...trimmed, translations: { [language]: signedIn ? words : wordsShown(document, trimmed, words) } } : trimmed;
}
function partsShown(document: PortalDocument): PortalDocument["parts"] {
  const byId = new Map(document.parts.map((part) => [part.id, part])), shown = new Set<string>();
  const look = (nodes: PortalNode[]) => walkNodes(nodes, (node) => { if (node.type === "part") add(String(node.props.partId ?? "")); });
  const add = (id: string | undefined) => { const part = id ? byId.get(id) : undefined; if (part && !shown.has(part.id)) { shown.add(part.id); look([part.node]); } };
  add(document.headerPartId); add(document.footerPartId);
  for (const page of document.pages) look(page.sections);
  return document.parts.filter((part) => shown.has(part.id));
}
/** The translated words without those of texts that stay here: other pages, and questions for people who signed in. */
function wordsShown(whole: PortalDocument, trimmed: PortalDocument, words: Record<string, string>): Record<string, string> {
  const sent = new Set(translatableTexts(trimmed).map((entry) => entry.key)), kept = new Set(translatableTexts(whole).map((entry) => entry.key).filter((key) => !sent.has(key)));
  return Object.fromEntries(Object.entries(words).filter(([key]) => !kept.has(key)));
}
export function languageFor(document: PortalDocument, wanted: Array<string | null | undefined>): string {
  const known = [document.languages.main, ...document.languages.others];
  return wanted.find((code): code is string => !!code && known.includes(code)) ?? document.languages.main;
}
export function buildSitePage(site: Pick<SiteContext, "portalId" | "portal" | "document" | "settings" | "isTest" | "timeZone">, input: { mode: SiteMode; pageId: string; param: string | null; language: string; account: AccountRow | null; sample?: SitePage["account"] }): SitePage {
  const pack = packOf(site.portal.packKey), { signIn, privacy, uploads, questions, partners } = site.settings, account = input.account ? shownAccount(input.account) : input.sample ?? null;
  return {
    places: placesOf(site.document), mode: input.mode, portalId: site.portalId, timeZone: site.timeZone, pack: { key: pack.key, words: pack.words }, document: trimDocument(site.document, input.pageId, input.language, !!account), pageId: input.pageId, param: input.param, language: input.language, account,
    signIn: { mode: signIn.mode, phoneChannel: signIn.phoneChannel, consentText: privacy.consentText, marketingText: privacy.marketingText ?? null, guardianAge: privacy.guardianAge, guardianText: privacy.guardianText },
    uploads: { open: input.mode === "preview" || uploadsOpen(site), maxMb: uploads.maxMb }, questions: questions.mode !== "OFF" && input.account?.staff?.mode !== "FILL", partner: { mode: partners.mode }, staff: shownStaff(input.account, site.settings),
  };
}
