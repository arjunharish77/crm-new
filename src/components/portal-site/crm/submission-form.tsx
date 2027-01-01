"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { checkAnswer, checkAnswers, closedSteps, NO_ANSWER_TYPES, visibleSteps, type Answers, type PortalField, type PortalStep, type SimpleField } from "@/lib/portals/forms";
import { waitWords } from "@/lib/portals/journey";
import type { SiteProgramme, SiteSubmissionDetail, SiteSubmissionState } from "@/lib/portals/site-types";
import { portalCall, usePortalSite } from "../context";
import { focusFirstError, FormField, useAnswerWords, type FieldTools } from "./form-fields";
import { Charges } from "./payments";
import { SAMPLE_PROGRAMMES } from "./sample";
import { StaffSends } from "./staff";
import { goSignIn, handsOver as givesAway, Loading, pagesOf, payHref, Problem, troubleOf, useDay, useLoaded, useSay, useSubmission, useWhich, Which } from "./shared";
import { BackNote, TakeBack } from "./submissions";
import { FileList, UploadBox } from "./upload";

// The application or request itself, step by step. Whatever is typed is saved a moment later, so nothing is lost when
// somebody closes the page; "go on" checks the step. The server checks everything again when it is sent in.

export function SubmissionFormBlock({ node }: { node: PortalNode }) {
  const which = useWhich(), submission = useSubmission(which.id), say = useSay(), { steps } = node.props as { steps?: "side" | "top" };
  if (which.isEmpty) return <p className="p-empty">{say("noForm")}</p>;
  if (!submission.value) return submission.trouble ?? which.trouble ? <Problem trouble={(submission.trouble ?? which.trouble)!} onRetry={submission.reload} /> : <Loading height={360} />;
  const { value } = submission;
  // A new start whenever another one is shown or it was opened or closed; not when only its files changed.
  return <><Which which={which} />{value.canEdit ? <Filling key={`${value.id}:${value.state}:${value.openSections.join()}`} submission={value} place={steps ?? "side"} reload={submission.reload} /> : value.feeFirst ? <FeeFirst key={value.id} submission={value} reload={submission.reload} /> : <ReadOnly submission={value} reload={submission.reload} />}</>;
}

const useProgrammes = (form: SiteSubmissionDetail["form"]) => {
  const asks = form.steps.some((step) => step.fields.some((field) => field.type === "programme" || field.type === "intake"));
  return useLoaded<{ programmes: SiteProgramme[] }>(asks ? "programmes" : null, () => ({ programmes: SAMPLE_PROGRAMMES })).value?.programmes ?? null;
};
function StepAnswers({ step, submission, answers, programmes }: { step: PortalStep; submission: SiteSubmissionDetail; answers: Answers; programmes: SiteProgramme[] | null }) {
  const site = usePortalSite(), say = useSay(), words = useAnswerWords();
  return (
    <dl className="p-answers">
      {step.fields.filter((field) => !NO_ANSWER_TYPES.has(field.type)).map((field) => {
        const files = field.type === "file" ? submission.files.filter((file) => file.fieldKey === field.key) : [], shown = field.type === "file" ? files.map((file) => file.fileName).join(", ") || null : words(field, answers[field.key], programmes) ?? (field.type === "programme" ? submission.title : null);
        return <div key={field.id}><dt>{site.t(`field:${field.id}.label`, field.label)}</dt><dd>{shown ?? <span className="p-muted">{say("nothingGiven")}</span>}</dd></div>;
      })}
    </dl>
  );
}
function ReadOnly({ submission, reload }: { submission: SiteSubmissionDetail; reload: () => Promise<void> }) {
  const site = usePortalSite(), say = useSay(), { day } = useDay(), programmes = useProgrammes(submission.form), { journey, status } = pagesOf(site), waits = submission.state === "WAITING_PAYMENT", other = waits ? journey ?? status : status, pay = waits ? payHref(site, submission.id) : null;
  return (
    <div className="p-stack">
      <h1 className="p-heading" data-size="3">{submission.title}</h1>
      {site.staff?.mode === "VIEW" ? null : <div className="p-notice" data-tone="info">{waits ? <strong>{say("waitsPayment")}</strong> : null}<p>{waits ? say("waitsPaymentText") : submission.state === "WAITING_CONFIRM" ? say(site.staff && !site.staff.canTell ? "staffCantTell" : "waitsForPerson", { name: site.staff?.name ?? "" }) : submission.submittedAt ? say("locked", { date: day(submission.submittedAt) }) : say("lockedNow")}</p>{pay ? <a href={pay}>{say("goPay")}</a> : other && other.id !== site.pageId ? <a href={site.pageHref(other.id, submission.id)}>{say("goToStatus")}</a> : null}</div>}
      {submission.canTakeBack ? <div className="p-inline"><TakeBack submission={submission} onDone={reload} /></div> : null}
      <h2 className="p-title">{say("yourAnswers")}</h2>
      {visibleSteps(submission.form, submission.answers).map((step) => <section key={step.id} className="p-stack" data-gap="small"><h3 className="p-strong">{site.t(`step:${step.id}.title`, step.title)}</h3><StepAnswers step={step} submission={submission} answers={submission.answers} programmes={programmes} /></section>)}
    </div>
  );
}

