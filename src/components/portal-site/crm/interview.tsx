"use client";

import { useEffect, useId, useMemo, useState } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { isZone } from "@/lib/booking/times";
import { atMinute, dayOf } from "@/lib/portals/interviews";
import type { SiteInterview } from "@/lib/portals/site-types";
import { portalCall, usePortalSite } from "../context";
import { SAMPLE_INTERVIEW, SAMPLE_TIMES } from "./sample";
import { BlockTitle, goSignIn, Loading, Problem, troubleOf, useSay, useSubmission, useWhich, Which, type Trouble } from "./shared";

// The online interview of one application: choosing a time, and the one that is booked. In the card of the page with
// everything to do, and as a block of its own. Which times there are and what may still be changed says the server.

/** Days and hours of an interview, in the visitor's language and by the workspace's clock. */
export function useWhen() {
  const { language, timeZone } = usePortalSite(), own = useOwnZone();
  return useMemo(() => {
    const made = (options: Intl.DateTimeFormatOptions) => { const format = new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, { timeZone, ...options }); return (value: string) => format.format(new Date(value)).replace(/\u202f/g, " "); };
    const day = made({ weekday: "long", day: "numeric", month: "long", year: "numeric" }), short = made({ weekday: "long", day: "numeric", month: "long" }), time = made({ hour: "numeric", minute: "2-digit", hour12: true });
    // Somebody elsewhere reads their own clock beside it, with the day when that is another one.
    const clock: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit", hour12: true }, mine = own ? made({ ...clock, timeZone: own }) : null, mineWithDay = own ? made({ ...clock, weekday: "short", day: "numeric", month: "short", timeZone: own }) : null;
    const ownTime = (value: string) => { if (!own || !mine || !mineWithDay) return null; const at = new Date(value); return offsetAt(at, own) === offsetAt(at, timeZone) ? null : dayOf(at, own) === dayOf(at, timeZone) ? mine(value) : mineWithDay(value); };
    return { ownTime, day, short, time, both: (value: string) => `${day(value)}, ${time(value)}` };
  }, [language, timeZone, own]);
}
const offsetAt = (at: Date, zone: string) => atMinute(dayOf(at, zone), 0, "UTC") - atMinute(dayOf(at, zone), 0, zone);
/** The zone the visitor's device is set to; null until the page is theirs, and where it isn't known. */
function useOwnZone(): string | null {
  const [zone, setZone] = useState<string | null>(null);
  useEffect(() => { const own = Intl.DateTimeFormat().resolvedOptions().timeZone; if (isZone(own)) setZone(own); }, []);
  return zone;
}
/** "India time", translated as before, or the zone's own name in the visitor's language. */
function useZoneWords() {
  const { language, timeZone } = usePortalSite(), say = useSay();
  return useMemo(() => {
    if (timeZone === "Asia/Kolkata") return { zone: say("indiaTime"), choose: say("chooseTime") };
    const zone = new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, { timeZone, timeZoneName: "long" }).formatToParts(new Date()).find((part) => part.type === "timeZoneName")?.value ?? timeZone;
    return { zone, choose: say("chooseTimeIn", { zone }) };
  }, [language, timeZone, say]);
}

