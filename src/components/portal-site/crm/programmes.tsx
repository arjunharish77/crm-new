"use client";

import { useId, useMemo, useState, type CSSProperties, type FormEvent } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import type { SiteProgramme } from "@/lib/portals/site-types";
import type { UiWord } from "@/lib/portals/ui-words";
import { portalCall, usePortalSite } from "../context";
import { FeeTableBlock } from "./fee-table";
import { SAMPLE_PROGRAMMES } from "./sample";
import { BlockTitle, describedBy, Field, Loading, pagesOf, Problem, startHref, troubleOf, useDay, useLoaded, useSay, type Say, type Trouble } from "./shared";

// The catalogue on a portal: the list, one programme, and "can I apply?".

const LEVELS: Record<string, UiWord> = { CERTIFICATE: "certificate", DIPLOMA: "diploma", UNDERGRADUATE: "undergraduate", POSTGRADUATE: "postgraduate", DOCTORATE: "doctorate" };
const levelWords = (say: Say, level: string | null) => (level ? (LEVELS[level] ? say(LEVELS[level]) : level) : "");
const lengthWords = (say: Say, months: number | null) => (!months ? "" : months === 12 ? say("oneYear") : months % 12 ? say("months", { count: months }) : say("years", { count: months / 12 }));
export function ProgrammeListBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), id = useId(), props = node.props as { search?: boolean; filters?: Array<"university" | "level" | "intake">; programIds?: string[]; columns?: number; applyText?: string; detailPageId?: string };
  const { value, trouble, reload } = useLoaded<{ programmes: SiteProgramme[] }>("programmes", () => ({ programmes: SAMPLE_PROGRAMMES }));
  const [search, setSearch] = useState(""), [chosen, setChosen] = useState<Record<string, string>>({}), [showAll, setShowAll] = useState(false);
  const all = useMemo(() => (value?.programmes ?? []).filter((entry) => !site.isReal || !props.programIds?.length || props.programIds.includes(entry.id)), [value, props.programIds, site.isReal]);
  const filters = props.filters ?? ["level"], choices = { university: [...new Set(all.flatMap((entry) => entry.university ?? []))], level: [...new Set(all.flatMap((entry) => entry.level ?? []))], intake: [...new Set(all.flatMap((entry) => entry.intakes.filter((intake) => intake.isOpen).map((intake) => intake.name)))] };
  const words = search.trim().toLowerCase(), found = all.filter((entry) => (!words || [entry.name, entry.university, levelWords(say, entry.level), ...entry.courses.map((course) => course.name)].join(" ").toLowerCase().includes(words)) && (!chosen.university || entry.university === chosen.university) && (!chosen.level || entry.level === chosen.level) && (!chosen.intake || entry.intakes.some((intake) => intake.name === chosen.intake)));
  const page = site.document.pages.find((entry) => entry.id === props.detailPageId && entry.param === "programme") ?? pagesOf(site).programme, shown = showAll ? found : found.slice(0, 24), names = { university: say("allUniversities"), level: say("allLevels"), intake: say("allIntakes") };
  if (trouble && !value) return <Problem trouble={trouble} onRetry={reload} />;
  if (!value) return <Loading height={220} />;
  if (!all.length) return <p className="p-empty">{say("noProgrammes")}</p>;
  return (
    <div className="p-stack">
      {all.length > 6 && props.search !== false || filters.some((filter) => choices[filter].length > 1) ? (
        <div className="p-filters" role="search">
          {props.search !== false ? <input id={id} className="p-input" type="search" value={search} aria-label={say("searchProgrammes")} placeholder={say("searchProgrammes")} onChange={(event) => setSearch(event.target.value)} /> : null}
          {filters.map((filter) => { const list = choices[filter]; return list.length > 1 ? <select key={filter} className="p-input" aria-label={names[filter]} value={chosen[filter] ?? ""} onChange={(event) => setChosen({ ...chosen, [filter]: event.target.value })}><option value="">{names[filter]}</option>{list.map((entry) => <option key={entry} value={entry}>{filter === "level" ? levelWords(say, entry) : entry}</option>)}</select> : null; })}
        </div>
      ) : null}
      {found.length ? (
        <ul className="p-programmes" style={{ "--n": props.columns ?? 3 } as CSSProperties}>
          {shown.map((entry) => (
            <li key={entry.id} className="p-card p-programme">
              <h3 className="p-title">{page ? <a href={site.pageHref(page.id, entry.id)}>{entry.name}</a> : entry.name}</h3>
              <p className="p-small p-muted">{[entry.university, levelWords(say, entry.level), lengthWords(say, entry.months)].filter(Boolean).join(" · ")}</p>
              {entry.description ? <p className="p-programme-text">{entry.description}</p> : null}
              <div className="p-inline p-programme-links"><a className="p-button" data-size="small" href={startHref(site, { programId: entry.id })} aria-label={`${say("apply")}: ${entry.name}`}>{site.t(`${node.id}.applyText`, props.applyText || say("apply"))}</a>{page ? <a className="p-button" data-look="outline" data-size="small" href={site.pageHref(page.id, entry.id)} aria-label={`${say("details")}: ${entry.name}`}>{say("details")}</a> : null}</div>
            </li>
          ))}
        </ul>
      ) : <p className="p-empty" role="status">{say("noMatch")}</p>}
      {shown.length < found.length ? <div><button type="button" className="p-button" data-look="outline" onClick={() => setShowAll(true)}>{say("showAll")} ({found.length})</button></div> : null}
    </div>
  );
}

