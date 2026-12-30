"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import type { SiteAccount } from "@/lib/portals/site-types";
import { readArrival } from "../arrival";
import { portalCall, usePortalSite } from "../context";
import { PortalIcon } from "../icons";
import { PortalLink } from "../link";
import { describedBy, Field, privacyHref, troubleOf, useSay, type Trouble } from "./shared";

// Signing in with a code, and signing up in the same go: an address, the code, and for somebody new their name and
// the privacy notice. Whether an address is known is only said after its code was right.

const NO_TROUBLE: Trouble = { message: "", code: null, fields: {}, status: 0 };
/** Seconds until another code may be asked for. */
function useWait() {
  const [left, setLeft] = useState(0);
  useEffect(() => { if (left <= 0) return; const timer = setTimeout(() => setLeft((now) => now - 1), 1000); return () => clearTimeout(timer); }, [left]);
  return [left, setLeft] as const;
}
/** Asks for the six numbers that were sent. Also used for a new email or phone in the profile. */
export function CodeForm({ sentTo, byPhone, onCheck, onAgain, onOther }: { sentTo: string; byPhone: boolean; onCheck: (code: string) => Promise<void>; onAgain: () => Promise<void>; onOther: () => void }) {
  const say = useSay(), id = useId(), input = useRef<HTMLInputElement>(null), [code, setCode] = useState(""), [busy, setBusy] = useState(false), [trouble, setTrouble] = useState(NO_TROUBLE), [wait, setWait] = useWait(), started = useRef(false);
  useEffect(() => { if (started.current) return; started.current = true; setWait(30); input.current?.focus(); }, [setWait]);
  async function check(value: string) {
    if (busy) return;
    setBusy(true); setTrouble(NO_TROUBLE);
    try { await onCheck(value); } catch (error) { setTrouble(troubleOf(error)); setCode(""); input.current?.focus(); } finally { setBusy(false); }
  }
  return (
    <form className="p-stack" onSubmit={(event) => { event.preventDefault(); void check(code); }} noValidate>
      <p>{say(byPhone ? "codeSentPhone" : "codeSentEmail", { to: sentTo })}</p>
      <Field id={id} label={say("codeLabel")} error={trouble.message}>
        <input ref={input} id={id} className="p-input p-code" inputMode="numeric" autoComplete="one-time-code" maxLength={11} value={code} aria-invalid={!!trouble.message} aria-describedby={describedBy(id, trouble.message)}
          onChange={(event) => { const next = event.target.value.replace(/\D/g, "").slice(0, 6); setCode(next); if (next.length === 6 && next !== code) void check(next); }} />
      </Field>
      <div className="p-inline"><button className="p-button" type="submit" disabled={busy || code.length !== 6} aria-busy={busy}>{say("checkCode")}</button></div>
      <div className="p-inline">
        <button className="p-button" data-look="link" data-size="small" type="button" disabled={wait > 0 || busy} onClick={async () => { setTrouble(NO_TROUBLE); setCode(""); try { await onAgain(); setWait(30); input.current?.focus(); } catch (error) { setTrouble(troubleOf(error)); } }}>{wait > 0 ? say("newCodeIn", { seconds: wait }) : say("newCode")}</button>
        <button className="p-button" data-look="link" data-size="small" type="button" onClick={onOther}>{say("otherAddress")}</button>
      </div>
    </form>
  );
}

/** What to agree to, at the end of signing up and of an enquiry. Shared so that both ask the same. */
export function Consents({ errors, marketing = true }: { errors: Record<string, string>; marketing?: boolean }) {
  const site = usePortalSite(), say = useSay(), id = useId(), { signIn } = site, href = privacyHref(site);
  return (
    <div className="p-choices">
      <label className="p-check"><input type="checkbox" name="consent" aria-invalid={!!errors.consent} aria-describedby={describedBy(`${id}-c`, errors.consent)} /><span>{site.t("settings.consentText", signIn.consentText)}{href ? <> <a href={href} target="_blank" rel="noopener">{say("privacyNotice")}</a></> : null}</span></label>
      {errors.consent ? <p className="p-error" id={`${id}-c-error`}>{site.said(errors.consent)}</p> : null}
      {marketing && signIn.marketingText ? <label className="p-check"><input type="checkbox" name="marketing" /><span>{site.t("settings.marketingText", signIn.marketingText)}</span></label> : null}
    </div>
  );
}

