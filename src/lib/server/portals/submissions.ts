import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, jsonbParam, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { allFields, checkAnswers, closedSteps, formProgress, NO_ANSWER_TYPES, visibleSteps, type Answers, type PortalForm, type StepWaits } from "@/lib/portals/forms";
import { dayIn } from "@/lib/booking/times";
import { packOf } from "@/lib/portals/packs";
import { feesBeforeForm, feesBeforeSending, opensAfterFees, unpaidFeesOf, waitWords } from "@/lib/portals/journey";
import type { SiteCharge, SiteSubmissionState } from "@/lib/portals/site-types";
import { formWithout, lockedKeys, marksAfter, NO_LOCKS, withoutHidden, type Locks, type StaffAnswers } from "@/lib/portals/staff-access";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { createTaskForTenant } from "@/lib/server/tasks";
import { PortalError, portalInputError } from "./errors";
import { accountPageLink, tellPerson } from "./mail";
import { filesOf } from "./files";
import { packServer, type PackSite } from "./packs";
import { missingPapers, papersFirst, papersOf } from "./papers";
import { chargesForSubmission, closeSubmissionPayments, ensureCharges, unpaidNeeded } from "./payments/charges";
import { closePagesAtGateway } from "./payments/orders";
import { currentLead, standIn } from "./people";
import { accountForPartner, saveConsent } from "./accounts";
import { siteForPortal, todayOf, type AccountRow, type SiteContext } from "./site";
import { actorOfAccount, addEvent, count, fileCounts, ownSubmission, ownSubmissions, sideOf, SUBMISSION_COLS, submissionById, SYSTEM_ACTOR, type EventActor, type Side, type SubmissionRow, type Subject, type Waiting } from "./submission-row";
import { locksOf } from "./staff-session";
import { accountById, markForSync, portalInfo, syncSubmission, tellAdmins, newsId } from "./sync";

// What the signed-in person does with their application or request: start, save, send in, confirm, withdraw. The server
// checks every answer against the form it was started with; a browser is never believed. Test ones (staging) do the
// same and leave the CRM alone.

const id = z.string().max(64);
const startInput = z.object({
  formId: id.nullish(), programId: id.nullish(), intakeId: id.nullish(), courseId: id.nullish(), requestKey: z.string().uuid(),
  person: z.object({ name: z.string().trim().min(1, "Write the name").max(120), email: z.string().trim().toLowerCase().max(254), phone: z.string().trim().max(30).nullish() }).nullish(),
});
export const startForms = (site: Pick<SiteContext, "document">) => site.document.forms.filter((form) => form.purpose === "SUBMISSION");
const packSite = (site: SiteContext) => ({ tenantId: site.tenantId, settings: site.settings, timeZone: site.timeZone });

/** What is already known goes into the form: the person's name and contact, and what they chose before. */
function firstAnswers(site: SiteContext, form: PortalForm, account: Pick<AccountRow, "name" | "email" | "phone">, subject: Subject): Answers {
  const [first, ...rest] = account.name.trim().split(/\s+/), known: Record<string, unknown> = { "lead.name": account.name, "lead.firstName": first, "lead.lastName": rest.join(" "), "lead.email": account.email, "lead.phone": account.phone };
  const answers: Answers = {};
  for (const field of allFields(form)) {
    const value = field.type === "programme" ? subject.programId : field.type === "intake" ? subject.intakeId : field.mapTo ? known[field.mapTo] : null;
    if (value) answers[field.key] = value;
  }
  return checkAnswers(form, answers, { partial: true, today: todayOf(site) }).answers;
}

