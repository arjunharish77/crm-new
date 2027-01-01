import { closedSteps, NO_ANSWER_TYPES, checkAnswer, visibleSteps, type Answers, type PortalForm, type StepWaits } from "./forms";
import { chargeTodoText } from "./payments";
import type { SiteCard, SiteCharge, SiteDocument, SiteInterview, SiteMissing, SiteSend, SiteSubmissionState } from "./site-types";

// The way from starting to being sent in, as one set of cards: the form, the documents and the payment, each with its
// own progress, in any order. The server works it out from what it has read already; the builder does the same with its
// sample. Another card (an interview) is one more entry in the list `journeyOf` returns. Pure, client-safe.

const isOpen = (charge: Pick<SiteCharge, "state">) => ["DUE", "LATE", "PARTLY_PAID", "CHECKING"].includes(charge.state);
/** Fees the form as a whole waits for. */
export const feesBeforeForm = <T extends Pick<SiteCharge, "state" | "opensForm">>(charges: readonly T[]): T[] => charges.filter((charge) => charge.opensForm && isOpen(charge));
/** Fees without which it can't be sent in. */
export const feesBeforeSending = <T extends Pick<SiteCharge, "state" | "needed">>(charges: readonly T[]): T[] => charges.filter((charge) => charge.needed && isOpen(charge));
/** Fees a step can wait for. Of one in instalments the first has to be in. */
export function unpaidFeesOf(charges: ReadonlyArray<Pick<SiteCharge, "state" | "feeId" | "part" | "name">>): Array<{ id: string; name: string }> {
  const open = charges.filter((charge) => isOpen(charge) && charge.part <= 1);
  return open.filter((charge, at) => open.findIndex((other) => other.feeId === charge.feeId) === at).map((charge) => ({ id: charge.feeId, name: charge.name }));
}

/** "Application fee" inside a sentence: "application fee". Only words that are never a name: "January fee" stays as it is. */
const inSentence = (name: string) => (/^(Application|Registration|Admission|Enrolment|Enrollment|Tuition|Semester|Exam|Examination|Token|Seat|Booking|Processing|Service|Course|Programme|Program|Hostel|Library|Security|Deposit|Fee|First|Full|Form)\b/.test(name) ? name[0].toLowerCase() + name.slice(1) : name);
const joined = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
export const opensAfterFees = (names: string[]) => `Opens after you pay the ${joined([...new Set(names)].map(inSentence))}.`;
/** Why a step is closed. `titleOf` gives the title of a step in the visitor's language. */
export function waitWords(waits: StepWaits, fees: ReadonlyArray<{ id: string; name: string }>, titleOf: (stepId: string) => string): string {
  const names = waits.feeIds.map((id) => fees.find((fee) => fee.id === id)?.name ?? "fee"), titles = joined(waits.steps.map((id) => `"${titleOf(id)}"`));
  if (!waits.steps.length) return opensAfterFees(names);
  return names.length ? `Opens after you pay the ${joined([...new Set(names)].map(inSentence))} and finish ${titles}.` : `Opens after you finish ${titles}.`;
}

export type JourneyInput = {
  state: SiteSubmissionState; isPartner: boolean; form: Pick<PortalForm, "steps">; answers: Answers; files: Record<string, number>; documents: SiteDocument[]; charges: SiteCharge[];
  /** Steps that may be changed now, those that wait included; empty: nothing may. */
  editable: ReadonlySet<string>;
  /** Admissions: something has to be chosen first. */
  needsProgramme: boolean;
  /** Required papers have to be there before it goes in. Without it they can follow. */
  papersFirst?: boolean;
  formHref: string | null;
  interview?: SiteInterview | null;
  /** The day it is by the workspace's clock, for questions about a date or an age. */
  today?: string;
};
const percent = (done: number, of: number) => (of ? Math.round((done / of) * 100) : 100);

