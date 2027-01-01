"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { placesOf } from "@/lib/portals/document";
import type { SiteSubmission, SiteSubmissionDetail } from "@/lib/portals/site-types";
import { UI_WORDS, type UiWord } from "@/lib/portals/ui-words";
import { portalCall, PortalCallError, usePortalSite, type PortalSite } from "../context";
import { sampleSubmission } from "./sample";

// What the blocks with a person's own data share: the portal's own wording, loading, and one submission that several
// blocks of a page show together.

export type Say = (key: UiWord, values?: Record<string, string | number>) => string;
/** The portal's own buttons and messages in the visitor's language. */
export function useSay(): Say {
  const { t } = usePortalSite();
  return useCallback((key, values) => t(`ui.${key}`, UI_WORDS[key]).replace(/\{(\w+)\}/g, (whole, name: string) => (values && name in values ? String(values[name]) : whole)), [t]);
}
export function useDay() {
  const { language, timeZone } = usePortalSite();
  return useMemo(() => {
    const day = new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, { day: "numeric", month: "short", year: "numeric", timeZone }), time = new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone }), plain = new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    // A plain day (2026-07-01) is that day everywhere.
    return { day: (value: string) => (value.length === 10 ? plain.format(new Date(`${value}T00:00:00Z`)) : day.format(new Date(value))), time: (value: string) => time.format(new Date(value)) };
  }, [language, timeZone]);
}

export type Trouble = { message: string; code: string | null; fields: Record<string, string>; status: number };
export const troubleOf = (error: unknown): Trouble => (error instanceof PortalCallError ? { message: error.message, code: error.code, fields: error.fields, status: error.status } : { message: "Something went wrong. Please try again.", code: null, fields: {}, status: 0 });

/** Pages by what they are for. */
export function pagesOf(site: PortalSite) {
  const { pages } = site.document, places = site.places ?? placesOf(site.document), page = (id: string | null) => pages.find((entry) => entry.id === id) ?? null;
  return { journey: page(places.journey ?? null), form: page(places.form), status: page(places.status), programme: page(places.programme), programmes: page(places.programmes), signIn: pages.find((entry) => entry.kind === "SIGN_IN") ?? null, home: pages.find((entry) => entry.kind === "SIGNED_IN" && !entry.param) ?? null };
}
/** Whoever fills it in here gives it to the person, who checks it and sends it in: a partner, or staff. */
export const handsOver = ({ account, partner, staff }: PortalSite) => (staff?.mode === "FILL" ? !staff.alone : account?.kind === "PARTNER" && partner.mode !== "SUBMIT");
/** Where a fee of one submission is paid: the page with everything, or the one that shows where it stands. */
export function payHref(site: PortalSite, submissionId: string): string | null {
  const { journey, status } = pagesOf(site), page = journey ?? status;
  return page && page.id !== site.pageId ? `${site.pageHref(page.id, submissionId)}#payment` : null;
}
export function privacyHref(site: PortalSite): string | null {
  const { privacyPageId, privacyUrl } = site.document.site;
  return privacyPageId ? site.pageHref(privacyPageId) : privacyUrl ?? null;
}
/** To another page of the portal: loaded anew, as the server decides what somebody may see there. */
export const goTo = (href: string) => { window.location.href = href; };
export function startHref(site: PortalSite, about: { formId?: string; programId?: string } = {}) {
  const search = new URLSearchParams({ ...(about.formId ? { form: about.formId } : {}), ...(about.programId ? { programme: about.programId } : {}) }).toString();
  return `${site.base}/start${search ? `?${search}` : ""}`;
}
/** Signed out in the meantime: to the sign-in page, and back here afterwards. True when the browser is on its way. */
export function goSignIn(site: PortalSite, trouble: Trouble): boolean {
  const { signIn } = pagesOf(site);
  if (trouble.status !== 401 || !signIn || !site.isReal) return false;
  goTo(`${site.pageHref(signIn.id)}?next=${encodeURIComponent(`${window.location.pathname}${window.location.search}`)}`);
  return true;
}

/** Reads something of the portal's own API. Without a real portal it is the sample at once. */
export function useLoaded<T>(path: string | null, sample: () => T): { value: T | null; trouble: Trouble | null; reload: () => void } {
  const site = usePortalSite(), [round, setRound] = useState(0), key = path ? `${path}#${round}` : null;
  const [loaded, setLoaded] = useState<{ key: string; path: string; value: T | null; trouble: Trouble | null } | null>(null), [example] = useState(sample);
  useEffect(() => {
    if (!site.isReal || !key || !path) return;
    const stop = new AbortController();
    portalCall<T>(path, { signal: stop.signal }).then((value) => setLoaded({ key, path, value, trouble: null }), (error) => { if ((error as Error).name === "AbortError") return; const trouble = troubleOf(error); if (!goSignIn(site, trouble)) setLoaded({ key, path, value: null, trouble }); });
    return () => stop.abort();
  }, [site, key, path]);
  const reload = useCallback(() => setRound((now) => now + 1), []);
  if (!site.isReal) return { value: example, trouble: null, reload };
  // While it is read again, what was there stays on screen.
  return { value: loaded && loaded.path === path ? loaded.value : null, trouble: loaded?.key === key ? loaded.trouble : null, reload };
}