export async function startSubmission(site: SiteContext, account: AccountRow, raw: unknown): Promise<{ id: string; existing: boolean }> {
  const checked = startInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error, "Check the marked fields.");
  const input = checked.data, words = packOf(site.portal.packKey).words, forms = startForms(site);
  const form = input.formId ? forms.find((entry) => entry.id === input.formId) : forms[0];
  if (!form) throw new PortalError("There is no form to fill in here yet.", 404);
  const { mode } = site.settings.partners, partner = account.kind === "PARTNER" ? account : null;
  if (partner && mode !== "FILL_CONFIRM" && mode !== "SUBMIT") throw new PortalError("Partners can't fill this in. Share your link instead.", 403);
  if (partner && !input.person) throw new PortalError("Say who it is for.", 400, { fields: { name: "Write the name" } });
  const pack = packServer(site.portal.packKey), { subject, title } = await pack.about(packSite(site), { programId: input.programId, intakeId: input.intakeId, courseId: input.courseId });
  const person = partner ? await accountForPartner(site, partner, input.person!) : account;
  const made = await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    // One at a time per person, so that a double click or two tabs start one.
    await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portal-start:${person.id}`], tx);
    const before = await query<SubmissionRow>(`select ${SUBMISSION_COLS} from "PortalSubmission" s where s."tenantId" = $1 and s."accountId" = $2 and s.status <> 'WITHDRAWN' order by s."createdAt" desc`, [site.tenantId, person.id], tx);
    const mine = (row: SubmissionRow) => (partner ? row.partnerAccountId === partner.id : true);
    const same = before.find((row) => mine(row) && (row.requestKey === input.requestKey || (row.formId === form.id && row.status !== "CLOSED" && (subject.programId ? row.subject.programId === subject.programId && (row.subject.intakeId ?? null) === (subject.intakeId ?? null) : row.status === "IN_PROGRESS" && !row.subject.programId))));
    if (same) return { id: same.id, existing: true };
    if (before.filter((row) => row.status === "IN_PROGRESS" || row.status === "WAITING_PAYMENT").length >= site.settings.pack.maxOpen) throw new PortalError(account.staff ? `There are ${site.settings.pack.maxOpen} open ${words.many} for this person already. Go on with one of those.` : `You have ${site.settings.pack.maxOpen} open ${words.many} already. Send one in or withdraw it first.`, 409, { code: "TOO_MANY_OPEN" });
    const numbered = await queryOne<{ number: number }>(`update "Portal" set "nextSubmission" = "nextSubmission" + 1 where "tenantId" = $1 and id = $2 returning "nextSubmission" - 1 as number`, [site.tenantId, site.portalId], tx);
    const answers = firstAnswers(site, form, person, subject), newId = randomUUID();
    // What staff chose for them, not what was known already.
    const { marks } = marksAfter({}, firstAnswers(site, form, person, {}), answers, byStaff(account), new Date().toISOString());
    await execute(
      `insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", "isTest", number, "packKey", "formId", "versionId", form, title, subject, answers, progress, "leadId", "partnerId", "partnerAccountId", "syncStatus", "nextSyncAt", "requestKey", "staffAnswers")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17, case when $5 then 'DONE' else 'PENDING' end, case when $5 then null else now() + interval '1 minute' end, $18, $19::jsonb)`,
      [newId, site.tenantId, site.portalId, person.id, site.isTest, numbered!.number, site.portal.packKey, form.id, site.version.id, jsonbParam(form), title, jsonbParam(subject), jsonbParam(answers), formProgress(form, answers, {}, todayOf(site)), person.leadId, partner?.partnerId ?? null, partner?.id ?? null, input.requestKey, jsonbParam(marks)], tx);
    const row = (await submissionById(site.tenantId, newId, tx))!;
    await addEvent(tx, row, "STARTED", actorOfAccount(account), true);
    await ensureCharges(tx, row, "START");
    return { id: newId, existing: false };
  });
  if (!made.existing) { await count(site, "STARTED", form.id); if (!site.isTest) await syncSubmission(site.tenantId, made.id); }
  return made;
}

/** The steps somebody may change now: all while it is being filled in, only the reopened ones after that. */
export function editableSteps(submission: Pick<SubmissionRow, "status" | "openSections" | "form">, side: Side = "PERSON"): Set<string> {
  // Reopened steps that staff changed for the person: only those are theirs to check.
  if (submission.status === "WAITING_CONFIRM" && side === "PERSON" && submission.openSections.length) return new Set(submission.openSections);
  if (submission.status === "IN_PROGRESS" || (submission.status === "WAITING_CONFIRM" && side === "PERSON")) return new Set(submission.form.steps.map((step) => step.id));
  return new Set(submission.status === "REOPENED" ? submission.openSections : []);
}
const lockedText: Partial<Record<SiteSubmissionState, string>> = {
  SUBMITTED: "This was sent in and can't be changed any more. Ask us if something is wrong.", WAITING_CONFIRM: "This waits for the person's own confirmation.", WAITING_PAYMENT: "This waits for the payment. Choose \"Change my answers\" first to change something.", WITHDRAWN: "This was withdrawn.", CLOSED: "This is closed.",
};
const locked = (submission: Pick<SubmissionRow, "status">) => new PortalError(lockedText[submission.status] ?? "This can't be changed any more.", 409, { code: "LOCKED" });
const assertEditable = (submission: SubmissionRow, account: AccountRow) => { if (!editableSteps(submission, sideOf(account)).size) throw locked(submission); };
/** The staff member behind it, when it is one. */
const byStaff = (account: Pick<AccountRow, "staff">) => (account.staff ? { id: account.staff.user.id, name: account.staff.name } : null);

const titleOf = (form: PortalForm) => (id: string) => form.steps.find((step) => step.id === id)?.title ?? "";
/** The form is closed until this fee is paid. Refuses, and says which. */
export function assertFeeFirst(charges: SiteCharge[]) {
  const first = feesBeforeForm(charges);
  if (first.length) throw new PortalError(opensAfterFees(first.map((charge) => charge.name)), 409, { code: "FEE_FIRST", extra: { charges: first } });
}
/** The step waits for a fee or for another step. Refuses, and says for what. */
export function assertStepOpen(form: PortalForm, stepId: string, answers: Answers, files: Record<string, number>, charges: SiteCharge[], today: string) {
  const waits = closedSteps(form, answers, { files, today, unpaidFees: new Set(unpaidFeesOf(charges).map((fee) => fee.id)) }).get(stepId);
  if (waits) throw stepClosed(form, waits, charges);
}
const stepClosed = (form: PortalForm, waits: StepWaits, charges: SiteCharge[]) => new PortalError(waitWords(waits, unpaidFeesOf(charges), titleOf(form)), 409, { code: "STEP_CLOSED" });

