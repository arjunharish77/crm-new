"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { CODE_NEEDED, CODE_NOT_NEEDED, FORM_CODE_FIELD, type CodeWay } from "@/lib/forms/code-protocol";
import { allFields, checkAnswers, visibleSteps, type Answers, type PortalField } from "@/lib/portals/forms";
import type { SiteProgramme } from "@/lib/portals/site-types";
import { readArrival } from "../arrival";
import { portalCall, PortalCallError, usePortalSite } from "../context";
import { focusFirstError, FormField } from "./form-fields";
import { SAMPLE_PROGRAMMES } from "./sample";
import { describedBy, Field, goSignIn, goTo, Loading, pagesOf, startHref, troubleOf, useDay, useLoaded, useSay, type Trouble } from "./shared";
import { CodeForm, Consents, SignInPanel } from "./sign-in";

// The two ways in: starting an application or request (signing in on the way), and an enquiry without signing in.

/** On a page of its own it is a button; at /start it is the whole step. */
export function StartFormBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), props = node.props as { formId?: string; programId?: string; text?: string; open?: boolean };
  if (!props.open) return <a className="p-button" href={startHref(site, props)}>{site.t(`${node.id}.text`, props.text ?? site.pack.words.start)}</a>;
  return <StartPanel formId={props.formId} programId={props.programId} />;
}

function StartPanel({ formId, programId }: { formId?: string; programId?: string }) {
  const site = usePortalSite(), say = useSay(), forms = site.document.forms.filter((form) => form.purpose === "SUBMISSION"), form = forms.find((entry) => entry.id === formId) ?? forms[0];
  if (!form) return <p className="p-empty">{say("noForm")}</p>;
  return (
    <div className="p-card">
      <div className="p-stack">
        <h1 className="p-heading" data-size="3">{say("startTitle")}</h1>
        {!site.account && site.isReal ? <><p className="p-muted">{say("signInFirst")}</p><SignInPanel /></>
          : site.account?.kind === "PARTNER" && site.partner.mode !== "FILL_CONFIRM" && site.partner.mode !== "SUBMIT" ? <p className="p-notice" data-tone="info">{say("partnersCant")}</p>
            : <StartChoice formId={form.id} programId={programId} />}
      </div>
    </div>
  );
}
function StartChoice({ formId, programId }: { formId: string; programId?: string }) {
  const site = usePortalSite(), say = useSay(), { day } = useDay(), id = useId(), isEducation = site.pack.key === "education", isPartner = site.account?.kind === "PARTNER";
  const { value } = useLoaded<{ programmes: SiteProgramme[] }>(isEducation ? "programmes" : null, () => ({ programmes: SAMPLE_PROGRAMMES }));
  const [chosen, setChosen] = useState<string | null>(null), [busy, setBusy] = useState(false), [trouble, setTrouble] = useState<Trouble | null>(null), key = useRef<string | null>(null);
  const wanted = chosen ?? programId ?? "", programme = value?.programmes.find((entry) => entry.id === wanted), open = programme?.intakes.filter((intake) => intake.isOpen) ?? [], fields = trouble?.fields ?? {};
  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !site.isReal) return;
    const data = new FormData(event.currentTarget), text = (name: string) => String(data.get(name) ?? "").trim() || null;
    if (isEducation && !programme) { setTrouble({ message: "", code: null, status: 0, fields: { programId: say("choose") } }); return; }
    setBusy(true); setTrouble(null);
    // The same key until it worked: pressing again after a lost connection doesn't make a second one.
    key.current ??= crypto.randomUUID();
    try {
      const made = await portalCall<{ id: string }>("submissions", { body: { formId, programId: programme?.id ?? null, intakeId: text("intake"), courseId: text("course"), requestKey: key.current, ...(isPartner ? { person: { name: text("name") ?? "", email: text("email") ?? "", phone: text("phone") } } : {}) } });
      const { journey, form } = pagesOf(site), page = journey ?? form;
      goTo(page ? site.pageHref(page.id, made.id) : site.linkHref({ to: "signin" }) ?? `${site.base}/`);
    } catch (error) { const found = troubleOf(error); if (!goSignIn(site, found)) { setTrouble(found); setBusy(false); } if (found.status && found.status !== 500) key.current = null; }
  }
  if (isEducation && !value) return <Loading height={140} />;
  if (isEducation && !value!.programmes.length) return <p className="p-empty">{say("noProgrammes")}</p>;
  const personError = (name: string) => fields[name] ?? fields[`person.${name}`];
  return (
    <form className="p-stack" onSubmit={start} noValidate>
      {isPartner ? <fieldset className="p-fieldset p-stack" data-gap="small"><legend className="p-title">{say("forWhom")}</legend>{([["name", say("personName"), "text"], ["email", say("personEmail"), "email"], ["phone", `${say("personPhone")} (${say("optional")})`, "tel"]] as const).map(([name, label, type]) => <Field key={name} id={`${id}-${name}`} label={label} error={personError(name)}><input id={`${id}-${name}`} className="p-input" name={name} type={type} autoComplete="off" maxLength={name === "phone" ? 30 : 254} aria-invalid={!!personError(name)} aria-describedby={describedBy(`${id}-${name}`, personError(name))} /></Field>)}</fieldset> : null}
      {isEducation ? (
        <>
          <Field id={`${id}-p`} label={say("programme")} error={fields.programId}><select id={`${id}-p`} className="p-input" value={programme ? wanted : ""} aria-invalid={!!fields.programId} aria-describedby={describedBy(`${id}-p`, fields.programId)} onChange={(event) => { setChosen(event.target.value); setTrouble(null); }}><option value="">{say("choose")}</option>{value!.programmes.map((entry) => <option key={entry.id} value={entry.id}>{[entry.name, entry.university].filter(Boolean).join(", ")}</option>)}</select></Field>
          {open.length ? <Field id={`${id}-i`} label={say("intake")} error={fields.intakeId}><select key={wanted} id={`${id}-i`} className="p-input" name="intake" defaultValue={open.length === 1 ? open[0].id : ""} aria-invalid={!!fields.intakeId}><option value="">{say("choose")}</option>{open.map((intake) => <option key={intake.id} value={intake.id}>{intake.name}{intake.closesOn ? ` (${say("intakeCloses", { date: day(intake.closesOn) })})` : ""}</option>)}</select></Field> : null}
          {programme?.courses.length ? <Field id={`${id}-c`} label={`${say("course")} (${say("optional")})`}><select key={wanted} id={`${id}-c`} className="p-input" name="course" defaultValue=""><option value="">{say("choose")}</option>{programme.courses.map((course) => <option key={course.id} value={course.id}>{course.name}</option>)}</select></Field> : null}
        </>
      ) : null}
      {trouble?.message ? <p className="p-notice" data-tone="danger" role="alert">{site.said(trouble.message)}</p> : null}
      <div><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{say("start")}</button></div>
    </form>
  );
}