/** The form waits for a fee: what has to be paid, right here, and another choice for whoever chose the wrong one. */
function FeeFirst({ submission, reload }: { submission: SiteSubmissionDetail; reload: () => Promise<void> }) {
  const site = usePortalSite(), say = useSay(), prefix = useId(), programmes = useProgrammes(submission.form), [answers, setAnswers] = useState<Answers>(submission.answers), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), { journey } = pagesOf(site);
  const fields = submission.canChooseAgain ? submission.form.steps.flatMap((step) => step.fields).filter((field) => field.type === "intake" || (field.type === "programme" && !submission.subject.programId)) : [];
  const tools: FieldTools = { prefix, errors: {}, onChange: (key, value) => setAnswers((now) => ({ ...now, [key]: value })), onLeave: () => undefined, programmes, lockedProgrammeId: submission.subject.programId ?? null, file: () => null };
  async function choose() {
    if (busy || !site.isReal) return;
    setBusy(true); setProblem(null);
    try { await portalCall(`submissions/${encodeURIComponent(submission.id)}`, { method: "PATCH", body: { answers, revision: submission.revision } }); } catch (error) { const trouble = troubleOf(error); if (goSignIn(site, trouble)) return; setProblem(trouble.message); }
    await reload(); setBusy(false);
  }
  return (
    <div className="p-stack">
      <div className="p-spread"><p className="p-small p-muted">{submission.title} · {say("number", { number: submission.number })}</p>{journey && journey.id !== site.pageId ? <a className="p-small" href={site.pageHref(journey.id, submission.id)}>{say("backToAll")}</a> : null}</div>
      <h1 className="p-heading" data-size="3">{submission.title}</h1>
      <BackNote submission={submission} />
      <div className="p-notice" data-tone="info"><strong>{site.said(submission.feeFirst!)}</strong>{submission.lastStep ? <p>{say("typedKept")}</p> : null}</div>
      <Charges submissionId={submission.id} only={(charge) => charge.opensForm} onNews={() => void reload()} nothing={false} />
      {fields.length ? <details><summary className="p-small">{say("chooseAgain")}</summary><div className="p-stack" data-gap="small" style={{ marginBlockStart: 12 }}><div className="p-form-grid">{fields.map((field) => <FormField key={field.id} field={field} value={answers[field.key]} answers={answers} tools={tools} />)}</div><div><button type="button" className="p-button" data-look="outline" data-size="small" disabled={busy || fields.every((field) => answers[field.key] === submission.answers[field.key])} aria-busy={busy} onClick={() => void choose()}>{say("save")}</button></div></div></details> : null}
      {problem ? <p className="p-notice" data-tone="danger" role="alert">{site.said(problem)}</p> : null}
    </div>
  );
}