/**
 * What comes from the browser, taken over only where it may be changed: questions of open steps that
 * are in the form (staff get it without the ones they can't answer). A step that waits is
 * closed; one whose wait ends with this very save is open.
 */
function taken(row: Pick<SubmissionRow, "form" | "answers">, given: Answers, open: ReadonlySet<string>, facts: { files: Record<string, number>; unpaidFees: ReadonlySet<string>; today: string }): Answers {
  const { steps } = row.form, over = (closed: ReadonlyMap<string, unknown>) => {
    const mine = new Set(steps.filter((step) => open.has(step.id) && !closed.has(step.id)).flatMap((step) => step.fields.map((field) => field.key)));
    return { ...Object.fromEntries(Object.entries(row.answers).filter(([key]) => !mine.has(key))), ...Object.fromEntries(Object.entries(given).filter(([key]) => mine.has(key))) };
  };
  let closed = closedSteps(row.form, row.answers, facts), answers = over(closed);
  for (let round = 0; round < steps.length; round += 1) {
    const next = closedSteps(row.form, answers, facts);
    if ([...next.keys()].join() === [...closed.keys()].join()) break;
    closed = next; answers = over(closed);
  }
  return answers;
}

const saveInput = z.object({ answers: z.record(z.string().max(80), z.unknown()), revision: z.number().int().positive(), stepId: id.nullish(), done: z.boolean().default(false) });
const newerElsewhere = (row: SubmissionRow, locks: Locks) => new PortalError("This was changed in another window or on another device. We show you the newest version.", 409, { code: "CHANGED", extra: { revision: row.revision, answers: withoutHidden(row.answers, locks) } });
/** Saves what is there, also half of it. With `done`, the step's own questions must be complete to go on. */
export async function saveAnswers(site: SiteContext, account: AccountRow, submissionId: string, raw: unknown) {
  const checked = saveInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { stepId, done, revision } = checked.data;
  let changedSubject = false, forward = false;
  const saved = await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    const row = await ownSubmission(site, account, submissionId, tx, true);
    assertEditable(row, account);
    const locks = locksOf(account, row, site.settings), kept = lockedKeys(locks);
    if (row.revision !== revision) throw newerElsewhere(row, locks);
    const today = todayOf(site), open = editableSteps(row, sideOf(account)), form = row.form, files = await fileCounts(site.tenantId, row.id, tx), charges = await chargesForSubmission(tx, site.tenantId, row.id);
    const isClosed = feesBeforeForm(charges).length > 0, unpaidFees = new Set(unpaidFeesOf(charges).map((fee) => fee.id));
    // Closed by a fee: nothing is taken but another choice of programme or intake, so that nobody has to pay for one chosen by mistake.
    const asked = formWithout(form, kept), choices = new Set(form.steps.filter((step) => open.has(step.id)).flatMap((step) => step.fields.filter((field) => field.type === "programme" || field.type === "intake").map((field) => field.key)).filter((key) => !kept.has(key)));
    const given: Answers = isClosed ? { ...row.answers, ...Object.fromEntries(Object.entries(checked.data.answers).filter(([key]) => choices.has(key))) } : taken({ form: asked, answers: row.answers }, checked.data.answers, open, { files, unpaidFees, today });
    if (row.applicationId && row.subject.programId) for (const field of allFields(form)) if (field.type === "programme") given[field.key] = row.subject.programId;
    const { answers, errors: wrong } = checkAnswers(form, given, { partial: true, today });
    let { subject, title } = row;
    const wanted = packServer(row.packKey).subjectFrom(form, answers, subject);
    if (JSON.stringify([wanted.programId ?? null, wanted.intakeId ?? null, wanted.courseId ?? null]) !== JSON.stringify([subject.programId ?? null, subject.intakeId ?? null, subject.courseId ?? null])) {
      const about = await packServer(row.packKey).about(packSite(site), wanted, tx);
      subject = { ...(subject.notedKey ? { notedKey: subject.notedKey } : {}), ...(subject.sentToRecord ? { sentToRecord: subject.sentToRecord } : {}), ...about.subject }; title = about.title; changedSubject = true;
    }
    if (isClosed && !changedSubject) assertFeeFirst(charges);
    if (stepId && !isClosed) assertStepOpen(asked, stepId, given, files, charges, today);
    const steps = form.steps.map((step) => step.id), at = stepId ? steps.indexOf(stepId) : -1;
    forward = done && at >= 0 && at > (row.lastStep ? steps.indexOf(row.lastStep) : -1);
    const progress = formProgress(form, answers, files, today), { marks, changed } = marksAfter(row.staffAnswers, row.answers, answers, byStaff(account), new Date().toISOString());
    await execute(`update "PortalSubmission" set answers = $3::jsonb, subject = $4::jsonb, title = $5, progress = $6, "lastStep" = $7, "staffAnswers" = $8::jsonb, revision = revision + 1, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [site.tenantId, row.id, jsonbParam(answers), jsonbParam(subject), title, progress, forward || !row.lastStep ? stepId ?? row.lastStep : row.lastStep, jsonbParam(marks)], tx);
    if (account.staff) await noteFilled(tx, row, account, changed.filter((key) => !locks.hidden.has(key)));
    // Another choice can have a fee the form waits for: what was typed is kept, and the form is closed until that is paid.
    if (changedSubject) { await ensureCharges(tx, { ...row, subject }, "START"); await markForSync(tx, site.tenantId, row.id); }
    const missing = done && stepId ? checkAnswers(form, given, { stepId, files, today }).errors : {};
    return { revision: row.revision + 1, progress, answers: withoutHidden(answers, locks), errors: Object.fromEntries(Object.entries({ ...wrong, ...missing }).filter(([key]) => !kept.has(key))), formId: row.formId };
  });
  if (forward && !Object.keys(saved.errors).length) await count(site, "STEP", `${saved.formId}:${stepId}`);
  if (changedSubject && !site.isTest) await syncSubmission(site.tenantId, submissionId);
  // Another choice: the fees and papers are others too, so the page reads it all again.
  return { revision: saved.revision, progress: saved.progress, answers: saved.answers, errors: saved.errors, changed: changedSubject };
}

/** Which questions a staff member filled in, for the timeline staff see: one line per hour of work, never an answer. */
async function noteFilled(tx: Queryable, row: SubmissionRow, account: AccountRow, keys: string[]) {
  const label = new Map(allFields(row.form).map((field) => [field.key, field.label])), names = keys.flatMap((key) => label.get(key) ?? []);
  if (!names.length) return;
  const last = await queryOne<{ id: string; details: { fields?: string[] } }>(`select id, details from (select id, kind, "actorId", details, "createdAt" from "PortalSubmissionEvent" where "tenantId" = $1 and "submissionId" = $2 order by "createdAt" desc limit 1) e where kind = 'STAFF_FILLED' and "actorId" = $3 and "createdAt" > now() - interval '1 hour'`, [row.tenantId, row.id, account.staff!.user.id], tx);
  const fields = [...new Set([...(last?.details.fields ?? []), ...names])].slice(0, 60);
  if (last) await execute(`update "PortalSubmissionEvent" set details = $3::jsonb where "tenantId" = $1 and id = $2`, [row.tenantId, last.id, jsonbParam({ fields })], tx);
  else await addEvent(tx, row, "STAFF_FILLED", actorOfAccount(account), false, { fields });
}

/** Questions staff can't answer. `leaves`: they may stay open, as the person looks at it all before it goes in. */
type Leaving = { locks: Locks; leaves: boolean };
/** Everything is checked once more. Returns the answers as they go in; throws words for the person when something is missing. */
async function complete(tx: Queryable, site: PackSite, row: SubmissionRow, today: string, leaving: Leaving = { locks: NO_LOCKS, leaves: false }): Promise<Answers> {
  const files = await fileCounts(row.tenantId, row.id, tx), { answers, errors: all } = checkAnswers(row.form, row.answers, { files, today }), kept = lockedKeys(leaving.locks);
  const missing = Object.entries(all).filter(([key]) => !leaving.leaves || !kept.has(key)), errors = Object.fromEntries(missing.filter(([key]) => !kept.has(key)));
  const firstStepWithError = row.form.steps.find((step) => step.fields.some((field) => errors[field.key]))?.id ?? null;
  // Which one it is would say something about a question they can't see.
  if (missing.length && !firstStepWithError) throw new PortalError("A question that you can't answer isn't answered yet. Ask the person, or an admin.", 422, { code: "INCOMPLETE" });
  if (firstStepWithError) throw new PortalError("Some answers are still missing.", 422, { code: "INCOMPLETE", fields: errors, extra: { step: firstStepWithError } });
  if (row.status === "IN_PROGRESS" || row.status === "WAITING_CONFIRM") await packServer(row.packKey).about(site, row.subject, tx);
  if (row.packKey === "education" && !row.subject.programId) throw new PortalError("Choose the programme first.", 422, { code: "INCOMPLETE" });
  return answers;
}
/** The person is asked first, so it isn't sent in yet: what a partner filled in, or staff, unless the portal says otherwise. */
export const handsOver = (site: Pick<SiteContext, "settings">, account: AccountRow, row: Pick<SubmissionRow, "status">) =>
  account.staff ? site.settings.staff.sendIn !== "BY_STAFF" : account.kind === "PARTNER" && site.settings.partners.mode !== "SUBMIT" && row.status === "IN_PROGRESS";
/** The portal wants the required papers first (its setting). Refuses, and says which. */
async function assertPapers(tx: Queryable, settings: SiteContext["settings"], row: SubmissionRow, side: Side = "PERSON", locks: Locks = NO_LOCKS) {
  if (!papersFirst(settings, row.isTest)) return;
  const missing = missingPapers(papersOf(row, await filesOf(row.tenantId, [row.id], tx), await packServer(row.packKey).requirements(row.tenantId, row, tx)), editableSteps(row, side));
  if (!missing.length) return;
  const kept = lockedKeys(locks), named = missing.filter((paper) => !kept.has(paper.key));
  throw new PortalError(named.length ? `Upload this first, then send it in: ${named.map((paper) => paper.name).join(", ")}.` : "A question that you can't answer isn't answered yet. Ask the person, or an admin.", 422, { code: "PAPERS" });
}
/** It is in: the state, its timeline, the fees that begin now, and the wish to write it to the CRM. */
async function putIn(tx: Queryable, row: SubmissionRow, from: SubmissionRow["status"], answers: Answers, actor: EventActor) {
  await execute(`update "PortalSubmission" set answers = $3::jsonb, status = 'SUBMITTED', progress = 100, "openSections" = '[]'::jsonb, "reopenNote" = null, waiting = null, "backNote" = null, "submittedAt" = now(), "confirmedAt" = case when $4 then coalesce("confirmedAt", now()) else "confirmedAt" end, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
    [row.tenantId, row.id, jsonbParam(answers), from === "WAITING_CONFIRM"], tx);
  await addEvent(tx, row, from === "REOPENED" ? "SUBMITTED_AGAIN" : from === "WAITING_CONFIRM" ? "CONFIRMED" : "SUBMITTED", actor, true);
  await ensureCharges(tx, row, "SUBMIT");
  await markForSync(tx, row.tenantId, row.id);
}
/** What follows once it is in. `site` is null when the portal has no working address: then only the person's message is left out. */
async function afterIn(site: SiteContext | null, portal: { name: string }, row: SubmissionRow, from: SubmissionRow["status"], staff: { name: string } | null = null) {
  // Reopened, changed by staff and confirmed by the person: that is "again" too.
  const words = packOf(row.packKey).words, { tenantId } = row, again = from === "REOPENED" || !!row.submittedAt;
  if (!again) await count({ tenantId, portalId: row.portalId, isTest: row.isTest, timeZone: site?.timeZone ?? await getTenantTimeZone(tenantId) }, "SUBMITTED", row.formId);
  if (site) {
    const person = await accountById(tenantId, row.accountId), due = (await chargesForSubmission(null, tenantId, row.id)).filter((charge) => charge.canPay);
    // Sent in by staff: the person always hears of it, also at an address they haven't proven yet, and then without what it is about.
    const isProven = !staff || !!person?.emailVerifiedAt;
    if (person) await tellPerson(site, isProven ? person : { ...person, emailVerifiedAt: new Date() }, { always: !!staff, subject: `We have your ${words.one} no. ${row.number}`, lines: [...(staff ? ["We filled it in and sent it in for you."] : []), row.form.successText, ...(row.title && isProven ? [row.title] : []), ...(due.length ? ["There is a fee to pay. You find it on this page:"] : ["You can see where it stands here:"])], link: accountPageLink(site, row.id), key: `sent.${row.id}.${row.revision}`, news: "SUBMITTED", detail: due.length ? "sent in, there is a fee to pay" : "sent in", submission: row });
  }
  if (!row.isTest) { await syncSubmission(tenantId, row.id); await tellStaff({ tenantId }, row.id, `${again ? "Sent in again" : "New"}: ${words.one} no. ${row.number}`, (who) => (staff ? `${staff.name} sent in ${row.title || row.form.name} for ${who} on "${portal.name}".` : `${who} sent in ${row.title || row.form.name} on "${portal.name}".`)); }
}

