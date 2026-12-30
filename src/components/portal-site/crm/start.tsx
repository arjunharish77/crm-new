"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { checkAnswers, visibleSteps, type Answers, type PortalField } from "@/lib/portals/forms";
import type { SiteProgramme } from "@/lib/portals/site-types";
import { readArrival } from "../arrival";
import { portalCall, usePortalSite } from "../context";
import { focusFirstError, FormField } from "./form-fields";
import { SAMPLE_PROGRAMMES } from "./sample";
import { describedBy, Field, goSignIn, goTo, Loading, pagesOf, startHref, troubleOf, useDay, useLoaded, useSay, type Trouble } from "./shared";
import { Consents, SignInPanel } from "./sign-in";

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

const NO_ERRORS: Record<string, string> = {};
export function EnquiryFormBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), prefix = useId(), box = useRef<HTMLFormElement>(null), props = node.props as { formId?: string };
  const forms = site.document.forms.filter((form) => form.purpose === "ENQUIRY"), form = forms.find((entry) => entry.id === props.formId) ?? forms[0], asks = form?.steps.some((step) => step.fields.some((field) => field.type === "programme" || field.type === "intake"));
  const { value } = useLoaded<{ programmes: SiteProgramme[] }>(asks ? "programmes" : null, () => ({ programmes: SAMPLE_PROGRAMMES }));
  const [answers, setAnswers] = useState<Answers>({}), [errors, setErrors] = useState(NO_ERRORS), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [done, setDone] = useState(false), openedAt = useRef(0);
  useEffect(() => { openedAt.current = Date.now(); }, []);
  if (!form) return site.isReal ? null : <p className="p-placeholder">{say("noForm")}</p>;
  if (done) return <div className="p-notice" data-tone="success" role="status"><strong>{site.t(`form:${form.id}.successTitle`, form.successTitle)}</strong><p>{site.t(`form:${form.id}.successText`, form.successText)}</p><button type="button" className="p-button" data-look="link" data-size="small" onClick={() => { setAnswers({}); setDone(false); openedAt.current = Date.now(); }}>{say("another")}</button></div>;
  const change = (key: string, next: unknown) => { setAnswers((now) => ({ ...now, [key]: next })); if (errors[key]) setErrors(({ [key]: _gone, ...rest }) => rest); };
  const tools = { prefix, errors, onChange: change, programmes: value?.programmes ?? null };
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget), found = checkAnswers(form!, answers).errors, all = { ...found, ...(data.get("consent") === "on" ? {} : { consent: say("required") }) };
    setErrors(all); setProblem(null);
    if (Object.keys(all).length) { if (Object.keys(found).length) focusFirstError(box.current, Object.keys(found)); else box.current?.querySelector<HTMLInputElement>("input[name=consent]")?.focus(); return; }
    if (!site.isReal) { setDone(true); return; }
    setBusy(true);
    try {
      await portalCall("enquiry", { body: { formId: form!.id, answers, consent: true, marketing: data.get("marketing") === "on", website: String(data.get("website") ?? ""), openFor: Date.now() - openedAt.current, source: readArrival(site.portalId) ?? undefined } });
      setDone(true);
    } catch (error) { const trouble = troubleOf(error); setErrors(trouble.fields); setProblem(trouble.message); focusFirstError(box.current, Object.keys(trouble.fields)); } finally { setBusy(false); }
  }
  return (
    <form ref={box} className="p-stack" onSubmit={send} noValidate>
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
  );
}