/** For somebody under the age the portal asks for: who agrees for them. */
export function GuardianFields({ fields, underAge, onUnderAge }: { fields: Record<string, string>; underAge: boolean; onUnderAge: (on: boolean) => void }) {
  const site = usePortalSite(), say = useSay(), id = useId(), { guardianAge, guardianText } = site.signIn;
  if (guardianAge <= 0) return null;
  return (
    <>
      <label className="p-check"><input type="checkbox" checked={underAge} onChange={(event) => onUnderAge(event.target.checked)} /><span>{say("underAge", { age: guardianAge })}</span></label>
      {underAge ? (
        <>
          <Field id={`${id}-g`} label={say("guardianName")} error={fields.guardianName}><input id={`${id}-g`} className="p-input" name="guardianName" maxLength={120} aria-invalid={!!fields.guardianName} aria-describedby={describedBy(`${id}-g`, fields.guardianName)} /></Field>
          <label className="p-check"><input type="checkbox" name="guardian" aria-invalid={!!fields.guardian} /><span>{site.t("settings.guardianText", guardianText)}</span></label>
          {fields.guardian ? <p className="p-error">{site.said(fields.guardian)}</p> : null}
        </>
      ) : null}
    </>
  );
}

function SignUp({ byPhone, known, onDone }: { byPhone: boolean; known: Known; onDone: (account: SiteAccount) => void }) {
  const site = usePortalSite(), say = useSay(), id = useId(), [busy, setBusy] = useState(false), [trouble, setTrouble] = useState(NO_TROUBLE), [underAge, setUnderAge] = useState(false), form = useRef<HTMLFormElement>(null);
  async function finish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget), text = (name: string) => String(data.get(name) ?? "").trim() || null;
    setBusy(true); setTrouble(NO_TROUBLE);
    try {
      const { account } = await portalCall<{ account: SiteAccount }>("sign-in/finish", { body: { name: text("name") ?? "", phone: text("phone"), consent: data.get("consent") === "on", marketing: data.get("marketing") === "on", underAge, guardian: data.get("guardian") === "on", guardianName: text("guardianName"), locale: site.language, source: readArrival(site.portalId) ?? undefined } });
      onDone(account);
    } catch (error) { setTrouble(troubleOf(error)); setBusy(false); requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus()); }
  }
  const { fields } = trouble;
  return (
    <form ref={form} className="p-stack" onSubmit={finish} noValidate>
      <h3 className="p-title">{say("almostThere")}</h3>
      <Field id={`${id}-n`} label={say("fullName")} error={fields.name}><input id={`${id}-n`} className="p-input" name="name" autoComplete="name" maxLength={120} defaultValue={known.name} autoFocus aria-invalid={!!fields.name} aria-describedby={describedBy(`${id}-n`, fields.name)} /></Field>
      {byPhone ? null : <Field id={`${id}-p`} label={`${say("yourPhone")} (${say("optional")})`} error={fields.phone} help={say("signInPhoneHelp")}><input id={`${id}-p`} className="p-input" name="phone" type="tel" autoComplete="tel" maxLength={40} defaultValue={known.phone} aria-invalid={!!fields.phone} aria-describedby={describedBy(`${id}-p`, fields.phone, "help")} /></Field>}
      <GuardianFields fields={fields} underAge={underAge} onUnderAge={setUnderAge} />
      <Consents errors={fields} />
      {trouble.message ? <p className="p-notice" data-tone="danger" role="alert">{site.said(trouble.message)}</p> : null}
      <div><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{say("createAccount")}</button></div>
    </form>
  );
}

type Known = { name: string; phone: string };
type Invite = { token: string; to: string; byPhone: boolean };
/** A link that was sent from the CRM: `#invite=…`. Its secret leaves the address bar at once. */
function useInvite(isReal: boolean): [Invite | null, "ended" | null, () => void] {
  const [invite, setInvite] = useState<Invite | null>(null), [note, setNote] = useState<"ended" | null>(null);
  useEffect(() => {
    const token = isReal ? /^#invite=([A-Za-z0-9_-]{20,40})$/.exec(window.location.hash)?.[1] : undefined;
    if (!token) return;
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    // Not undone when the block is drawn again: the address has no secret in it any more.
    void portalCall<{ to: string | null; byPhone?: boolean }>("invitation", { body: { invite: token } }).then(({ to, byPhone }) => to ? setInvite({ token, to, byPhone: !!byPhone }) : setNote("ended")).catch(() => setNote("ended"));
  }, [isReal]);
  return [invite, note, () => setInvite(null)];
}

