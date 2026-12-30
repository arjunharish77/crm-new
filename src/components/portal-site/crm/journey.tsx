"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import type { SiteCard, SiteMissing, SiteSubmissionDetail, SiteSubmissionState } from "@/lib/portals/site-types";
import { portalCall, usePortalSite } from "../context";
import { InterviewPanel, useWhen } from "./interview";
import { Charges } from "./payments";
import { StaffSends } from "./staff";
import { BlockTitle, goSignIn, handsOver as givesAway, Loading, pagesOf, Problem, troubleOf, useDay, useSay, useSubmission, useWhich, Which } from "./shared";
import { BackNote, editing, Papers, TakeBack, toneOf } from "./submissions";

// Everything from starting to sending in, on one page: a card for the form, one for the documents and one for the
// payment, in any order, and the one button that sends it in. The server says what each card shows (journeyOf), so
// another kind of card needs its title here and, if it is more than words and a link, its inside.

const STATE_TONES: Record<SiteCard["state"], string> = { TODO: "warning", WAITING: "neutral", DONE: "success" };
type Inside = (about: { submission: SiteSubmissionDetail; reload: () => Promise<void> }) => ReactNode;
/** What can be done in the card itself. A card without an entry has its words and its link only. */
const INSIDE: Partial<Record<SiteCard["kind"], Inside>> = {
  DOCUMENTS: ({ submission, reload }) => <Papers submission={submission} reload={reload} />,
  INTERVIEW: ({ submission, reload }) => <InterviewPanel submission={submission} reload={reload} inCard />,
  PAYMENT: ({ submission, reload }) => <Charges submissionId={submission.id} onNews={() => void reload()} />,
};
export const cardId = (kind: SiteCard["kind"]) => kind.toLowerCase();
const PLACE_OF: Record<SiteMissing["kind"], SiteCard["kind"]> = { FORM: "FORM", DOCUMENT: "DOCUMENTS", PAYMENT: "PAYMENT" };

export function JourneyBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), which = useWhich(), { value: found, trouble, reload } = useSubmission(which.id), props = node.props as { title?: string; text?: string }, state = found?.state;
  // The builder's example is under review on the status page; here it is one that is still being filled in.
  const value = found && !site.isReal ? { ...found, status: { label: "Not sent in yet", text: null } } : found;
  // The payment is confirmed by the bank, not here: the page looks again while it waits for that.
  useEffect(() => { if (state !== "WAITING_PAYMENT" || !site.isReal) return; const timer = setInterval(() => { if (document.visibilityState === "visible") void reload(); }, 20_000); return () => clearInterval(timer); }, [state, site.isReal, reload]);
  // A link to one card, such as #payment: the cards are only there once everything was read.
  const isRead = !!value;
  useEffect(() => { const id = window.location.hash.slice(1); if (isRead && site.isReal && /^[a-z]+$/.test(id)) document.getElementById(id)?.scrollIntoView({ block: "start" }); }, [isRead, site.isReal]);
  if (which.isEmpty) return <p className="p-empty">{say("noForm")}</p>;
  if (!value) return trouble ?? which.trouble ? <Problem trouble={(trouble ?? which.trouble)!} onRetry={() => void reload()} /> : <Loading height={360} />;
  return (
    <div className="p-stack">
      <BlockTitle node={node} />
      {props.text ? <p className="p-muted" style={{ whiteSpace: "pre-line" }}>{site.t(`${node.id}.text`, props.text)}</p> : null}
      <Which which={which} />
      <div className="p-stack" data-gap="small">
        <p className="p-small p-muted">{say("number", { number: value.number })}</p>
        <div className="p-spread"><h1 className="p-heading" data-size="3">{value.title}</h1><span className="p-badge" data-tone={toneOf(value)}>{site.said(value.status.label)}</span></div>
        {value.state !== "WAITING_PAYMENT" && value.status.text ? <p style={{ whiteSpace: "pre-line" }}>{site.said(value.status.text)}</p> : null}
      </div>
      {value.state === "REOPENED" ? <div className="p-notice" data-tone="warning"><strong>{say("reopened")}</strong>{value.reopenNote ? <p style={{ whiteSpace: "pre-line" }}>{value.reopenNote}</p> : null}</div> : null}
      <BackNote submission={value} />
      <div className="p-journey">
        {value.cards.length ? <ul className="p-stack p-journey-cards">{value.cards.map((card) => <Card key={card.kind} card={card} submission={value} reload={reload} />)}</ul> : null}
        <SendBox key={value.id} submission={value} reload={reload} />
      </div>
    </div>
  );
}