/** The code an enquiry needs first: what was going to be sent, and where a code can go. */
type NeedsCode = { body: Record<string, unknown>; ways: CodeWay[]; sent: CodeWay | null; challenge: string };
const WAY_WORDS = { EMAIL: "codeWayEmail", SMS: "codeWaySms", WHATSAPP: "codeWayWhatsapp" } as const;
const askForCode = (body: NeedsCode["body"], way: CodeWay) => portalCall<{ challenge: string }>("enquiry/code", { body: { ...body, way: way.way } });
/** One way: the code is already on its way. Several: the visitor chooses. Everything typed stays in the form behind it. */
function EnquiryCode({ need, onNeed, onDone, onBack }: { need: NeedsCode; onNeed: (need: NeedsCode) => void; onDone: () => void; onBack: (trouble?: Trouble) => void }) {
  const site = usePortalSite(), say = useSay(), first = useRef<HTMLButtonElement>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  useEffect(() => { first.current?.focus(); }, []);
  async function finish(code: string | null) {
    try { await portalCall("enquiry", { body: code === null ? need.body : { ...need.body, [FORM_CODE_FIELD]: { challenge: need.challenge, code } } }); onDone(); }
    catch (error) {
      const trouble = troubleOf(error);
      // Something else than the code is wrong: that is put right in the form.
      if (Object.keys(trouble.fields).some((key) => key !== "code")) { onBack(trouble); return; }
      throw error;
    }
  }
  async function ask(way: CodeWay) {
    try { onNeed({ ...need, sent: way, challenge: (await askForCode(need.body, way)).challenge }); }
    catch (error) { if (troubleOf(error).code !== CODE_NOT_NEEDED) throw error; await finish(null); }
  }
  const { sent } = need;
  if (sent) return <CodeForm sentTo={sent.to} byPhone={sent.way !== "EMAIL"} onCheck={finish} onAgain={() => ask(sent)} onOther={() => onBack()} />;
  return (
    <div className="p-stack">
      <p>{say("codeWays")}</p>
      {problem ? <p className="p-notice" data-tone="danger" role="alert">{site.said(problem)}</p> : null}
      <div className="p-inline">{need.ways.map((way, at) => <button key={way.way} ref={at ? undefined : first} type="button" className="p-button" data-look={at ? "outline" : undefined} disabled={busy} onClick={async () => { setBusy(true); setProblem(null); try { await ask(way); } catch (error) { setProblem(troubleOf(error).message); } finally { setBusy(false); } }}>{say(WAY_WORDS[way.way], { to: way.to })}</button>)}</div>
      <div className="p-inline"><button type="button" className="p-button" data-look="link" data-size="small" onClick={() => onBack()}>{say("codeBack")}</button></div>
    </div>
  );
}