type Saved = { revision: number; progress: number; answers: Answers; errors: Record<string, string>; /** Another programme or intake: fees and papers may be others too. */ changed?: boolean };
/** Saves one after the other: what is typed while one is on its way goes with the next. */
function useSaving(submission: SiteSubmissionDetail, onNewer: (answers: Answers) => void, reload: () => Promise<void>) {
  const site = usePortalSite(), revision = useRef(submission.revision), waiting = useRef<Promise<unknown>>(Promise.resolve()), latest = useRef<Answers>(submission.answers), dirty = useRef(false), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [state, setState] = useState<"saved" | "saving" | "waiting" | "failed">("saved"), [problem, setProblem] = useState<string | null>(null);
  const save = useCallback((more: { stepId?: string; done?: boolean } = {}): Promise<Saved | null> => {
    clearTimeout(timer.current);
    const work = async (): Promise<Saved | null> => {
      dirty.current = false; setState("saving");
      try {
        const saved = await portalCall<Saved>(`submissions/${encodeURIComponent(submission.id)}`, { method: "PATCH", body: { answers: latest.current, revision: revision.current, ...more } });
        revision.current = saved.revision; setProblem(null); setState(dirty.current ? "waiting" : "saved");
        if (saved.changed) void reload();
        return saved;
      } catch (error) {
        const trouble = troubleOf(error);
        dirty.current = true;
        if (goSignIn(site, trouble)) return null;
        if (trouble.code === "CHANGED") {
          // Somebody (often the same person on a phone) saved a newer version: that one counts.
          const newest = (await portalCall<{ submission: SiteSubmissionDetail }>(`submissions/${encodeURIComponent(submission.id)}`)).submission;
          revision.current = newest.revision; latest.current = newest.answers; dirty.current = false; onNewer(newest.answers); setState("saved");
        } else if (trouble.code === "FEE_FIRST" || trouble.code === "STEP_CLOSED" || trouble.code === "LOCKED") { dirty.current = false; setState("saved"); void reload(); } else setState("failed");
        setProblem(trouble.message);
        return null;
      }
    };
    const next = waiting.current.then(work, work);
    waiting.current = next.catch(() => null);
    return next;
  }, [submission.id, site, onNewer, reload]);
  const typed = useCallback((answers: Answers) => { latest.current = answers; if (!site.isReal) return; dirty.current = true; setState("waiting"); clearTimeout(timer.current); timer.current = setTimeout(() => void save(), 1500); }, [save, site.isReal]);
  useEffect(() => {
    // Leaving with something unsaved: it is sent at once, and the browser asks if that isn't done yet.
    const leaving = (event: BeforeUnloadEvent) => { if (dirty.current) { void save(); event.preventDefault(); } };
    const hidden = () => { if (document.visibilityState === "hidden" && dirty.current) void save(); };
    window.addEventListener("beforeunload", leaving); document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("beforeunload", leaving); document.removeEventListener("visibilitychange", hidden); clearTimeout(timer.current); };
  }, [save]);
  return { save, typed, state, problem, revision };
}