function Card({ card, submission, reload }: { card: SiteCard; submission: SiteSubmissionDetail; reload: () => Promise<void> }) {
  const site = usePortalSite(), say = useSay(), when = useWhen(), id = useId(), inside = INSIDE[card.kind], [startedDone] = useState(card.state === "DONE"), [choice, setChoice] = useState<boolean | null>(null);
  // Open where something can be done. A card that gets done while it is looked at doesn't close by itself.
  const isOpen = choice ?? (card.state === "DONE" ? !startedDone : card.state === "TODO" || card.kind === "PAYMENT" || card.kind === "INTERVIEW");
  const title = say(({ FORM: "cardForm", DOCUMENTS: "cardDocuments", PAYMENT: "cardPayment", INTERVIEW: "cardInterview" } as const)[card.kind]), state = say(({ TODO: "cardTodo", WAITING: "cardWaiting", DONE: "cardDone" } as const)[card.state]);
  const mayFill = card.kind === "FORM" && editing(submission) && submission.canEdit, open = submission.feeFirst ? (submission.canChooseAgain ? say("chooseAgain") : null) : mayFill ? say(submission.state === "WAITING_CONFIRM" ? "confirmIt" : card.state === "DONE" ? "yourAnswers" : card.done ? "continueIt" : "fillInForm") : say("yourAnswers");
  const href = card.href ? `${site.base}${card.href}` : null;
  return (
    <li className="p-card p-journey-card" id={cardId(card.kind)} data-state={card.state}>
      <div className="p-stack" data-gap="small">
        <div className="p-spread"><h2 className="p-title" id={id}>{title}</h2><span className="p-badge" data-tone={STATE_TONES[card.state]}>{state}</span></div>
        {card.of ? <div className="p-journey-progress"><div className="p-progress" role="progressbar" aria-labelledby={id} aria-valuenow={card.progress} aria-valuemin={0} aria-valuemax={100} aria-valuetext={say("cardCount", { done: card.done, of: card.of })}><span style={{ inlineSize: `${card.progress}%` }} /></div><span className="p-small p-muted" aria-hidden="true">{say("cardCount", { done: card.done, of: card.of })}</span></div> : null}
        <div className="p-spread">
          <p>{card.kind === "INTERVIEW" && submission.interview?.state === "BOOKED" ? when.both(submission.interview.booking!.startsAt) : site.said(card.text)}</p>
          {inside ? <button type="button" className="p-button" data-look="link" data-size="small" aria-expanded={isOpen} aria-controls={`${id}-in`} aria-label={`${say(isOpen ? "hidePart" : "showPart")}: ${title}`} onClick={() => setChoice(!isOpen)}>{say(isOpen ? "hidePart" : "showPart")}</button>
            : card.kind === "FORM" ? (open ? <a className="p-button" data-look={mayFill && card.state !== "DONE" ? undefined : "outline"} data-size="small" href={href ?? undefined}>{open}</a> : null)
              : href ? <a className="p-button" data-size="small" href={href}>{say("openIt")}</a> : null}
        </div>
      </div>
      {inside ? <div className="p-stack" id={`${id}-in`} hidden={!isOpen}>{isOpen ? inside({ submission, reload }) : null}</div> : null}
    </li>
  );
}

