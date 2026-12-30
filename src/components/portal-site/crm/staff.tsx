"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ACCESS_TOKEN, STAFF_PATH } from "@/lib/portals/staff-access";
import { portalCall, usePortalSite } from "../context";
import { Consents, GuardianFields } from "./sign-in";
import { goTo, pagesOf, troubleOf, useDay, useSay, type Trouble } from "./shared";

// The pages behind two kinds of links from the CRM, and the bar a staff member sees while they are on somebody's part.
// The secret of a link stands behind the # and leaves the address bar at once. Nothing happens to a sign-in link until
// its button is pressed, so a program that opens links to look at them doesn't use it up.

/** What stands behind the #, once: null as long as it wasn't read. */
function useSecret(isReal: boolean): string | null {
  const [secret, setSecret] = useState<string | null>(null), read = useRef(false);
  useEffect(() => {
    if (read.current || !isReal) return;
    read.current = true;
    const found = window.location.hash.slice(1);
    window.history.replaceState(null, "", window.location.pathname);
    void Promise.resolve().then(() => setSecret(found));
  }, [isReal]);
  return secret;
}
const Box = ({ title, children }: { title: string; children?: ReactNode }) => <div className="p-card"><div className="p-stack"><h1 className="p-heading" data-size="3">{title}</h1>{children}</div></div>;

export function SignInLinkBlock() {
  const site = usePortalSite(), say = useSay(), secret = useSecret(site.isReal), [asks, setAsks] = useState(false), [underAge, setUnderAge] = useState(false), [busy, setBusy] = useState(false), [trouble, setTrouble] = useState<Trouble | null>(null), form = useRef<HTMLFormElement>(null), { home } = pagesOf(site);
  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !secret) return;
    const data = new FormData(event.currentTarget), agree = asks ? { consent: data.get("consent") === "on", marketing: data.get("marketing") === "on", underAge, guardian: data.get("guardian") === "on", guardianName: String(data.get("guardianName") ?? "").trim() || null, locale: site.language } : undefined;
    setBusy(true); setTrouble(null);
    try {
      const answer = await portalCall<{ next?: "CONSENT" }>("sign-in/link", { body: { token: secret, agree } });
      if (answer.next === "CONSENT") { setAsks(true); setBusy(false); } else goTo(home ? site.pageHref(home.id) : `${site.base}/`);
    } catch (error) { setTrouble(troubleOf(error)); setBusy(false); requestAnimationFrame(() => form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus()); }
  }
  const title = site.t("site.title", site.document.site.title);
  if (secret === null) return <Box title={title}><p className="p-muted">{say("loading")}</p></Box>;
  if (!ACCESS_TOKEN.test(secret)) return <Box title={title}><p>{say("linkAgain")}</p></Box>;
  if (trouble?.code === "LINK_ENDED") return <Box title={title}><p className="p-notice" data-tone="warning" role="alert">{site.said(trouble.message)}</p></Box>;
  return (
    <Box title={title}>
      <form ref={form} className="p-stack" onSubmit={signIn} noValidate>
        <p>{say(asks ? "linkAgree" : "linkText")}</p>
        {asks ? <><GuardianFields fields={trouble?.fields ?? {}} underAge={underAge} onUnderAge={setUnderAge} /><Consents errors={trouble?.fields ?? {}} /></> : null}
        {trouble?.message ? <p className="p-notice" data-tone="danger" role="alert">{site.said(trouble.message)}</p> : null}
        <div><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{say("linkButton")}</button></div>
      </form>
    </Box>
  );
}

const ENDED = "ended", staffPage = (base: string) => `${base}/${STAFF_PATH}#${ENDED}`;
/** A staff member arrives from the CRM. It was opened by them just now, so it goes on by itself. */
export function StaffOpenBlock() {
  const site = usePortalSite(), say = useSay(), secret = useSecret(site.isReal), [problem, setProblem] = useState<string | null>(null), started = useRef(false);
  useEffect(() => {
    if (started.current || !secret || !ACCESS_TOKEN.test(secret)) return;
    started.current = true;
    portalCall<{ to: string }>("staff/open", { body: { token: secret } }).then(({ to }) => window.location.replace(to), (error) => setProblem(troubleOf(error).message));
  }, [secret]);
  if (problem) return <Box title={say("staffNotOpen")}><p className="p-notice" data-tone="warning" role="alert">{site.said(problem)}</p></Box>;
  if (secret === null || ACCESS_TOKEN.test(secret)) return <Box title={say("staffOpening")}><p className="p-muted" role="status">{say("loading")}</p></Box>;
  return <Box title={say("staffEnded")}><p>{say("staffEndedText")}</p></Box>;
}

/** Above every page while it lasts: whose part this is, what can be done, and the way out. */
export function StaffBar() {
  const { staff, base } = usePortalSite(), say = useSay(), { time } = useDay(), [busy, setBusy] = useState(false), until = staff?.until;
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => goTo(staffPage(base)), Math.max(0, new Date(until).getTime() - Date.now()));
    return () => clearTimeout(timer);
  }, [until, base]);
  if (!staff) return null;
  const end = async () => { setBusy(true); await portalCall("staff/end", { body: {} }).catch(() => undefined); goTo(staffPage(base)); };
  return (
    <div className="p-staffbar" role="region" aria-label={say("staffBar")}>
      <p><strong>{say(staff.mode === "VIEW" ? "staffViewing" : "staffFilling", { name: staff.name })}</strong> <span>{say(staff.mode === "VIEW" ? "staffNothing" : "staffNoted")} {say("staffUntil", { time: time(staff.until) })}</span></p>
      <button type="button" disabled={busy} aria-busy={busy} onClick={() => void end()}>{say(staff.mode === "VIEW" ? "staffEnd" : "staffDone")}</button>
    </div>
  );
}
/** What happens when staff hand it in, below the button and once it is done. */
export function StaffSends() {
  const { staff } = usePortalSite(), say = useSay();
  if (staff?.mode !== "FILL") return null;
  return <p className="p-small p-muted">{say(staff.alone ? "staffAlone" : staff.canTell ? "staffTells" : "staffCantTell", { name: staff.name })}</p>;
}