const REVIEW = "check-and-send";
function Filling({ submission, place, reload }: { submission: SiteSubmissionDetail; place: "side" | "top"; reload: () => Promise<void> }) {
  const site = usePortalSite(), say = useSay(), prefix = useId(), { form } = submission, programmes = useProgrammes(form), box = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null), moved = useRef(false);
  const [answers, setAnswers] = useState<Answers>(submission.answers), [errors, setErrors] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [declared, setDeclared] = useState(false), [sent, setSent] = useState(false);
  const saving = useSaving(submission, setAnswers, reload);
  const steps = useMemo(() => visibleSteps(form, answers).filter((step) => submission.openSections.includes(step.id)), [form, answers, submission.openSections]);
  const files = useMemo(() => { const counts: Record<string, number> = {}; for (const file of submission.files) if (file.state !== "UNSAFE" && file.state !== "REFUSED") counts[file.fieldKey] = (counts[file.fieldKey] ?? 0) + 1; return counts; }, [submission.files]);
  const [current, setCurrent] = useState<string>(() => { const asked = site.isReal ? new URLSearchParams(window.location.search).get("step") : null; if (asked && steps.some((step) => step.id === asked)) return asked; const last = steps.findIndex((step) => step.id === submission.lastStep); return (submission.state === "IN_PROGRESS" && last >= 0 ? steps[last + 1]?.id ?? REVIEW : steps[0]?.id) ?? REVIEW; });
  const at = steps.findIndex((step) => step.id === current), step = at >= 0 ? steps[at] : null, isReview = !step;
  // A tick is for a step somebody has been through or filled in, not for one that merely asks nothing that must be answered.
  const [passed, setPassed] = useState<ReadonlySet<string>>(() => new Set(submission.state === "IN_PROGRESS" ? steps.slice(0, steps.findIndex((step) => step.id === submission.lastStep) + 1).map((step) => step.id) : steps.map((step) => step.id)));
  // Going to another step: its heading is read out and comes into view.
  useEffect(() => { if (!moved.current) return; moved.current = false; heading.current?.focus({ preventScroll: true }); box.current?.scrollIntoView({ block: "start" }); }, [current]);
  const go = (id: string) => { moved.current = true; setErrors({}); setProblem(null); setCurrent(id); };
  const missing = useMemo(() => checkAnswers({ steps }, answers, { files, today: site.today() }).errors, [steps, answers, files, site]);
  const closed = useMemo(() => closedSteps(form, answers, { files, unpaidFees: new Set(submission.unpaidFees.map((fee) => fee.id)), today: site.today() }), [form, answers, files, submission.unpaidFees, site]);
  const whyClosed = (id: string) => { const waits = closed.get(id); return waits ? site.said(waitWords(waits, submission.unpaidFees, (step) => { const other = form.steps.find((entry) => entry.id === step); return other ? site.t(`step:${step}.title`, other.title) : ""; })) : null; };
  const stepDone = (entry: PortalStep) => !closed.has(entry.id) && entry.fields.every((field) => !missing[field.key]);
  const ticked = (entry: PortalStep) => stepDone(entry) && (passed.has(entry.id) || entry.fields.some((field) => field.required && (field.key in answers || files[field.key])));

  const latest = useRef({ answers, typed: saving.typed });
  useEffect(() => { latest.current = { answers, typed: saving.typed }; });
  const change = useCallback((key: string, value: unknown) => {
    setAnswers((now) => { const next = { ...now }; if (value === "" || value === undefined) delete next[key]; else next[key] = value; return next; });
    const next = { ...latest.current.answers, [key]: value }; if (value === "" || value === undefined) delete next[key];
    latest.current.answers = next; latest.current.typed(next);
    setErrors((now) => { if (!(key in now)) return now; const { [key]: _gone, ...rest } = now; return rest; });
  }, []);
  // Leaving a question: what was typed is looked at, but nobody is told that something is missing yet.
  const leave = useCallback((field: PortalField) => { const value = latest.current.answers[field.key], { error } = checkAnswer(field, value, { partial: true, today: site.today() }); if (error) setErrors((now) => ({ ...now, [field.key]: error })); }, [site]);
  const canSend = useCallback((field: SimpleField) => {
    const mine = submission.files.filter((file) => file.fieldKey === field.key), good = mine.filter((file) => file.state !== "UNSAFE" && file.state !== "REFUSED").length;
    return <div className="p-stack" data-gap="small"><FileList submissionId={submission.id} files={mine} canRemove onChanged={() => void reload()} /><UploadBox submissionId={submission.id} fieldKey={field.key} accept={field.accept ?? ["pdf", "jpg", "png"]} room={(field.maxFiles ?? 1) - good} label={site.t(`field:${field.id}.label`, field.label)} onDone={() => void reload()} /></div>;
  }, [submission.files, submission.id, reload, site]);
  const tools: FieldTools = { prefix, errors, onChange: change, onLeave: leave, programmes, lockedProgrammeId: submission.subject.programId ?? null, file: canSend };

  // Everything but a fee: it can be handed in now and goes in by itself once that is paid.
  const whenPaid = site.isReal && !submission.canSubmit;
  async function next() {
    if (!step || busy) return;
    if (closed.has(step.id)) { go(steps[at + 1]?.id ?? REVIEW); return; }
    const wrong = checkAnswers({ steps: [step] }, answers, { files, today: site.today() }).errors;
    if (Object.keys(wrong).length) { setErrors(wrong); setProblem(say("checkFields")); focusFirstError(box.current, Object.keys(wrong)); return; }
    const after = steps[at + 1]?.id ?? REVIEW;
    const passedNow = () => setPassed((now) => new Set(now).add(step.id));
    if (!site.isReal) { passedNow(); go(after); return; }
    setBusy(true);
    const saved = await saving.save({ stepId: step.id, done: true });
    setBusy(false);
    if (!saved) return;
    const here = Object.fromEntries(Object.entries(saved.errors).filter(([key]) => step.fields.some((field) => field.key === key)));
    if (Object.keys(here).length) { setErrors(here); setProblem(say("checkFields")); focusFirstError(box.current, Object.keys(here)); return; }
    passedNow(); go(after);
  }
  async function send() {
    if (busy || !site.isReal) return;
    setBusy(true); setProblem(null);
    try {
      if (saving.state !== "saved" && !(await saving.save())) return;
      const { status: now } = await portalCall<{ status: SiteSubmissionState }>(`submissions/${encodeURIComponent(submission.id)}/send`, { body: { revision: saving.revision.current, declaration: declared, whenPaid } });
      if (now === "WAITING_PAYMENT") await reload(); else setSent(true);
      window.scrollTo({ top: 0 });
    } catch (error) {
      const trouble = troubleOf(error);
      if (goSignIn(site, trouble)) return;
      const wrong = steps.find((entry) => entry.fields.some((field) => trouble.fields[field.key]));
      if (wrong) { go(wrong.id); setErrors(trouble.fields); focusFirstError(box.current, Object.keys(trouble.fields)); }
      setProblem(trouble.message);
      if (trouble.code === "FEE_DUE" || trouble.code === "CHANGED" || trouble.code === "LOCKED" || trouble.code === "FEE_FIRST" || trouble.code === "STEP_CLOSED" || trouble.code === "PAPERS") void reload();
    } finally { setBusy(false); }
  }
  const { journey, status } = pagesOf(site), pay = payHref(site, submission.id), { staff } = site, handsOver = givesAway(site), declaration = form.declaration && !handsOver ? form.declaration : null, whyNot = step ? whyClosed(step.id) : null;
  if (sent && staff) return <div className="p-card" role="status"><div className="p-stack"><h1 className="p-heading" data-size="3">{say(handsOver ? "staffGiven" : "staffSentIn", { name: staff.name })}</h1><p>{say(!handsOver ? (staff.canTell ? "staffSentText" : "staffSentTell") : staff.canTell ? "waitsForPerson" : "staffCantTell", { name: staff.name })}</p></div></div>;
  if (sent) return <div className="p-card" role="status"><div className="p-stack"><h1 className="p-heading" data-size="3">{site.t(`form:${form.id}.successTitle`, form.successTitle || say("sentTitle"))}</h1><p style={{ whiteSpace: "pre-line" }}>{site.t(`form:${form.id}.successText`, form.successText)}</p>{status ? <div><a className="p-button" href={site.pageHref(status.id, submission.id)}>{say("goToStatus")}</a></div> : null}</div></div>;
  const words = { saved: say("savedNow"), saving: say("saving"), waiting: say("saving"), failed: say("notSaved") }[saving.state];
  // Papers of the checklist the form has no question for, when they have to be there first. They are uploaded with the documents.
  const papers = (submission.send?.missing ?? []).filter((entry) => entry.kind === "DOCUMENT" && !entry.stepId), papersPage = journey ?? status;
  const list = [...steps.map((entry) => ({ id: entry.id, title: site.t(`step:${entry.id}.title`, entry.title), done: ticked(entry) })), { id: REVIEW, title: say("checkAndSend"), done: false }];
  return (
    <div ref={box} className="p-form-layout" data-place={place}>
      <nav aria-label={say("steps")}>
        {journey && journey.id !== site.pageId ? <p className="p-small p-back"><a href={site.pageHref(journey.id, submission.id)}>{say("backToAll")}</a></p> : null}
        <p className="p-steps-short p-small p-muted">{say("stepOf", { at: (isReview ? steps.length : at) + 1, of: list.length })}</p>
        <ol className="p-steps" data-place={place}>{list.map((entry) => <li key={entry.id} data-state={entry.id === (step?.id ?? REVIEW) ? "current" : closed.has(entry.id) ? "closed" : entry.done ? "done" : undefined}><button type="button" className="p-step-button" aria-current={entry.id === (step?.id ?? REVIEW) ? "step" : undefined} onClick={() => { if (site.isReal && saving.state !== "saved") void saving.save(); go(entry.id); }}>{entry.title}{entry.done && entry.id !== step?.id ? <span className="p-hidden-text"> ({say("saved")})</span> : null}{closed.has(entry.id) ? <span className="p-small p-muted"> ({say("opensLater")})</span> : null}</button></li>)}</ol>
      </nav>
      <div className="p-stack p-form-main">
        <div className="p-spread"><p className="p-small p-muted">{submission.title} · {say("number", { number: submission.number })}</p>{site.isReal ? <p className={saving.state === "failed" ? "p-small p-error" : "p-small p-muted"} aria-live="polite">{words}</p> : null}</div>
        {submission.state === "REOPENED" ? <div className="p-notice" data-tone="warning"><strong>{say("reopened")}</strong>{submission.reopenNote ? <p style={{ whiteSpace: "pre-line" }}>{submission.reopenNote}</p> : null}</div> : null}
        <BackNote submission={submission} />
        {submission.state === "WAITING_CONFIRM" ? <p className="p-notice" data-tone="info">{say("confirmPartner")}</p> : null}
        <h2 ref={heading} tabIndex={-1} className="p-heading" data-size="3">{step ? site.t(`step:${step.id}.title`, step.title) : say("checkAndSend")}</h2>
        {step?.description ? <p className="p-muted" style={{ whiteSpace: "pre-line" }}>{site.t(`step:${step.id}.description`, step.description)}</p> : null}
        {saving.problem ? <div className="p-notice" data-tone="warning" role="alert"><p>{site.said(saving.problem)}</p>{saving.state === "failed" ? <button type="button" className="p-button" data-look="link" data-size="small" onClick={() => void saving.save()}>{say("tryAgain")}</button> : null}</div> : null}
        {step && whyNot ? <div className="p-notice" data-tone="info"><p>{whyNot}</p><div className="p-inline">{closed.get(step.id)!.feeIds.length && pay ? <a className="p-button" data-look="link" data-size="small" href={pay}>{say("goPay")}</a> : null}{closed.get(step.id)!.steps.map((id) => { const other = steps.find((entry) => entry.id === id); return other ? <button key={id} type="button" className="p-button" data-look="link" data-size="small" onClick={() => go(id)}>{site.t(`step:${id}.title`, other.title)}</button> : null; })}</div></div> : step ? <div className="p-form-grid" key={step.id}>{step.fields.map((field) => <FormField key={field.id} field={field} value={answers[field.key]} answers={answers} tools={tools} error={errors[field.key]} />)}</div> : (
          <>
            <p className="p-muted">{say("checkText")}</p>
            {steps.map((entry) => (
              <section key={entry.id} className="p-card" data-tone="plain">
                <div className="p-spread"><h3 className="p-title">{site.t(`step:${entry.id}.title`, entry.title)}</h3><button type="button" className="p-button" data-look="link" data-size="small" aria-label={`${say("change")}: ${site.t(`step:${entry.id}.title`, entry.title)}`} onClick={() => { go(entry.id); if (!stepDone(entry)) setErrors(checkAnswers({ steps: [entry] }, answers, { files }).errors); }}>{say("change")}</button></div>
                {closed.has(entry.id) ? <p className="p-muted">{whyClosed(entry.id)}</p> : stepDone(entry) ? null : <p className="p-error">{say("missing")}</p>}
                <StepAnswers step={entry} submission={submission} answers={answers} programmes={programmes} />
              </section>
            ))}
            {papers.length ? <div className="p-notice" data-tone="warning"><p>{say("stillMissing")}</p><ul className="p-bullets">{papers.map((entry, at) => <li key={at}>{papersPage && papersPage.id !== site.pageId ? <a href={site.pageHref(papersPage.id, submission.id)}>{site.said(entry.text)}</a> : site.said(entry.text)}</li>)}</ul></div> : null}
            {whenPaid ? <div className="p-notice" data-tone="warning"><p>{say("payFirst")}</p><p>{say(handsOver ? "personPaysLater" : "sendWhenPaidHelp")}</p>{pay ? <a href={pay}>{say("goPay")}</a> : null}</div> : null}
            {declaration ? <label className="p-check"><input type="checkbox" checked={declared} onChange={(event) => setDeclared(event.target.checked)} /><span style={{ whiteSpace: "pre-line" }}>{site.t(`form:${form.id}.declaration`, declaration)}</span></label> : null}
            <StaffSends />
          </>
        )}
        {problem ? <p className="p-notice" data-tone="danger" role="alert">{site.said(problem)}</p> : null}
        <div className="p-form-actions">
          <button type="button" className="p-button" data-look="outline" disabled={busy || at === 0} onClick={() => go((isReview ? steps.at(-1)?.id : steps[at - 1]?.id) ?? REVIEW)}>{say("back")}</button>
          {step ? <button type="button" className="p-button" disabled={busy} aria-busy={busy} onClick={() => void next()}>{say(whyNot ? "next" : "saveAndNext")}</button>
            : <button type="button" className="p-button" disabled={busy || papers.length > 0 || closed.size > 0 || Object.keys(missing).length > 0 || (!!declaration && !declared)} aria-busy={busy} onClick={() => void send()}>{busy ? say("sending") : staff && handsOver ? say("staffGive", { name: staff.name }) : whenPaid && !handsOver ? say("sendWhenPaid") : site.t(`form:${form.id}.submitLabel`, form.submitLabel || say("sendIn"))}</button>}
        </div>
      </div>
    </div>
  );
}