export function ProgrammeDetailsBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), { day } = useDay(), props = node.props as { programId?: string; show?: string[]; applyText?: string }, here = site.document.pages.find((page) => page.id === site.pageId);
  const id = props.programId ?? (here?.param === "programme" ? site.param : null), show = new Set(props.show ?? ["description", "facts", "intakes", "documents"]);
  const { value, trouble, reload } = useLoaded<{ programmes: SiteProgramme[] }>(id ? `programmes?id=${encodeURIComponent(id)}` : null, () => ({ programmes: SAMPLE_PROGRAMMES })), programme = value?.programmes[0], list = pagesOf(site).programmes;
  // The page without a programme in its address shows the list to choose from.
  if (site.isReal && !id) return <div className="p-stack"><h1 className="p-heading" data-size="1">{say("programmes")}</h1><ProgrammeListBlock node={{ ...node, type: "programmeList", props: {} } as PortalNode} /></div>;
  if (trouble && !value) return <Problem trouble={trouble} onRetry={reload} />;
  if (!value) return <Loading height={320} />;
  if (!programme) return <div className="p-empty"><p>{say("programmeGone")}</p>{list ? <a href={site.pageHref(list.id)}>{say("seeProgrammes")}</a> : null}</div>;
  const facts = [[say("level"), levelWords(say, programme.level)], [say("duration"), lengthWords(say, programme.months)], [say("university"), programme.university]].filter(([, words]) => words), part = (key: string, title: string, content: React.ReactNode) => (show.has(key) && content ? <section className="p-stack" data-gap="small"><h2 className="p-title">{title}</h2>{content}</section> : null);
  return (
    <div className="p-stack" data-gap="large">
      <div className="p-stack" data-gap="small">
        <h1 className="p-heading" data-size="1">{programme.name}</h1>
        {show.has("facts") ? <dl className="p-facts">{facts.map(([name, words]) => <div key={name}><dt>{name}</dt><dd>{words}</dd></div>)}</dl> : null}
        {show.has("description") && programme.description ? <p style={{ whiteSpace: "pre-line" }}>{programme.description}</p> : null}
        <div><a className="p-button" href={startHref(site, { programId: programme.id })}>{site.t(`${node.id}.applyText`, props.applyText || say("apply"))}</a></div>
      </div>
      {part("intakes", say("intakes"), programme.intakes.length ? <ul className="p-rows">{programme.intakes.map((intake) => <li key={intake.id} className="p-spread"><span className="p-strong">{intake.name}</span><span className="p-small p-muted">{[intake.startsOn ? say("intakeStarts", { date: day(intake.startsOn) }) : "", intake.closesOn && intake.isOpen ? say("intakeCloses", { date: day(intake.closesOn) }) : ""].filter(Boolean).join(" · ")}</span>{intake.isOpen ? null : <span className="p-badge">{say("intakeClosed")}</span>}</li>)}</ul> : null)}
      {part("courses", say("courses"), programme.courses.length ? <ul className="p-tags">{programme.courses.map((course) => <li key={course.id} className="p-badge">{course.name}</li>)}</ul> : null)}
      {part("documents", say("neededDocuments"), programme.documents.length ? <ul className="p-text p-bullets">{programme.documents.map((paper) => <li key={paper.name}>{paper.name}{paper.required ? "" : ` (${say("optional")})`}</li>)}</ul> : null)}
      {part("facts", say("eligibility"), programme.eligibility.length ? <ul className="p-text p-bullets">{programme.eligibility.map((rule) => <li key={rule}>{rule}</li>)}</ul> : null)}
      {show.has("fees") ? <FeeTableBlock node={{ ...node, type: "feeTable", props: { programId: programme.id, title: say("fees") } } as PortalNode} /> : null}
    </div>
  );
}