const sendInput = z.object({ revision: z.number().int().positive(), declaration: z.boolean().default(false), /** Only the payment is missing: it is locked now and goes in by itself once that has arrived. */ whenPaid: z.boolean().default(false) });
/** Everything is checked once more, then it is sent in. The person's own "yes" to what a partner filled in is this same step. */
export async function sendIn(site: SiteContext, account: AccountRow, submissionId: string, raw: unknown, ip: string): Promise<{ status: SiteSubmissionState }> {
  const checked = sendInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const words = packOf(site.portal.packKey).words;
  const sent = await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    const row = await ownSubmission(site, account, submissionId, tx, true), done = (status: SiteSubmissionState, again = false) => ({ row, status, again });
    if ((row.status === "SUBMITTED" || row.status === "WAITING_PAYMENT") && row.revision === checked.data.revision) return done(row.status, true);
    assertEditable(row, account);
    const locks = locksOf(account, row, site.settings), staff = byStaff(account);
    if (row.revision !== checked.data.revision) throw newerElsewhere(row, locks);
    // A partner hands it to the person first, and so do staff unless the portal says otherwise; the fee is looked at when the person says yes.
    const waits = handsOver(site, account, row), forPerson = !!staff && waits;
    const charges = await chargesForSubmission(tx, site.tenantId, row.id), owed = feesBeforeSending(charges);
    assertFeeFirst(charges);
    const closed = closedSteps(formWithout(row.form, lockedKeys(locks)), row.answers, { files: await fileCounts(site.tenantId, row.id, tx), unpaidFees: new Set(unpaidFeesOf(charges).map((fee) => fee.id)), today: todayOf(site) });
    // A step that waits for a fee can't be filled in yet: that is said before what is missing in it.
    for (const waits of closed.values()) if (waits.feeIds.length) throw stepClosed(row.form, waits, charges);
    const answers = await complete(tx, packSite(site), row, todayOf(site), { locks, leaves: forPerson });
    for (const waits of closed.values()) throw stepClosed(row.form, waits, charges);
    if (!waits) await assertPapers(tx, site.settings, row, sideOf(account), locks);
    if (owed.length && !checked.data.whenPaid && !forPerson) throw new PortalError(`Pay the ${owed[0].name.toLowerCase()} first, then send it in.`, 409, { code: "FEE_DUE", extra: { charges: owed } });
    if (row.form.declaration && !waits) {
      if (!checked.data.declaration) throw new PortalError("Tick the declaration first.", 422, { code: "DECLARATION", fields: { declaration: "Please tick this to send it in" } });
      const given = account.kind === "PARTNER" ? `\n\n(Given by the partner ${account.name})` : staff ? `\n\n(Given by ${staff.name}, who filled this in for them)` : "";
      await saveConsent(tx, site, staff ? { id: row.accountId, origin: { kind: "STAFF", id: account.staff!.id, userId: staff.id, userName: staff.name } } : account.kind === "PARTNER" ? { ...account, id: row.accountId } : account, "DECLARATION", `${row.form.declaration}${given}`, ip, row.id);
    }
    if (waits || owed.length) {
      const status = waits ? "WAITING_CONFIRM" as const : "WAITING_PAYMENT" as const;
      const waiting: Waiting | null = waits ? null : { from: row.status as Waiting["from"], openSections: row.openSections, reopenNote: row.reopenNote, by: account.id, at: new Date().toISOString(), ...(staff ? { staff } : {}) }, again = forPerson && row.status === "REOPENED";
      await execute(`update "PortalSubmission" set answers = $3::jsonb, status = $4, progress = 100, "openSections" = $7::jsonb, "reopenNote" = $8, waiting = $5::jsonb, "backNote" = null, "confirmedAt" = case when $6 then now() else "confirmedAt" end, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
        [site.tenantId, row.id, jsonbParam(answers), status, waiting ? jsonbParam(waiting) : null, !waits && row.status === "WAITING_CONFIRM", jsonbParam(again ? row.openSections : []), again ? row.reopenNote : null], tx);
      await addEvent(tx, row, status, actorOfAccount(account), true);
      return done(status);
    }
    await putIn(tx, row, row.status, answers, actorOfAccount(account));
    return done("SUBMITTED");
  });
  const { row, status } = sent;
  if (status === "WAITING_PAYMENT") {
    // The money may have arrived between the look and the lock.
    if ((await sendWaitingOne(site.tenantId, row.id)) === "SENT") return { status: "SUBMITTED" };
    const person = byStaff(account) && !sent.again ? await accountById(site.tenantId, row.accountId) : null;
    // Staff pressed the button, so nothing told the person that it waits for them now. Like above when the address isn't proven.
    if (person) await tellPerson(site, { ...person, emailVerifiedAt: person.emailVerifiedAt ?? new Date() }, { always: true, subject: `Your ${words.one} no. ${row.number} waits for your payment`, lines: [`We filled in ${words.one} no. ${row.number} for you. It is sent in by itself as soon as your payment has arrived.`, "Sign in with this email address to see the fee and pay:"], link: accountPageLink(site, row.id), key: `waits.${row.id}.${row.revision}`, news: "FEE_DUE", detail: "waits for your payment", submission: row });
    return { status };
  }
  if (sent.again) return { status };
  if (status === "WAITING_CONFIRM") {
    const person = await accountById(site.tenantId, row.accountId);
    // Not proven yet that the address is theirs: the message has nothing in it but where to look.
    if (person?.email) await tellPerson(site, { ...person, emailVerifiedAt: person.emailVerifiedAt ?? new Date() }, { subject: `Please check your ${words.one}`, lines: [`${account.staff ? "We" : account.name} filled in ${words.one} no. ${row.number} for you.`, "Sign in with this email address, check the answers and send it in yourself:"], link: accountPageLink(site, row.id), key: `confirm.${row.id}.${row.revision}`, news: "CONFIRM", detail: account.staff ? "please check it and send it in" : account.name, submission: row });
    return { status };
  }
  await afterIn(site, site.portal, row, row.status, byStaff(account));
  return { status };
}

/**
 * One that was only waiting for a payment, once nothing is owed any more: sent in by itself, through the same steps as
 * when the person presses the button. The lock and its state make it happen once, however many times this is called.
 * When it can't go in any more (the programme closed, a file was refused), it is open again, with the reason.
 */
export async function sendWaitingOne(tenantId: string, submissionId: string): Promise<"SENT" | "BACK" | null> {
  const found = await submissionById(tenantId, submissionId), portal = found?.status === "WAITING_PAYMENT" ? await portalInfo(tenantId, found.portalId) : null;
  if (!portal) return null;
  const result = await withTransaction({ id: "", tenantId }, async (tx) => {
    const row = await submissionById(tenantId, submissionId, tx, true);
    if (!row || row.status !== "WAITING_PAYMENT" || (await unpaidNeeded(tenantId, row.id, "SUBMIT", null, tx)).length) return null;
    const waiting = row.waiting ?? { from: "IN_PROGRESS" as const, openSections: [], reopenNote: null, by: row.accountId, at: new Date(row.updatedAt).toISOString() }, before: SubmissionRow = { ...row, status: waiting.from };
    let answers: Answers;
    // The day of the button counts for a question such as "a day from today on".
    try {
      answers = await complete(tx, { tenantId, settings: portal.settings, timeZone: portal.timeZone }, before, dayIn(Date.parse(waiting.at), portal.timeZone));
      await assertPapers(tx, portal.settings, before);
    } catch (error) {
      if (!(error instanceof PortalError)) throw error;
      await openAgain(tx, row, waiting, error.message);
      await addEvent(tx, row, "SENT_BACK", SYSTEM_ACTOR, true, { reason: error.message });
      return { row, from: waiting.from, back: error.message, closed: CLOSED_CHOICE[error.code] ?? null, staff: null };
    }
    const by = await accountById(tenantId, waiting.by, tx);
    await putIn(tx, row, waiting.from, answers, waiting.staff ? { kind: "STAFF", ...waiting.staff } : by ? actorOfAccount(by) : SYSTEM_ACTOR);
    return { row, from: waiting.from, back: null, closed: null, staff: waiting.staff ?? null };
  });
  if (!result) return null;
  const { row, from, back, closed, staff } = result, site = await siteForPortal(tenantId, row.portalId, row.isTest), words = packOf(row.packKey).words.one;
  if (!back) { await afterIn(site, portal, row, from, staff); return "SENT"; }
  const person = await accountById(tenantId, row.accountId);
  if (site && person) await tellPerson(site, person, { subject: `Your ${words} no. ${row.number} isn't sent in yet`, lines: ["Your payment has arrived, but it couldn't be sent in:", back, "What you filled in is saved. Please look at it again and send it in:"], link: accountPageLink(site, row.id), key: `back.${row.id}.${row.waiting?.at ?? row.revision}`, news: "REOPENED", always: true, detail: "please change something", submission: row });
  if (!row.isTest) await tellStaff({ tenantId }, row.id, `Paid, but not sent in: ${words} no. ${row.number}`, `It couldn't be sent in by itself: ${back}`, `back.${row.id}.${row.waiting?.at ?? row.revision}`);
  if (closed && !row.isTest) await askRefundOrMove(portal, row, closed);
  return "BACK";
}
const CLOSED_CHOICE: Partial<Record<string, "programme" | "intake">> = { PROGRAMME_CLOSED: "programme", INTAKE_CLOSED: "intake" };
/**
 * Paid, but what it is for has closed: only staff can put that right, so besides the news there is a task for the
 * lead's owner, or for an admin when it has none (owner, 30 Dec 2026). One at a time for a submission. Never undoes what it follows.
 */
async function askRefundOrMove(portal: { id: string; name: string }, row: SubmissionRow, closed: "programme" | "intake") {
  const { tenantId } = row, words = packOf(row.packKey).words.one;
  try {
    const lead = await currentLead(tenantId, row.leadId), paid = await queryOne<{ minor: number }>(`select coalesce(sum("paidMinor" - "refundedMinor"), 0)::float8 as minor from "PortalCharge" where "tenantId" = $1 and "submissionId" = $2`, [tenantId, row.id]);
    if (!lead || !paid?.minor) return;
    if (await queryOne(`select id from "Task" where "tenantId" = $1 and "leadId" = $2 and status in ('OPEN', 'IN_PROGRESS') and metadata ->> 'source' = 'PORTAL_CLOSED' and metadata ->> 'submissionId' = $3 limit 1`, [tenantId, lead.id, row.id])) return;
    const actor = await standIn(tenantId, portal, [lead.ownerId]);
    await createTaskForTenant(actor, {
      title: `Paid, but the ${closed} is closed: refund or move to another ${closed}`, priority: "HIGH", ownerId: actor.id, leadId: lead.id, opportunityId: row.opportunityId, dueAt: new Date(Date.now() + 86_400_000).toISOString(),
      description: `The payment for ${words} no. ${row.number}${row.title ? ` (${row.title})` : ""} on "${portal.name}" arrived after the ${closed} had closed, so it couldn't be sent in. Give the money back, or help them with another ${closed}. You find it under Portals, Submissions.`,
      metadata: { source: "PORTAL_CLOSED", portalId: portal.id, submissionId: row.id },
    });
  } catch (error) { logEvent("warn", "portal_closed_task", { tenantId, submissionId: row.id, error: error instanceof Error ? error.message.slice(0, 160) : "" }); }
}
const openAgain = (tx: Queryable, row: SubmissionRow, waiting: Waiting, note: string | null) =>
  execute(`update "PortalSubmission" set status = $3, "openSections" = $4::jsonb, "reopenNote" = $5, waiting = null, "backNote" = $6, "confirmedAt" = case when $3 = 'WAITING_CONFIRM' then null else "confirmedAt" end, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
    [row.tenantId, row.id, waiting.from, jsonbParam(waiting.openSections), waiting.reopenNote, note], tx);
/** Everything that waited for a payment and doesn't any more: of one workspace right after money moved, of all in the worker's round. In any order, so that some that keep failing never hold up the others. */
export async function sendWaiting(tenantId?: string, limit = 100): Promise<number> {
  const rows = await queryAsSystem<{ id: string; tenantId: string }>(
    `select s.id, s."tenantId" from "PortalSubmission" s where s.status = 'WAITING_PAYMENT' and ($1::text is null or s."tenantId" = $1)
      and not exists (select 1 from "PortalCharge" c where c."tenantId" = s."tenantId" and c."submissionId" = s.id and c."neededToSubmit" and c.status in ('DUE', 'PARTLY_PAID')) order by random() limit $2`, [tenantId ?? null, limit]);
  let sent = 0;
  for (const row of rows) {
    try { if (await runInWorkspace(row.tenantId, () => sendWaitingOne(row.tenantId, row.id))) sent += 1; } catch (error) { logEvent("warn", "portal_waiting_item", { tenantId: row.tenantId, submissionId: row.id, error: error instanceof Error ? error.message.slice(0, 160) : "" }); }
  }
  return sent;
}
/** "Change my answers": it doesn't wait for the payment any more, and is what it was before. */
export async function takeBack(site: SiteContext, account: AccountRow, submissionId: string) {
  return withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    const row = await ownSubmission(site, account, submissionId, tx, true);
    if (row.status !== "WAITING_PAYMENT" || !row.waiting) { if (editableSteps(row, sideOf(account)).size) return { status: row.status }; throw locked(row); }
    if (!mayTakeBack(row, sideOf(account))) throw locked(row);
    await openAgain(tx, row, row.waiting, null);
    await addEvent(tx, row, "TAKEN_BACK", actorOfAccount(account), true);
    return { status: row.waiting.from };
  });
}
export const mayTakeBack = (row: SubmissionRow, side: Side) => row.status === "WAITING_PAYMENT" && !!row.waiting && editableSteps({ form: row.form, status: row.waiting.from, openSections: row.waiting.openSections }, side).size > 0;

/** Staff have heard of it: not while it is filled in for the first time, nor while that waits for the payment. */
const wasSentIn = (row: SubmissionRow) => row.status !== "IN_PROGRESS" && (row.status !== "WAITING_PAYMENT" || row.waiting?.from === "REOPENED");
export async function withdraw(site: SiteContext, account: AccountRow, submissionId: string) {
  const words = packOf(site.portal.packKey).words;
  let closed: string[] = [];
  const row = await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    const found = await ownSubmission(site, account, submissionId, tx, true);
    if (found.status === "WITHDRAWN") return null;
    if (found.status === "CLOSED") throw new PortalError("This is closed.", 409);
    await execute(`update "PortalSubmission" set status = 'WITHDRAWN', "withdrawnAt" = now(), "openSections" = '[]'::jsonb, waiting = null, "backNote" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [site.tenantId, found.id], tx);
    closed = await closeSubmissionPayments(tx, site.tenantId, [found.id]);
    await addEvent(tx, found, "WITHDRAWN", actorOfAccount(account), true);
    await markForSync(tx, site.tenantId, found.id);
    return found;
  });
  void closePagesAtGateway(site.tenantId, closed).catch(() => undefined);
  if (row && !site.isTest) { await syncSubmission(site.tenantId, row.id); if (wasSentIn(row)) await tellStaff(site, row.id, `Withdrawn: ${words.one} no. ${row.number}`, (who) => `${who} withdrew ${row.title || row.form.name} on "${site.portal.name}".`); }
  return { ok: true };
}