/** The whole of it. Without `onDone` the page is loaded again: the server then sends a signed-in person on. */
export function SignInPanel({ onDone }: { onDone?: () => void }) {
  const site = usePortalSite(), say = useSay(), id = useId(), either = site.signIn.mode === "EITHER";
  const [byPhone, setByPhone] = useState(false), [address, setAddress] = useState(""), [step, setStep] = useState<"address" | "code" | "name">("address"), [busy, setBusy] = useState(false), [trouble, setTrouble] = useState(NO_TROUBLE);
  const [invite, inviteNote, dropInvite] = useInvite(site.isReal), [known, setKnown] = useState<Known>({ name: "", phone: "" }), sentTo = invite?.to ?? address, onPhone = invite ? invite.byPhone : byPhone;
  const done = () => { if (onDone) onDone(); else window.location.reload(); };
  const ask = () => portalCall("sign-in/code", { body: invite ? { invite: invite.token } : byPhone ? { phone: address } : { email: address } });
  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!site.isReal) { setStep("code"); return; }
    setBusy(true); setTrouble(NO_TROUBLE);
    try { await ask(); setStep("code"); } catch (error) { setTrouble(troubleOf(error)); } finally { setBusy(false); }
  }
  if (step === "name") return <SignUp byPhone={onPhone} known={known} onDone={done} />;
  if (step === "code") return (
    <CodeForm sentTo={sentTo} byPhone={onPhone} onOther={() => { dropInvite(); setStep("address"); }} onAgain={async () => { if (site.isReal) await ask(); }}
      onCheck={async (code) => { if (!site.isReal) { setStep("name"); return; } const answer = await portalCall<{ account?: SiteAccount; next?: "SIGN_UP"; known?: Known }>("sign-in/check", { body: { code } }); if (answer.next === "SIGN_UP") { if (answer.known) setKnown(answer.known); setStep("name"); } else done(); }} />
  );
  const error = trouble.fields.email ?? trouble.fields.phone ?? trouble.message;
  if (invite) return (
    <form className="p-stack" onSubmit={start} noValidate>
      <p>{say("inviteText", { to: invite.to })}</p>
      {trouble.message ? <p className="p-notice" data-tone="danger" role="alert">{site.said(trouble.message)}</p> : null}
      <div className="p-inline"><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{say("sendCode")}</button><button className="p-button" data-look="link" data-size="small" type="button" onClick={() => { dropInvite(); setTrouble(NO_TROUBLE); }}>{say("otherAddress")}</button></div>
    </form>
  );
  return (
    <form className="p-stack" onSubmit={start} noValidate>
      {inviteNote ? <p className="p-notice" role="status">{say("inviteEnded")}</p> : null}
      <Field id={id} label={say(byPhone ? "signInPhone" : "signInEmail")} error={error} help={byPhone ? say("signInPhoneHelp") : undefined}>
        <input key={byPhone ? "p" : "e"} id={id} className="p-input" type={byPhone ? "tel" : "email"} autoComplete={byPhone ? "tel" : "email"} value={address} maxLength={254} required onChange={(event) => setAddress(event.target.value)} aria-invalid={!!error} aria-describedby={describedBy(id, error, byPhone ? "help" : undefined)} />
      </Field>
      <div className="p-inline"><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{say("sendCode")}</button>{either ? <button className="p-button" data-look="link" data-size="small" type="button" onClick={() => { setByPhone(!byPhone); setAddress(""); setTrouble(NO_TROUBLE); }}>{say(byPhone ? "useEmail" : "usePhone")}</button> : null}</div>
    </form>
  );
}

export function SignInBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), props = node.props as { title?: string; text?: string };
  if (site.account && site.isReal) return <div className="p-card"><div className="p-stack" data-gap="small"><p>{say("signedInAs", { name: site.account.name })}</p><div><PortalLink link={{ to: "signin" }} className="p-button">{say("account")}</PortalLink></div></div></div>;
  return (
    <div className="p-card">
      <div className="p-stack">
        {props.title ? <h1 className="p-heading" data-size="3">{site.t(`${node.id}.title`, props.title)}</h1> : null}
        {props.text ? <p className="p-muted">{site.t(`${node.id}.text`, props.text)}</p> : null}
        <SignInPanel />
      </div>
    </div>
  );
}

/** Sign in, or the person's own menu once signed in. */
export function AccountButtonBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), id = useId(), box = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { setOpen(false); button.current?.focus(); } };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", key); };
  }, [open]);
  if (!site.account) return <PortalLink link={{ to: "signin" }} className="p-button" data-size="small">{site.t(`${node.id}.text`, (node.props as { text?: string }).text ?? "Sign in")}</PortalLink>;
  const items = site.document.menus.account.filter((item) => item.show !== "signed_out");
  return (
    <div ref={box} className="p-account">
      <button ref={button} type="button" className="p-button" data-look="outline" data-size="small" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}><PortalIcon name="circle-user" size={18} /><span className="p-account-name">{site.account.name.split(/\s+/)[0] || say("account")}</span><PortalIcon name="chevron-down" size={16} /></button>
      <div id={id} className="p-account-menu" hidden={!open}>
        <p className="p-small p-muted">{say("signedInAs", { name: site.account.name })}</p>
        <ul>
          {items.length ? items.map((item) => <li key={item.id}><PortalLink link={item.link} className="p-menu-link">{site.t(`menu:${item.id}.label`, item.label)}</PortalLink></li>) : <li><PortalLink link={{ to: "signin" }} className="p-menu-link">{say("account")}</PortalLink></li>}
          {items.some((item) => item.link.to === "signout") ? null : <li><a className="p-menu-link" href={site.linkHref({ to: "signout" }) ?? undefined}>{say("signOut")}</a></li>}
        </ul>
      </div>
    </div>
  );
}