type About = { submission: { id: string; interview: SiteInterview | null }; reload: () => Promise<void>; /** The card around it says the day already. */ inCard?: boolean };
export function InterviewPanel({ submission, reload, inCard }: About) {
  const site = usePortalSite(), say = useSay(), when = useWhen(), words = useZoneWords(), { interview } = submission, booking = interview?.booking ?? null;
  const [choosing, setChoosing] = useState(false), [asking, setAsking] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  if (!interview) return null;
  const text = interview.text ? <p style={{ whiteSpace: "pre-line" }}>{site.t("settings.interviewText", interview.text)}</p> : null;
  const trouble = problem ? <p className="p-notice" data-tone="danger" role="alert">{site.said(problem)}</p> : null;
  const done = async () => { setChoosing(false); setAsking(false); setProblem(null); await reload(); };
  async function cancel() {
    if (busy || !site.isReal) return;
    setBusy(true); setProblem(null);
    try { await portalCall(`submissions/${encodeURIComponent(submission.id)}/interview`, { method: "DELETE" }); await done(); }
    catch (error) { const found = troubleOf(error); if (goSignIn(site, found)) return; setProblem(found.message); setAsking(false); await reload(); }
    setBusy(false);
  }
  if (interview.state === "OPEN") return (
    <div className="p-stack" data-gap="small">
      <p>{say("interviewAbout", { minutes: interview.minutes })}</p>
      {text}
      {interview.canBook ? <Choose submissionId={submission.id} label={say("bookTime")} onDone={done} /> : null}
    </div>
  );
  if (!booking || interview.state !== "BOOKED") return booking ? <p className="p-muted">{when.both(booking.startsAt)}</p> : null;
  const own = when.ownTime(booking.startsAt);
  return (
    <div className="p-stack" data-gap="small">
      <div role="status">
        {inCard ? <span className="p-hidden-text">{when.both(booking.startsAt)}</span> : <p className="p-strong">{when.both(booking.startsAt)}</p>}
        <p className="p-small p-muted">{[words.zone, own ? say("yourTime", { time: own }) : "", say("minutesLong", { minutes: interview.minutes }), booking.with ? say("interviewWith", { name: booking.with }) : ""].filter(Boolean).join(" · ")}</p>
      </div>
      {text}
      <div className="p-inline">
        {booking.meetingUrl ? <a className="p-button" data-size="small" href={booking.meetingUrl} target="_blank" rel="noopener noreferrer">{say("joinInterview")}<span className="p-hidden-text"> {say("newTab")}</span></a> : null}
        {site.isReal ? <a className="p-button" data-look="outline" data-size="small" href={`/api/portal/submissions/${encodeURIComponent(submission.id)}/interview/calendar`} download>{say("addToCalendar")}</a> : null}
      </div>
      {booking.meetingUrl ? null : <p className="p-small p-muted">{say("linkLater")}</p>}
      {choosing ? <><p className="p-strong">{say("otherTime")}</p><Choose submissionId={submission.id} label={say("moveTime")} onDone={done} onBack={() => setChoosing(false)} /></>
        : asking ? <div className="p-notice" data-tone="warning" role="alert"><p>{say("cancelInterviewSure")}</p><div className="p-inline"><button type="button" className="p-button" data-tone="danger" data-size="small" disabled={busy} aria-busy={busy} onClick={() => void cancel()}>{say("cancelInterviewYes")}</button><button type="button" className="p-button" data-look="link" data-size="small" disabled={busy} onClick={() => setAsking(false)}>{say("keepInterview")}</button></div></div>
          : booking.canChange ? (
            <>
              <div className="p-inline"><button type="button" className="p-button" data-look="link" data-size="small" onClick={() => { setProblem(null); setChoosing(true); }}>{say("otherTime")}</button><button type="button" className="p-button" data-look="link" data-size="small" onClick={() => { setProblem(null); setAsking(true); }}>{say("cancelInterview")}</button></div>
              <p className="p-small p-muted">{say("changeUntil", { date: when.both(booking.changeUntil), count: booking.changesLeft })}</p>
            </>
          ) : booking.why ? <p className="p-small p-muted">{site.said(booking.why)}</p> : null}
      {trouble}
    </div>
  );
}