export function journeyOf(input: JourneyInput): { cards: SiteCard[]; send: SiteSend | null } {
  const { state, form, answers, files, documents, charges, editable, today } = input;
  if (state === "WITHDRAWN" || state === "CLOSED") return { cards: [], send: null };
  const steps = visibleSteps(form, answers), title = (id: string) => form.steps.find((step) => step.id === id)?.title ?? "", first = feesBeforeForm(charges), fees = unpaidFeesOf(charges);
  const closed = closedSteps(form, answers, { files, unpaidFees: new Set(fees.map((fee) => fee.id)), today }), changing = editable.size > 0 && !first.length;
  const wrong = (step: (typeof steps)[number], wanted: "FILES" | "OTHERS") => step.fields.filter((field) => !NO_ANSWER_TYPES.has(field.type) && (field.type === "file") === (wanted === "FILES") && !!checkAnswer(field, answers[field.key], { files, today }).error);
  const cards: SiteCard[] = [];

  // The form: its questions without the files, which have a card of their own.
  const asked = steps.flatMap((step) => step.fields).filter((field) => field.required && field.type !== "file" && !NO_ANSWER_TYPES.has(field.type)), unanswered = steps.filter((step) => wrong(step, "OTHERS").length);
  const answered = asked.filter((field) => !checkAnswer(field, answers[field.key], { today }).error).length, hold = steps.find((step) => closed.has(step.id)), isWritten = !unanswered.length && !input.needsProgramme && (asked.length > 0 || Object.keys(answers).length > 0);
  const formCard = (now: SiteCard["state"], text: string): SiteCard => ({ kind: "FORM", state: now, done: answered, of: asked.length, progress: now === "DONE" ? 100 : asked.length ? percent(answered, asked.length) : 0, text, href: input.formHref });
  if (steps.length) cards.push(
    state === "SUBMITTED" ? formCard("DONE", "Sent in")
      : state === "WAITING_PAYMENT" ? formCard("DONE", "Complete")
        : first.length ? formCard("WAITING", opensAfterFees(first.map((charge) => charge.name)))
          : !editable.size ? formCard("WAITING", state === "WAITING_CONFIRM" ? "Waiting for the person's own confirmation" : "This can't be changed any more.")
            : state === "REOPENED" ? formCard("TODO", "Change what we asked for and send it in again")
              : state === "WAITING_CONFIRM" ? formCard("TODO", "Check the answers and send it in")
                : isWritten && !hold ? formCard("DONE", "Everything is filled in")
                  : hold && steps.every((step) => closed.has(step.id) || !wrong(step, "OTHERS").length) && !input.needsProgramme ? formCard("WAITING", `${hold.title}: ${waitWords(closed.get(hold.id)!, fees, title)}`)
                    : formCard("TODO", answered ? "Some answers are still missing." : "Fill in the form"));

  const there = (paper: SiteDocument) => paper.state === "SENT" || paper.state === "CHECKING" || paper.state === "ACCEPTED", papers = documents.filter((paper) => paper.canUpload || paper.files.length || paper.waits || paper.required);
  if (papers.length) {
    const needed = papers.filter((paper) => paper.required), counted = needed.length ? needed : papers, done = counted.filter(there).length, again = papers.find((paper) => paper.canUpload && (paper.state === "REFUSED" || paper.state === "EXPIRED"));
    const next = needed.find((paper) => paper.canUpload && paper.state === "MISSING"), waits = needed.find((paper) => !there(paper) && !paper.canUpload), later = papers.find((paper) => paper.waits);
    const card = (now: SiteCard["state"], text: string): SiteCard => ({ kind: "DOCUMENTS", state: now, done, of: needed.length, progress: percent(done, counted.length), text, href: null });
    cards.push(again ? card("TODO", `Upload again: ${again.name}`) : next ? card("TODO", next.key.startsWith("doc:") && editable.size && !input.papersFirst ? `Upload, now or after sending in: ${next.name}` : `Upload: ${next.name}`)
      : waits ? card("WAITING", waits.waits ?? "Nothing can be uploaded right now.") : !needed.length && !done ? (later && !papers.some((paper) => paper.canUpload) ? card("WAITING", later.waits!) : card("DONE", "None is needed. You can add some if you like."))
        : card("DONE", papers.some((paper) => paper.state === "CHECKING") ? "Uploaded. We are checking the files." : "Everything that is needed is here."));
  }

  if (charges.length) {
    const open = charges.filter(isOpen), payable = open.filter((charge) => charge.state !== "CHECKING"), next = payable.find((charge) => charge.opensForm) ?? payable.find((charge) => charge.needed) ?? payable[0], done = charges.length - open.length;
    const card = (now: SiteCard["state"], text: string): SiteCard => ({ kind: "PAYMENT", state: now, done, of: charges.length, progress: percent(done, charges.length), text, href: null });
    cards.push(next ? card("TODO", chargeTodoText(next)) : open.length ? card("WAITING", "We are checking your payment") : card("DONE", "There is nothing left to pay."));
    // What has to be done first stands first.
    if (first.length) cards.unshift(cards.pop()!);
  }

  if (input.interview) {
    const { state: now, booking } = input.interview, card = (is: SiteCard["state"], text: string): SiteCard => ({ kind: "INTERVIEW", state: is, done: 0, of: 0, progress: is === "DONE" ? 100 : 0, text, href: null });
    // It opens after sending in, so it is what is next and stands first.
    cards.unshift(now === "OPEN" ? card("TODO", "Choose a time for your interview") : now === "BOOKED" ? card("WAITING", booking!.when) : now === "DONE" ? card("DONE", "The interview took place.") : card("WAITING", "You weren't there. Ask us for another time."));
  }

  if (state === "WAITING_PAYMENT") return { cards, send: { state: "WAITING", missing: feesBeforeSending(charges).map((charge) => ({ kind: "PAYMENT", text: chargeTodoText(charge) })) } };
  if (!editable.size) return { cards, send: null };
  const said = new Set<string>(), missing: SiteMissing[] = [], owed = feesBeforeSending(charges).map((charge): SiteMissing => ({ kind: "PAYMENT", text: chargeTodoText(charge) }));
  if (changing) {
    if (input.needsProgramme) missing.push({ kind: "FORM", text: "Choose the programme first." });
    for (const step of steps) {
      const waits = closed.get(step.id);
      if (waits) { missing.push({ kind: "FORM", stepId: step.id, text: `${step.title}: ${waitWords(waits, fees, title)}` }); continue; }
      if (wrong(step, "OTHERS").length) missing.push({ kind: "FORM", stepId: step.id, text: `${step.title}: some answers are missing` });
      for (const field of wrong(step, "FILES")) { said.add(field.key); missing.push({ kind: "DOCUMENT", stepId: step.id, text: `Upload: ${field.label}` }); }
    }
    if (input.papersFirst) for (const paper of documents) if (paper.required && paper.canUpload && !there(paper) && !said.has(paper.key)) missing.push({ kind: "DOCUMENT", text: `${paper.state === "MISSING" ? "Upload" : "Upload again"}: ${paper.name}` });
  }
  return { cards, send: missing.length || !changing ? { state: "MISSING", missing: [...missing, ...owed] } : { state: owed.length ? "WHEN_PAID" : "READY", missing: owed } };
}