// ---- One submission, shared by the blocks of a page ------------------------------------------------------------
type Entry = { value: SiteSubmissionDetail | null; trouble: Trouble | null; loading: boolean };
const entries = new Map<string, Entry>(), watchers = new Set<() => void>(), EMPTY: Entry = { value: null, trouble: null, loading: true };
const put = (id: string, entry: Entry) => { entries.set(id, entry); watchers.forEach((watch) => watch()); };
const watch = (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; };
async function read(id: string, site: PortalSite) {
  put(id, { ...(entries.get(id) ?? EMPTY), loading: true });
  try { put(id, { value: (await portalCall<{ submission: SiteSubmissionDetail }>(`submissions/${encodeURIComponent(id)}`)).submission, trouble: null, loading: false }); }
  catch (error) { const trouble = troubleOf(error); if (!goSignIn(site, trouble)) put(id, { value: entries.get(id)?.value ?? null, trouble, loading: false }); }
}
export function useSubmission(id: string | null) {
  const site = usePortalSite(), entry = useSyncExternalStore(watch, () => (id ? entries.get(id) : undefined) ?? EMPTY, () => EMPTY);
  const [example] = useState(() => (site.isReal ? null : sampleSubmission(site)));
  useEffect(() => { if (site.isReal && id && !entries.has(id)) void read(id, site); }, [site, id]);
  const reload = useCallback(() => (site.isReal && id ? read(id, site) : Promise.resolve()), [site, id]);
  if (!site.isReal) return { value: example, trouble: null, loading: false, reload };
  return { ...entry, reload };
}
/** Which submission a block is about: the page's own, or the one chosen where the page is about all of them. */
export function useWhich() {
  const site = usePortalSite(), page = site.document.pages.find((entry) => entry.id === site.pageId), own = page?.param === "submission" ? site.param : null;
  const list = useLoaded<{ submissions: SiteSubmission[] }>(own || page?.param === "submission" ? null : "submissions", () => ({ submissions: [] })), [chosen, setChosen] = useState<string | null>(null);
  const all = (list.value?.submissions ?? []).filter((entry) => entry.state !== "WITHDRAWN");
  return { id: own ?? chosen ?? all[0]?.id ?? null, all: own ? [] : all, choose: setChosen, trouble: list.trouble, isEmpty: !own && site.isReal && !!list.value && !all.length };
}

// ---- Small pieces ------------------------------------------------------------------------------------------------
export function BlockTitle({ node, text }: { node: PortalNode; text?: string }) {
  const site = usePortalSite(), words = text ?? (node.props as { title?: string } | undefined)?.title;
  return words ? <h2 className="p-title">{text ?? site.t(`${node.id}.title`, words)}</h2> : null;
}
export function Loading({ height = 120 }: { height?: number }) {
  return <div className="p-skeleton" style={{ blockSize: height }} role="status" aria-label={useSay()("loading")} />;
}
export function Problem({ trouble, onRetry }: { trouble: Trouble; onRetry?: () => void }) {
  const say = useSay(), { said } = usePortalSite();
  return <div className="p-notice" data-tone="warning" role="alert"><p>{trouble.message ? said(trouble.message) : say("loadFailed")}</p>{onRetry ? <button type="button" className="p-button" data-look="link" data-size="small" onClick={onRetry}>{say("tryAgain")}</button> : null}</div>;
}
export function Which({ which }: { which: ReturnType<typeof useWhich> }) {
  const say = useSay();
  if (which.all.length < 2) return null;
  return <label className="p-field"><span className="p-label">{say("which")}</span><select className="p-input" value={which.id ?? ""} onChange={(event) => which.choose(event.target.value)}>{which.all.map((entry) => <option key={entry.id} value={entry.id}>{entry.title} ({entry.number})</option>)}</select></label>;
}
/** One labelled input of the small forms (sign in, profile). */
export function Field({ id, label, error, help, children }: { id: string; label: string; error?: string | null; help?: string; children: ReactNode }) {
  const { said } = usePortalSite();
  return <div className="p-field"><label className="p-label" htmlFor={id}>{label}</label>{children}{help ? <p className="p-help" id={`${id}-help`}>{help}</p> : null}{error ? <p className="p-error" id={`${id}-error`}>{said(error)}</p> : null}</div>;
}
export const describedBy = (id: string, error?: string | null, help?: string) => [help ? `${id}-help` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined;