/** What is still missing, the button that sends it in, or the wait for the payment. */
function SendBox({ submission, reload }: { submission: SiteSubmissionDetail; reload: () => Promise<void> }) {
  const site = usePortalSite(), say = useSay(), { day } = useDay(), id = useId(), { form, send } = submission, { form: formPage, status } = pagesOf(site);
  const [declared, setDeclared] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [justSent, setJustSent] = useState(false);
  const { staff } = site, handsOver = givesAway(site), declaration = handsOver ? null : form.declaration, whenPaid = send?.state === "WHEN_PAID";
  async function go() {
    if (busy || !site.isReal) return;
    setBusy(true); setProblem(null);
    try {
      const { status: now } = await portalCall<{ status: SiteSubmissionState }>(`submissions/${encodeURIComponent(submission.id)}/send`, { body: { revision: submission.revision, declaration: declared, whenPaid } });
      setDeclared(false); setJustSent(now === "SUBMITTED");
    } catch (error) { const trouble = troubleOf(error); if (goSignIn(site, trouble)) return; setProblem(trouble.message); }
    await reload(); setBusy(false);
  }
  const hrefOf = (entry: SiteMissing) => (entry.kind === "FORM" && formPage ? `${site.pageHref(formPage.id, submission.id)}${entry.stepId ? `?step=${encodeURIComponent(entry.stepId)}` : ""}` : `#${cardId(PLACE_OF[entry.kind])}`);
  const box = (title: string, inside: ReactNode) => <section className="p-card p-journey-send" data-tone="surface" aria-labelledby={id}><div className="p-stack" data-gap="small"><h2 className="p-title" id={id}>{title}</h2>{inside}{problem ? <p className="p-notice" data-tone="danger" role="alert">{site.said(problem)}</p> : null}</div></section>;
  const toStatus = status && status.id !== site.pageId ? <div><a className="p-button" data-look="outline" data-size="small" href={site.pageHref(status.id, submission.id)}>{say("goToStatus")}</a></div> : null;
  if (submission.state === "SUBMITTED") return box(justSent ? site.t(`form:${form.id}.successTitle`, form.successTitle || say("sentTitle")) : say("sendIn"), <><div role="status">{justSent ? <p style={{ whiteSpace: "pre-line" }}>{site.t(`form:${form.id}.successText`, form.successText)}</p> : submission.submittedAt ? <p>{say("sentOn", { date: day(submission.submittedAt) })}</p> : null}</div>{toStatus}</>);
  if (!send) return submission.state === "WAITING_CONFIRM" ? box(say("sendIn"), <p>{say(staff && !staff.canTell ? "staffCantTell" : "waitsForPerson", { name: staff?.name ?? "" })}</p>) : problem || toStatus ? box(site.said(submission.status.label), toStatus) : null;
  if (send.state === "WAITING") return box(say("waitsPayment"), <><p role="status">{say("waitsPaymentText")}</p>{send.missing.length ? <ul className="p-bullets">{send.missing.map((entry, at) => <li key={at}><a href={hrefOf(entry)}>{site.said(entry.text)}</a></li>)}</ul> : null}<div className="p-inline"><TakeBack submission={submission} onDone={reload} /></div></>);
  if (send.state === "MISSING") return box(say("stillMissing"), <ul className="p-bullets">{send.missing.map((entry, at) => <li key={at}><a href={hrefOf(entry)}>{site.said(entry.text)}</a></li>)}</ul>);
  return box(say("sendIn"), (
    <>
      <p>{say(whenPaid ? "onlyPayment" : "readyToSend")}</p>
      {whenPaid ? <ul className="p-bullets">{send.missing.map((entry, at) => <li key={at}><a href={hrefOf(entry)}>{site.said(entry.text)}</a></li>)}</ul> : null}
      {declaration ? <label className="p-check"><input type="checkbox" checked={declared} onChange={(event) => setDeclared(event.target.checked)} /><span style={{ whiteSpace: "pre-line" }}>{site.t(`form:${form.id}.declaration`, declaration)}</span></label> : null}
      <div><button type="button" className="p-button" disabled={busy || (!!declaration && !declared)} aria-busy={busy} aria-describedby={whenPaid ? `${id}-help` : undefined} onClick={() => void go()}>{busy ? say("sending") : staff && handsOver ? say("staffGive", { name: staff.name }) : whenPaid && !handsOver ? say("sendWhenPaid") : site.t(`form:${form.id}.submitLabel`, form.submitLabel || say("sendIn"))}</button></div>
      {whenPaid ? <p className="p-small p-muted" id={`${id}-help`}>{say(handsOver ? "personPaysLater" : "sendWhenPaidHelp")}</p> : null}
      <StaffSends />
    </>
  ));
}