export function EligibilityBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), say = useSay(), id = useId(), props = node.props as { programId?: string; title?: string }, here = site.document.pages.find((page) => page.id === site.pageId), fixed = props.programId ?? (here?.param === "programme" ? site.param : null);
  const { value } = useLoaded<{ programmes: SiteProgramme[] }>(fixed ? null : "programmes", () => ({ programmes: SAMPLE_PROGRAMMES }));
  const [busy, setBusy] = useState(false), [trouble, setTrouble] = useState<Trouble | null>(null), [result, setResult] = useState<{ status: "MET" | "NOT_MET" | "NEEDS_INFO" | "ASK_US"; reasons: string[] } | null>(null);
  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget), marks = String(form.get("marks") ?? "").trim().replace(",", ".");
    if (busy) return;
    setTrouble(null); setResult(null);
    if (marks && !(Number(marks) >= 0 && Number(marks) <= 100)) { setTrouble({ message: "", code: null, status: 0, fields: { percentage: "0 - 100" } }); return; }
    if (!site.isReal) { setResult({ status: "MET", reasons: [] }); return; }
    setBusy(true);
    try { setResult(await portalCall("eligibility", { body: { programId: fixed ?? form.get("programme"), educationLevel: form.get("level") || null, percentage: marks ? Number(marks) : null, entranceExams: String(form.get("exams") ?? "").split(",").map((exam) => exam.trim()).filter(Boolean).slice(0, 20) } })); } catch (error) { setTrouble(troubleOf(error)); } finally { setBusy(false); }
  }
  const levels = [["CLASS_10", say("class10")], ["CLASS_12", say("class12")], ["BACHELORS", say("bachelors")], ["MASTERS", say("masters")], ["DOCTORATE", say("doctorate")]] as const;
  const said = result ? { MET: ["success", say("fits"), say("fitsText")], NOT_MET: ["warning", say("fitsNot"), ""], NEEDS_INFO: ["info", say("needsMore"), ""], ASK_US: ["info", say("askUs"), say("askUsText")] }[result.status] : null;
  return (
    <div className="p-card">
      <form className="p-stack" onSubmit={check} noValidate>
        <BlockTitle node={node} />
        <div className="p-form-grid">
          {fixed ? null : <div style={{ gridColumn: "1 / -1" }}><Field id={`${id}-p`} label={say("programme")} error={trouble?.fields.programId}><select id={`${id}-p`} className="p-input" name="programme" required>{value?.programmes.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select></Field></div>}
          <div data-width="half"><Field id={`${id}-l`} label={say("highestEducation")}><select id={`${id}-l`} className="p-input" name="level"><option value="">{say("choose")}</option>{levels.map(([key, words]) => <option key={key} value={key}>{words}</option>)}</select></Field></div>
          <div data-width="half"><Field id={`${id}-m`} label={say("marks")} error={trouble?.fields.percentage}><input id={`${id}-m`} className="p-input" name="marks" inputMode="decimal" maxLength={6} aria-invalid={!!trouble?.fields.percentage} aria-describedby={describedBy(`${id}-m`, trouble?.fields.percentage)} /></Field></div>
          <div style={{ gridColumn: "1 / -1" }}><Field id={`${id}-e`} label={`${say("exams")} (${say("optional")})`} help={say("examsHelp")}><input id={`${id}-e`} className="p-input" name="exams" maxLength={300} aria-describedby={`${id}-e-help`} /></Field></div>
        </div>
        <div><button className="p-button" type="submit" disabled={busy} aria-busy={busy}>{say("check")}</button></div>
        {trouble?.message ? <p className="p-notice" data-tone="danger" role="alert">{site.said(trouble.message)}</p> : null}
        {said ? <div className="p-notice" data-tone={said[0]} role="status"><strong>{said[1]}</strong>{said[2] ? <p>{said[2]}</p> : null}{result!.reasons.length ? <ul className="p-bullets">{result!.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul> : null}</div> : null}
      </form>
    </div>
  );
}