/** The free times: a day, then the times of that day. */
function Choose({ submissionId, label, onDone, onBack }: { submissionId: string; label: string; onDone: () => Promise<void>; onBack?: () => void }) {
  const site = usePortalSite(), say = useSay(), when = useWhen(), words = useZoneWords(), id = useId(), path = `submissions/${encodeURIComponent(submissionId)}/interview`;
  const [loaded, setLoaded] = useState<{ times: string[] | null; trouble: Trouble | null }>(() => ({ times: site.isReal ? null : SAMPLE_TIMES, trouble: null })), [round, setRound] = useState(0);
  const [picked, setPicked] = useState<{ day: string; time: string }>({ day: "", time: "" }), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [requestKey, setRequestKey] = useState("");
  useEffect(() => {
    if (!site.isReal) return;
    const stop = new AbortController();
    portalCall<{ times: string[] }>(path, { signal: stop.signal }).then(({ times }) => setLoaded({ times, trouble: null }), (error) => { if ((error as Error).name === "AbortError") return; const trouble = troubleOf(error); if (!goSignIn(site, trouble)) setLoaded({ times: null, trouble }); });
    return () => stop.abort();
  }, [site, path, round]);
  const days = useMemo(() => { const all = new Map<string, string[]>(); for (const time of loaded.times ?? []) { const day = dayOf(new Date(time), site.timeZone); all.set(day, [...(all.get(day) ?? []), time]); } return all; }, [loaded.times, site.timeZone]);
  const day = days.has(picked.day) ? picked.day : [...days.keys()][0] ?? "", times = days.get(day) ?? [], time = times.includes(picked.time) ? picked.time : "";
  const pick = (next: { day: string; time: string }) => { setPicked(next); setProblem(null); setRequestKey(crypto.randomUUID()); };
  async function book() {
    if (busy || !time || !site.isReal) return;
    setBusy(true); setProblem(null);
    try { await portalCall(path, { body: { startsAt: time, requestKey } }); await onDone(); }
    catch (error) { const trouble = troubleOf(error); if (goSignIn(site, trouble)) return; setProblem(trouble.message); setRound((now) => now + 1); }
    setBusy(false);
  }
  const back = onBack ? <button type="button" className="p-button" data-look="link" data-size="small" disabled={busy} onClick={onBack}>{say("back")}</button> : null;
  const trouble = problem ? <p className="p-notice" data-tone="danger" role="alert">{site.said(problem)}</p> : null;
  if (loaded.trouble) return <><Problem trouble={loaded.trouble} onRetry={() => setRound((now) => now + 1)} />{back}</>;
  if (!loaded.times) return <Loading height={140} />;
  if (!days.size) return <>{trouble}<p className="p-notice" data-tone="warning">{say("noTimes")}</p>{back}</>;
  return (
    <div className="p-stack" data-gap="small">
      <div className="p-field"><label className="p-label" htmlFor={`${id}-day`}>{say("chooseDate")}</label><select className="p-input" id={`${id}-day`} value={day} disabled={busy} onChange={(event) => pick({ day: event.target.value, time: "" })}>{[...days].map(([key, all]) => <option key={key} value={key}>{when.short(all[0])}</option>)}</select></div>
      <fieldset className="p-fieldset" disabled={busy}>
        <legend>{words.choose}</legend>
        <div className="p-times">{times.map((entry) => <label className="p-time" key={entry}><input type="radio" name={`${id}-time`} value={entry} checked={time === entry} onChange={() => pick({ day, time: entry })} /><span>{when.time(entry)}</span></label>)}</div>
      </fieldset>
      {time && when.ownTime(time) ? <p className="p-small p-muted">{say("yourTime", { time: when.ownTime(time)! })}</p> : null}
      {trouble}
      <div className="p-inline"><button type="button" className="p-button" disabled={busy || !time || !site.isReal} aria-busy={busy} onClick={() => void book()}>{busy ? say("sending") : label}</button>{back}</div>
    </div>
  );
}

/** On its own on a page. Nothing at all while there is nothing to book and nothing booked. */
export function InterviewBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), which = useWhich(), { value, trouble, reload } = useSubmission(which.id);
  if (which.isEmpty) return null;
  if (trouble && !value) return <Problem trouble={trouble} onRetry={() => void reload()} />;
  const submission = site.isReal ? value : { id: "sample", interview: SAMPLE_INTERVIEW };
  if (!submission?.interview) return which.all.length > 1 && value ? <Which which={which} /> : null;
  return <div className="p-stack"><BlockTitle node={node} /><Which which={which} />{submission.interview.state === "DONE" || submission.interview.state === "MISSED" ? <p>{site.said(submission.interview.state === "DONE" ? "The interview took place." : "You weren't there. Ask us for another time.")}</p> : null}<InterviewPanel submission={submission} reload={reload} /></div>;
}