const NO_ERRORS: Record<string, string> = {};
export function EnquiryFormBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), prefix = useId(), box = useRef<HTMLFormElement>(null), props = node.props as { formId?: string };
  const forms = site.document.forms.filter((form) => form.purpose === "ENQUIRY"), form = forms.find((entry) => entry.id === props.formId) ?? forms[0], asks = form?.steps.some((step) => step.fields.some((field) => field.type === "programme" || field.type === "intake"));
  const { value } = useLoaded<{ programmes: SiteProgramme[] }>(asks ? "programmes" : null, () => ({ programmes: SAMPLE_PROGRAMMES }));
  const [answers, setAnswers] = useState<Answers>({}), [errors, setErrors] = useState(NO_ERRORS), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [done, setDone] = useState(false), openedAt = useRef(0), [needsCode, setNeedsCode] = useState<NeedsCode | null>(null);
  useEffect(() => { openedAt.current = Date.now(); }, []);
  if (!form) return site.isReal ? null : <p className="p-placeholder">{say("noForm")}</p>;
  if (done) return <div className="p-notice" data-tone="success" role="status"><strong>{site.t(`form:${form.id}.successTitle`, form.successTitle)}</strong><p>{site.t(`form:${form.id}.successText`, form.successText)}</p><button type="button" className="p-button" data-look="link" data-size="small" onClick={() => { setAnswers({}); setNeedsCode(null); setDone(false); openedAt.current = Date.now(); }}>{say("another")}</button></div>;
  const change = (key: string, next: unknown) => { setAnswers((now) => ({ ...now, [key]: next })); if (errors[key]) setErrors(({ [key]: _gone, ...rest }) => rest); };
  const tools = { prefix, errors, onChange: change, programmes: value?.programmes ?? null };
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget), found = checkAnswers(form!, answers, { today: site.today() }).errors, all = { ...found, ...(data.get("consent") === "on" ? {} : { consent: say("required") }) };
    setErrors(all); setProblem(null);
    if (Object.keys(all).length) { if (Object.keys(found).length) focusFirstError(box.current, Object.keys(found)); else box.current?.querySelector<HTMLInputElement>("input[name=consent]")?.focus(); return; }
    if (!site.isReal) { setDone(true); return; }
    setBusy(true);
    const body = { formId: form!.id, answers, consent: true, marketing: data.get("marketing") === "on", website: String(data.get("website") ?? ""), openFor: Date.now() - openedAt.current, source: readArrival(site.portalId) ?? undefined };
    try { await portalCall("enquiry", { body }); setDone(true); }
    catch (error) {
      const ways = error instanceof PortalCallError && error.code === CODE_NEEDED ? (error.answer as { ways?: CodeWay[] } | null)?.ways ?? [] : [];
      try {
        if (!ways.length) throw error;
        setNeedsCode(ways.length > 1 ? { body, ways, sent: null, challenge: "" } : { body, ways, sent: ways[0], challenge: (await askForCode(body, ways[0])).challenge });
      } catch (problem) { backToForm(troubleOf(problem)); }
    } finally { setBusy(false); }
  }
  /** With what is wrong, or to type another address. */
  function backToForm(trouble?: Trouble) {
    const by = needsCode?.sent?.way ?? needsCode?.ways[0]?.way, own = allFields(form!).find((field) => field.mapTo === (by === "EMAIL" ? "lead.email" : "lead.phone"))?.key;
    setNeedsCode(null); setErrors(trouble?.fields ?? NO_ERRORS); setProblem(trouble?.message ?? null);
    const keys = trouble ? Object.keys(trouble.fields) : own ? [own] : [];
    requestAnimationFrame(() => focusFirstError(box.current, keys));
  }
  return (
    <>
    {needsCode ? <EnquiryCode need={needsCode} onNeed={setNeedsCode} onDone={() => setDone(true)} onBack={backToForm} /> : null}
    {/* Hidden and not taken away while the code is asked for: what was typed and ticked stays. */}
    <form ref={box} className="p-stack" style={needsCode ? { display: "none" } : undefined} onSubmit={send} noValidate>
      {visibleSteps(form, answers).map((step) => (
        <div key={step.id} className="p-stack" data-gap="small">
          {form.steps.length > 1 ? <h3 className="p-title">{site.t(`step:${step.id}.title`, step.title)}</h3> : null}
          <div className="p-form-grid">{step.fields.map((field: PortalField) => <FormField key={field.id} field={field} value={answers[field.key]} answers={answers} tools={tools} error={errors[field.key]} />)}</div>
        </div>
      ))}
      {/* Only programs that fill in everything write in here. */}
      <div className="p-trap" aria-hidden="true"><label>Website<input name="website" tabIndex={-1} autoComplete="off" /></label></div>
      <Consents errors={errors} />
      {problem ? <p className="p-notice" data-tone="danger" role="alert">{site.said(problem)}</p> : null}
      <div><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{site.t(`form:${form.id}.submitLabel`, form.submitLabel || say("submit"))}</button></div>
    </form>
    </>
  );
}
