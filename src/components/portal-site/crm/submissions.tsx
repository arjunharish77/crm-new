"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { languageName } from "@/lib/portals/text";
import type { SiteAccount, SiteDocument, SiteMessage, SiteSubmission, SiteSubmissionDetail } from "@/lib/portals/site-types";
import { portalCall, usePortalSite } from "../context";
import { sampleSubmission } from "./sample";
import { BlockTitle, describedBy, Field, goSignIn, goTo, Loading, pagesOf, Problem, startHref, troubleOf, useDay, useLoaded, useSay, useSubmission, useWhich, Which, type Trouble } from "./shared";
import { CodeForm } from "./sign-in";
import { FileList, UploadBox } from "./upload";

// A person's own pages: what they started, where it stands, their papers, questions and details.

export const toneOf = (entry: Pick<SiteSubmission, "state">) => (entry.state === "REOPENED" || entry.state === "WAITING_CONFIRM" || entry.state === "WAITING_PAYMENT" ? "warning" : entry.state === "SUBMITTED" ? "info" : "neutral");
export const editing = (entry: Pick<SiteSubmission, "state">) => entry.state === "IN_PROGRESS" || entry.state === "REOPENED" || entry.state === "WAITING_CONFIRM";

export function MySubmissionsBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), { day } = useDay(), props = node.props as { title?: string; emptyText?: string; startText?: string }, { journey, form, status } = pagesOf(site), isPartner = site.account?.kind === "PARTNER", helps = isPartner || site.staff?.mode === "FILL";
  const { value, trouble, reload } = useLoaded<{ submissions: SiteSubmission[] }>("submissions", () => ({ submissions: [sampleSubmission(site)] })), list = value?.submissions;
  const startText = site.t(`${node.id}.startText`, props.startText || say("start")), start = <a className="p-button" data-look={list?.length ? "outline" : undefined} href={startHref(site)}>{list?.length ? say("newOne") : startText}</a>;
  if (trouble && !list) return <Problem trouble={trouble} onRetry={reload} />;
  if (!list) return <Loading height={160} />;
  return (
    <div className="p-stack">
      <BlockTitle node={node} />
      {list.length ? (
        <ul className="p-stack">
          {list.map((entry) => {
            const waitsForPerson = helps && entry.state === "WAITING_CONFIRM", page = editing(entry) && !waitsForPerson ? journey ?? form : entry.state === "WAITING_PAYMENT" ? journey ?? status : status, action = waitsForPerson || !editing(entry) ? say("openIt") : entry.state === "WAITING_CONFIRM" ? say("confirmIt") : say("continueIt");
            return (
              <li key={entry.id} className="p-card">
                <div className="p-stack" data-gap="small">
                  <div className="p-spread"><h3 className="p-title">{entry.title}</h3><span className="p-badge" data-tone={toneOf(entry)}>{site.said(entry.status.label)}</span></div>
                  <p className="p-small p-muted">{[say("number", { number: entry.number }), entry.submittedAt ? say("sentOn", { date: day(entry.submittedAt) }) : say("startedOn", { date: day(entry.createdAt) }), entry.byPartner && !isPartner ? say("byPartner") : ""].filter(Boolean).join(" · ")}</p>
                  {entry.state === "IN_PROGRESS" ? <div><div className="p-progress" role="progressbar" aria-valuenow={entry.progress} aria-valuemin={0} aria-valuemax={100} aria-label={say("progress", { percent: entry.progress })}><span style={{ inlineSize: `${entry.progress}%` }} /></div><p className="p-small p-muted">{say("progress", { percent: entry.progress })}</p></div> : null}
                  {entry.todo.length && entry.state !== "IN_PROGRESS" ? <ul className="p-bullets">{entry.todo.map((todo, at) => <li key={at}>{site.said(todo.text)}</li>)}</ul> : null}
                  <div className="p-inline">{page ? <a className="p-button" data-size="small" href={site.pageHref(page.id, entry.id)} aria-label={`${action}: ${entry.title}`}>{action}</a> : null}{editing(entry) && status && status.id !== page?.id ? <a className="p-button" data-look="link" data-size="small" href={site.pageHref(status.id, entry.id)}>{say("goToStatus")}</a> : null}{entry.unreadMessages ? <span className="p-badge" data-tone="info">{say("newAnswer")}</span> : null}</div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : <div className="p-empty"><p>{site.t(`${node.id}.emptyText`, props.emptyText ?? "")}</p>{start}</div>}
      {list.length ? <div>{start}</div> : null}
    </div>
  );
}

/** Why it wasn't sent in by itself after the payment. */
export function BackNote({ submission }: { submission: Pick<SiteSubmissionDetail, "backNote"> }) {
  const { said } = usePortalSite(), say = useSay();
  return submission.backNote ? <div className="p-notice" data-tone="warning"><strong>{say("notSentIn")}</strong><p>{said(submission.backNote)}</p></div> : null;
}
/** "Change my answers": it doesn't wait for the payment any more and can be changed again. */
export function TakeBack({ submission, onDone }: { submission: Pick<SiteSubmissionDetail, "id" | "canTakeBack">; onDone: () => Promise<void> }) {
  const site = usePortalSite(), say = useSay(), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  if (!submission.canTakeBack) return null;
  async function back() {
    if (busy || !site.isReal) return;
    setBusy(true); setProblem(null);
    try { await portalCall(`submissions/${encodeURIComponent(submission.id)}/send`, { method: "DELETE" }); } catch (error) { const found = troubleOf(error); if (goSignIn(site, found)) return; setProblem(found.message); }
    // Also after a refusal: it may just have been sent in.
    await onDone(); setBusy(false);
  }
  return <><button type="button" className="p-button" data-look="outline" data-size="small" disabled={busy} aria-busy={busy} onClick={() => void back()}>{say("changeAnswers")}</button>{problem ? <p className="p-error" role="alert">{site.said(problem)}</p> : null}</>;
}

export function SubmissionStatusBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), { day, time } = useDay(), which = useWhich(), { value, trouble, reload } = useSubmission(which.id), props = node.props as { title?: string; showTimeline?: boolean }, { journey, form } = pagesOf(site);
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  if (which.isEmpty) return null;
  if (!value) return trouble ? <Problem trouble={trouble} onRetry={() => void reload()} /> : <Loading height={220} />;
  async function withdraw() {
    if (busy || !site.isReal || !value) return;
    setBusy(true); setProblem(null);
    try { await portalCall(`submissions/${encodeURIComponent(value.id)}/withdraw`, { body: {} }); setAsking(false); await reload(); } catch (error) { setProblem(troubleOf(error).message); } finally { setBusy(false); }
  }
  const next = journey ?? form, canGo = editing(value) && (value.canEdit || !!value.feeFirst) && next && next.id !== site.pageId;
  return (
    <div className="p-stack">
      <Which which={which} />
      <div className="p-card">
        <div className="p-stack" data-gap="small">
          <p className="p-small p-muted">{props.title ? site.t(`${node.id}.title`, props.title) : say("number", { number: value.number })}</p>
          <div className="p-spread"><h1 className="p-heading" data-size="3">{value.title}</h1><span className="p-badge" data-tone={toneOf(value)}>{site.said(value.status.label)}</span></div>
          {value.status.text ? <p style={{ whiteSpace: "pre-line" }}>{site.said(value.status.text)}</p> : null}
          {value.submittedAt ? <p className="p-small p-muted">{say("sentOn", { date: day(value.submittedAt) })}</p> : null}
          {value.facts.length ? <dl className="p-facts">{value.facts.map((fact, at) => <div key={at}><dt>{site.said(fact.label)}</dt><dd style={{ overflowWrap: "anywhere", whiteSpace: "pre-line" }}>{fact.kind === "DAY" ? day(fact.value) : fact.kind === "TIME" ? time(fact.value) : fact.kind === "YESNO" ? say(fact.value === "yes" ? "yes" : "no") : fact.value}</dd></div>)}</dl> : null}
          {value.reopenNote ? <p className="p-notice" data-tone="warning" style={{ whiteSpace: "pre-line" }}>{value.reopenNote}</p> : null}
          <BackNote submission={value} />
          {value.state === "WITHDRAWN" || value.state === "CLOSED" ? null : value.todo.length ? <div><p className="p-strong">{say("todo")}</p><ul className="p-bullets">{value.todo.map((todo, at) => <li key={at}>{site.said(todo.text)}</li>)}</ul></div> : <p className="p-muted">{say("nothingTodo")}</p>}
          <div className="p-inline">
            {canGo ? <a className="p-button" href={site.pageHref(next.id, value.id)}>{say(value.state === "WAITING_CONFIRM" ? "confirmIt" : "continueIt")}</a> : null}
            {!editing(value) && form && form.id !== site.pageId ? <a className="p-button" data-look="link" data-size="small" href={site.pageHref(form.id, value.id)}>{say("yourAnswers")}</a> : null}
            <TakeBack submission={value} onDone={reload} />
            {site.isReal && site.staff?.mode !== "FILL" ? <a className="p-button" data-look="link" data-size="small" href={`/api/portal/submissions/${encodeURIComponent(value.id)}/pdf`} download>{say("asPdf")}</a> : null}
            {value.canWithdraw && !asking ? <button type="button" className="p-button" data-look="link" data-tone="danger" data-size="small" onClick={() => setAsking(true)}>{say("withdraw")}</button> : null}
          </div>
          {asking ? <div className="p-notice" data-tone="warning" role="alert"><p>{say("withdrawSure")}</p><div className="p-inline"><button type="button" className="p-button" data-tone="danger" data-size="small" disabled={busy} aria-busy={busy} onClick={() => void withdraw()}>{say("withdrawYes")}</button><button type="button" className="p-button" data-look="outline" data-size="small" onClick={() => setAsking(false)}>{say("cancel")}</button></div></div> : null}
          {problem ? <p className="p-error" role="alert">{site.said(problem)}</p> : null}
        </div>
      </div>
      {props.showTimeline !== false && value.timeline.length ? <section className="p-stack" data-gap="small"><h2 className="p-title">{say("timeline")}</h2><ol className="p-timeline">{value.timeline.map((entry) => <li key={entry.id}><span className="p-strong">{site.said(entry.title)}</span>{entry.text ? <p>{site.said(entry.text)}</p> : null}<p className="p-small p-muted">{time(entry.at)}</p></li>)}</ol></section> : null}
    </div>
  );
}

const DOCUMENT_TONES: Record<SiteDocument["state"], string> = { MISSING: "neutral", CHECKING: "info", SENT: "info", ACCEPTED: "success", REFUSED: "danger", EXPIRED: "warning" };
export function DocumentsBlock({ node }: { node: PortalNode }) {
  const say = useSay(), which = useWhich(), { value, trouble, reload } = useSubmission(which.id);
  if (which.isEmpty) return null;
  if (!value) return trouble ? <Problem trouble={trouble} onRetry={() => void reload()} /> : <Loading height={180} />;
  return <div className="p-stack"><BlockTitle node={node} /><Which which={which} />{value.documents.length ? <Papers submission={value} reload={reload} /> : <p className="p-empty">{say("documentsNone")}</p>}</div>;
}
/** Every file that is asked for, of all steps of the form and of the CRM's own list. */
export function Papers({ submission, reload }: { submission: SiteSubmissionDetail; reload: () => Promise<void> }) {
  const { said } = usePortalSite(), say = useSay();
  // A file that is being checked: the page looks again by itself.
  const checking = submission.documents.some((entry) => entry.state === "CHECKING");
  useEffect(() => { if (!checking) return; const timer = setInterval(() => { if (document.visibilityState === "visible") void reload(); }, 10_000); return () => clearInterval(timer); }, [checking, reload]);
  const words = { MISSING: say("docMissing"), CHECKING: say("fileChecking"), SENT: say(submission.submittedAt ? "docSent" : "fileReady"), ACCEPTED: say("fileAccepted"), REFUSED: say("fileRefused"), EXPIRED: say("docExpired") };
  return (
    <ul className="p-stack p-papers">
      {submission.documents.map((entry) => {
        const room = entry.maxFiles - entry.files.filter((file) => file.state !== "REFUSED" && file.state !== "UNSAFE").length;
        return (
          <li key={entry.key} className="p-card p-paper" data-tone="plain">
            <div className="p-stack" data-gap="small">
              <div className="p-spread"><h3 className="p-title">{entry.name}{entry.required ? null : <span className="p-small p-muted"> ({say("optional")})</span>}</h3><span className="p-badge" data-tone={DOCUMENT_TONES[entry.state]}>{words[entry.state]}</span></div>
              {entry.description ? <p className="p-small p-muted">{entry.description}</p> : null}
              {entry.reason && !entry.files.some((file) => file.reason) ? <p className="p-error">{entry.reason}</p> : null}
              {entry.waits && entry.state === "MISSING" ? <p className="p-small p-muted">{said(entry.waits)}</p> : null}
              <FileList submissionId={submission.id} files={entry.files} canRemove={entry.canUpload} onChanged={() => void reload()} />
              {entry.canUpload ? <UploadBox submissionId={submission.id} fieldKey={entry.key} accept={entry.accept} room={room} label={entry.name} onDone={() => void reload()} /> : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

const SAMPLE_MESSAGES = (): { messages: SiteMessage[] } => ({ messages: [{ id: "a", from: "PERSON", author: "", body: "When do classes start?", createdAt: "2026-12-01T06:00:00Z" }, { id: "b", from: "STAFF", author: "Admissions", body: "On 1 July. You get the timetable two weeks before.", createdAt: "2026-12-01T09:00:00Z" }] });
export function MessagesBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), id = useId(), { time } = useDay(), props = node.props as { placeholder?: string }, page = site.document.pages.find((entry) => entry.id === site.pageId), about = page?.param === "submission" ? site.param : null;
  const { value, trouble, reload } = useLoaded(site.questions ? `messages${about ? `?submission=${encodeURIComponent(about)}` : ""}` : null, SAMPLE_MESSAGES), [text, setText] = useState(""), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), key = useRef<string | null>(null);
  // Answers arrive while the page is open and looked at.
  useEffect(() => { if (!site.isReal || !site.questions) return; const timer = setInterval(() => { if (document.visibilityState === "visible") reload(); }, 45_000); return () => clearInterval(timer); }, [site.isReal, site.questions, reload]);
  if (!site.questions) return site.isReal ? null : <p className="p-placeholder">{say("questionsClosed")}</p>;
  async function ask(event: FormEvent) {
    event.preventDefault();
    if (busy || !site.isReal || !text.trim()) return;
    setBusy(true); setProblem(null); key.current ??= crypto.randomUUID();
    try { await portalCall("messages", { body: { body: text, submissionId: about, requestKey: key.current } }); key.current = null; setText(""); reload(); } catch (error) { const found = troubleOf(error); if (!goSignIn(site, found)) setProblem(found.message); } finally { setBusy(false); }
  }
  return (
    <section className="p-stack">
      <BlockTitle node={node} />
      {trouble && !value ? <Problem trouble={trouble} onRetry={reload} /> : !value ? <Loading height={100} /> : value.messages.length ? (
        <ol className="p-messages" aria-live="polite">{value.messages.map((entry) => <li key={entry.id} className="p-message" data-from={entry.from === "PERSON" ? "me" : "them"}><p className="p-small p-strong">{entry.from === "PERSON" ? say("you") : entry.author}</p><p style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{entry.body}</p><p className="p-small p-muted">{time(entry.createdAt)}</p></li>)}</ol>
      ) : <p className="p-muted">{say("noQuestions")}</p>}
      <form className="p-stack" data-gap="small" onSubmit={ask}>
        <Field id={id} label={say("yourQuestion")} error={problem}><textarea id={id} className="p-input" rows={3} maxLength={5000} disabled={!!site.staff} value={text} placeholder={site.t(`${node.id}.placeholder`, props.placeholder ?? "")} aria-invalid={!!problem} aria-describedby={describedBy(id, problem)} onChange={(event) => setText(event.target.value)} /></Field>
        <div><button className="p-button" type="submit" disabled={busy || !text.trim()} aria-busy={busy}>{say("send")}</button></div>
      </form>
    </section>
  );
}

export function ProfileBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), id = useId(), { value, trouble, reload } = useLoaded<{ account: SiteAccount }>("me", () => ({ account: site.account ?? { id: "sample", name: "Sample Person", email: "sample@example.com", phone: null, emailVerified: true, phoneVerified: false, kind: "PERSON", locale: null } }));
  const [busy, setBusy] = useState(false), [said, setSaid] = useState<{ tone: string; text: string } | null>(null), [fields, setFields] = useState<Record<string, string>>({}), account = value?.account, languages = [site.document.languages.main, ...site.document.languages.others];
  if (!account) return trouble ? <Problem trouble={trouble} onRetry={reload} /> : <Loading height={240} />;
  const isPartner = account.kind === "PARTNER", isFixed = isPartner || !!site.staff;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !site.isReal) return;
    const form = new FormData(event.currentTarget), locale = String(form.get("language") ?? "") || null;
    setBusy(true); setSaid(null); setFields({});
    try {
      await portalCall("me", { method: "PATCH", body: { ...(isPartner ? {} : { name: String(form.get("name") ?? "") }), locale } });
      if (locale && locale !== site.language) { const next = new URL(window.location.href); next.searchParams.set("lang", locale); goTo(next.toString()); return; }
      setSaid({ tone: "success", text: say("saved") }); reload();
    } catch (error) { const found = troubleOf(error); if (!goSignIn(site, found)) { setFields(found.fields); setSaid({ tone: "danger", text: found.message }); } } finally { setBusy(false); }
  }
  return (
    <div className="p-stack">
      <BlockTitle node={node} />
      <form className="p-card" onSubmit={save} noValidate>
        <div className="p-stack">
          {isPartner ? <p className="p-notice" data-tone="info">{say("partnerName")}</p> : null}
          <Field id={`${id}-n`} label={say("name")} error={fields.name}><input id={`${id}-n`} className="p-input" name="name" defaultValue={account.name} maxLength={120} autoComplete="name" readOnly={isFixed} aria-invalid={!!fields.name} aria-describedby={describedBy(`${id}-n`, fields.name)} /></Field>
          {languages.length > 1 ? <Field id={`${id}-l`} label={say("language")}><select id={`${id}-l`} className="p-input" name="language" defaultValue={account.locale ?? site.language}>{languages.map((code) => <option key={code} value={code}>{languageName(code)}</option>)}</select></Field> : null}
          {said ? <p className="p-notice" data-tone={said.tone} role="status">{site.said(said.text)}</p> : null}
          {site.staff || (isPartner && languages.length < 2) ? null : <div><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{say("save")}</button></div>}
        </div>
      </form>
      <Contact kind="email" value={account.email} isConfirmed={account.emailVerified} canChange={!isFixed} onChanged={reload} />
      <Contact kind="phone" value={account.phone} isConfirmed={account.phoneVerified} canChange={!isFixed && site.signIn.mode !== "EMAIL"} onChanged={reload} />
      <div><a className="p-button" data-look="outline" href={site.linkHref({ to: "signout" }) ?? undefined}>{say("signOut")}</a> {site.staff ? null : <button type="button" className="p-button" data-look="link" data-size="small" onClick={async () => { if (!site.isReal) return; await portalCall("signout", { body: { everywhere: true } }).catch(() => undefined); goTo(`${site.base}/`); }}>{say("signOutEverywhere")}</button>}</div>
    </div>
  );
}
/** An address of the person. A new one counts once its own code was typed in. */
function Contact({ kind, value, isConfirmed, canChange, onChanged }: { kind: "email" | "phone"; value: string | null; isConfirmed: boolean; canChange: boolean; onChanged: () => void }) {
  const site = usePortalSite(), say = useSay(), id = useId(), [step, setStep] = useState<"shown" | "typing" | "code" | "done">("shown"), [next, setNext] = useState(""), [busy, setBusy] = useState(false), [trouble, setTrouble] = useState<Trouble | null>(null), byPhone = kind === "phone";
  const ask = () => portalCall("me/contact", { body: { [kind]: next } }), error = trouble?.fields[kind] ?? trouble?.message;
  return (
    <section className="p-card" data-tone="plain" aria-label={say(kind)}>
      <div className="p-stack" data-gap="small">
        <div className="p-spread"><div><p className="p-small p-muted">{say(kind)}</p><p style={{ overflowWrap: "anywhere" }}>{value ?? say("none")}</p></div>{value ? <span className="p-badge" data-tone={isConfirmed ? "success" : "neutral"}>{say(isConfirmed ? "confirmed" : "notConfirmed")}</span> : null}</div>
        {step === "done" ? <p className="p-small" role="status">{say("contactChanged")}</p> : null}
        {canChange && (step === "shown" || step === "done") ? <div><button type="button" className="p-button" data-look="link" data-size="small" aria-label={`${say("change")}: ${say(kind)}`} onClick={() => { setNext(""); setTrouble(null); setStep("typing"); }}>{say("change")}</button></div> : null}
        {step === "typing" ? (
          <form className="p-stack" data-gap="small" noValidate onSubmit={async (event) => { event.preventDefault(); if (busy || !site.isReal) return; setBusy(true); setTrouble(null); try { await ask(); setStep("code"); } catch (caught) { setTrouble(troubleOf(caught)); } finally { setBusy(false); } }}>
            <Field id={id} label={say(byPhone ? "newPhone" : "newEmail")} error={error} help={byPhone ? say("signInPhoneHelp") : undefined}><input id={id} className="p-input" type={byPhone ? "tel" : "email"} autoComplete={byPhone ? "tel" : "email"} autoFocus maxLength={254} value={next} aria-invalid={!!error} aria-describedby={describedBy(id, error, byPhone ? "help" : undefined)} onChange={(event) => setNext(event.target.value)} /></Field>
            <div className="p-inline"><button className="p-button" data-size="small" type="submit" disabled={busy} aria-busy={busy}>{say("sendCode")}</button><button className="p-button" data-look="link" data-size="small" type="button" onClick={() => setStep("shown")}>{say("cancel")}</button></div>
          </form>
        ) : null}
        {step === "code" ? <CodeForm sentTo={next} byPhone={byPhone} onAgain={async () => { await ask(); }} onOther={() => setStep("typing")} onCheck={async (code) => { await portalCall("me/contact", { method: "PUT", body: { code } }); setStep("done"); onChanged(); }} /> : null}
      </div>
    </section>
  );
}