/**
 * Words with a name in them get the name the lead has in the CRM, and the notification says which lead it is: that is
 * how a reader whose role hides names gets it without (notification-privacy.ts). Never the name the visitor typed.
 */
export type StaffWords = string | ((who: string) => string);
const leadName = async (tenantId: string, leadId: string | null | undefined) => (leadId ? (await queryOne<{ name: string | null }>(`select name from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, leadId]))?.name?.trim() : null) || "Somebody";
const inWords = (words: StaffWords, who: string) => (typeof words === "string" ? words : words(who));
/** The lead's owner hears of it; without one, the admins do. */
export async function tellStaff(site: Pick<SiteContext, "tenantId">, submissionId: string, title: string, message: StaffWords, key?: string) {
  const submission = await submissionById(site.tenantId, submissionId), lead = submission ? await currentLead(site.tenantId, submission.leadId) : null;
  const words = inWords(message, await leadName(site.tenantId, lead?.id)), about = lead ? { leadId: lead.id } : {};
  if (!lead?.ownerId) return tellAdmins(site.tenantId, title, words, { submissionId, ...about }, key);
  await createUserNotification({ tenantId: site.tenantId, userId: lead.ownerId, title, message: words, data: { entityType: "PORTAL_SUBMISSION", entityId: submissionId, submissionId, ...about }, category: "PORTALS", ...newsId(key, lead.ownerId) }).catch(() => undefined);
}

export const mySubmissions = ownSubmissions;
export const answersShown = (form: PortalForm, answers: Answers) => visibleSteps(form, answers).map((step) => ({ id: step.id, title: step.title, fields: step.fields.filter((field) => !NO_ANSWER_TYPES.has(field.type)).map((field) => ({ field, value: answers[field.key] })) }));
export type { Queryable };
export async function tellStaffOfLead(tenantId: string, ownerId: string | null, leadId: string, title: string, message: StaffWords) {
  if (ownerId) await createUserNotification({ tenantId, userId: ownerId, title, message: inWords(message, await leadName(tenantId, leadId)), data: { entityType: "LEAD", entityId: leadId }, category: "PORTALS" }).catch(() => undefined);
}
