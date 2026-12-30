"use client";

import { memo, useSyncExternalStore, type ReactNode } from "react";
import { addressText } from "@/lib/portals/answer-words";
import { conditionHolds, type AddressAnswer, type Answers, type PortalField, type SimpleField } from "@/lib/portals/forms";
import type { SiteProgramme } from "@/lib/portals/site-types";
import { usePortalSite } from "../context";
import { PortalIcon } from "../icons";
import { useDay, useSay } from "./shared";

// The questions of a form. Used by the application form, enquiries and the review before sending in. Every wording
// goes through the translations; every input has its label, help and error tied to it.

export type FieldTools = {
  /** Set apart per form on the page, so that no two inputs share an id. */
  prefix: string;
  errors: Record<string, string>; onChange: (key: string, value: unknown) => void; onLeave?: (field: PortalField) => void;
  programmes: SiteProgramme[] | null; lockedProgrammeId?: string | null;
  /** Draws a file question; forms without sign-in have none. */
  file?: (field: SimpleField) => ReactNode;
};

const NOTHING: Array<{ value: string; code: string }> = [];
let known: typeof NOTHING | null = null;
/** Every country, by its English name (what is saved); read in the browser only. */
const countries = () => known ??= (() => {
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" }), letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ", not = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ", "AC", "CP", "CQ", "DG", "EA", "IC", "TA", "BU", "CS", "DD", "FX", "NT", "SU", "TP", "YD", "YU", "ZR", "AN", "NH", "RH", "VD", "DY", "HV"]);
  return [...letters].flatMap((first) => [...letters].flatMap((second) => { const code = first + second, value = not.has(code) ? undefined : names.of(code); return value ? [{ value, code }] : []; })).sort((one, two) => one.value.localeCompare(two.value));
})();
const never = () => () => undefined;
export function CountrySelect({ id, value, onChange, onBlur, invalid, describedby, label }: { id: string; value: string; onChange: (value: string) => void; onBlur?: () => void; invalid?: boolean; describedby?: string; label?: string }) {
  const list = useSyncExternalStore(never, countries, () => NOTHING), { language } = usePortalSite(), say = useSay();
  const named = language === "en" ? null : new Intl.DisplayNames([language], { type: "region" });
  return <select id={id} className="p-input" value={value} aria-label={label} aria-invalid={invalid} aria-describedby={describedby} autoComplete="country-name" onChange={(event) => onChange(event.target.value)} onBlur={onBlur}><option value="">{say("choose")}</option>{list.map((entry) => <option key={entry.code} value={entry.value}>{named?.of(entry.code) ?? entry.value}</option>)}</select>;
}

const inputType: Partial<Record<PortalField["type"], string>> = { email: "email", phone: "tel", number: "text", date: "date" };
const autoComplete = (field: PortalField) => field.type === "email" ? "email" : field.type === "phone" ? "tel" : ({ firstName: "given-name", lastName: "family-name", fullName: "name", name: "name", birthday: "bday" } as Record<string, string>)[field.key];

/** One question. `value` is what is typed, which may not be right yet. */
export const FormField = memo(function FormField({ field, value, answers, tools, error }: { field: PortalField; value: unknown; answers: Answers; tools: FieldTools; error?: string }) {
  const site = usePortalSite(), say = useSay(), { day } = useDay(), id = `${tools.prefix}-${field.id}`, { t } = site;
  const label = t(`field:${field.id}.label`, field.label), help = field.help ? t(`field:${field.id}.help`, field.help) : "", placeholder = field.placeholder ? t(`field:${field.id}.placeholder`, field.placeholder) : undefined;
  const change = (next: unknown) => tools.onChange(field.key, next), leave = () => tools.onLeave?.(field), text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  const described = [help ? `${id}-help` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined;
  const common = { id, "aria-invalid": !!error, "aria-describedby": described, "aria-required": field.required || undefined, onBlur: leave };
  const optionLabel = (option: { value: string; label: string }) => t(`option:${field.id}.${option.value}`, option.label);
  if (field.type === "heading") return <h3 className="p-title" data-width="full">{label}</h3>;
  if (field.type === "paragraph") return <p className="p-muted" data-width="full" style={{ whiteSpace: "pre-line" }}>{label}</p>;
  const mark = field.required ? <span className="p-required" aria-hidden="true"> *</span> : null;
  const after = <>{help ? <p className="p-help" id={`${id}-help`}>{help}</p> : null}{error ? <p className="p-error" id={`${id}-error`}>{site.said(error)}</p> : null}</>;
  const wrap = (input: ReactNode) => <div className="p-field" data-width={field.width} data-field={field.key}><label className="p-label" htmlFor={id}>{label}{mark}</label>{input}{after}</div>;
  // Several inputs under one question: a fieldset, so that the question is read out with each of them.
  const group = (inputs: ReactNode, width = field.width) => <fieldset className="p-field p-fieldset" data-width={width} data-field={field.key} aria-describedby={described} aria-invalid={error ? true : undefined}><legend className="p-label">{label}{mark}</legend>{inputs}{after}</fieldset>;
  switch (field.type) {
    case "textarea": return wrap(<textarea {...common} className="p-input" rows={4} placeholder={placeholder} maxLength={field.maxLength ?? 5000} value={text} onChange={(event) => change(event.target.value)} />);
    case "select": return wrap(<select {...common} className="p-input" value={text} onChange={(event) => change(event.target.value)}><option value="">{placeholder ?? say("choose")}</option>{field.options?.map((option) => <option key={option.value} value={option.value}>{optionLabel(option)}</option>)}</select>);
    case "country": return wrap(<CountrySelect id={id} value={text} onChange={change} onBlur={leave} invalid={!!error} describedby={described} />);
    case "radio": return group(<div className="p-choices">{field.options?.map((option) => <label key={option.value} className="p-check"><input type="radio" name={id} checked={value === option.value} onChange={() => change(option.value)} /><span>{optionLabel(option)}</span></label>)}</div>);
    case "yesno": return group(<div className="p-inline">{([[true, say("yes")], [false, say("no")]] as const).map(([choice, words]) => <label key={words} className="p-check"><input type="radio" name={id} checked={value === choice} onChange={() => change(choice)} /><span>{words}</span></label>)}</div>);
    case "multiselect": { const chosen = Array.isArray(value) ? value as string[] : []; return group(<div className="p-choices">{field.options?.map((option) => <label key={option.value} className="p-check"><input type="checkbox" checked={chosen.includes(option.value)} aria-invalid={!!error} onChange={(event) => change(event.target.checked ? [...chosen, option.value] : chosen.filter((entry) => entry !== option.value))} /><span>{optionLabel(option)}</span></label>)}</div>); }
    case "consent": return <div className="p-field" data-width={field.width} data-field={field.key}><label className="p-check"><input {...common} type="checkbox" checked={value === true} onChange={(event) => change(event.target.checked)} /><span>{label}{mark}</span></label>{after}</div>;
    case "address": {
      const address = (value && typeof value === "object" ? value : {}) as AddressAnswer, part = (name: keyof AddressAnswer, words: string, complete: string, width = "half") => <div className="p-field" data-width={width}><label className="p-small" htmlFor={`${id}-${name}`}>{words}</label>{name === "country" ? <CountrySelect id={`${id}-country`} value={address.country ?? ""} onChange={(next) => change({ ...address, country: next })} onBlur={leave} /> : <input id={`${id}-${name}`} className="p-input" autoComplete={complete} maxLength={200} value={address[name] ?? ""} aria-invalid={!!error && (name === "line1" || name === "city") && !address[name]} onChange={(event) => change({ ...address, [name]: event.target.value })} />}</div>;
      return group(<div className="p-form-grid">{part("line1", say("addressLine1"), "address-line1", "full")}{part("line2", say("addressLine2"), "address-line2", "full")}{part("city", say("city"), "address-level2")}{part("state", say("state"), "address-level1")}{part("postcode", say("postcode"), "postal-code")}{part("country", say("country"), "country-name")}</div>, "full");
    }
    case "programme": {
      const locked = tools.lockedProgrammeId ? tools.programmes?.find((entry) => entry.id === tools.lockedProgrammeId) : null;
      if (tools.lockedProgrammeId) return wrap(<input id={id} className="p-input" readOnly value={locked ? [locked.name, locked.university].filter(Boolean).join(", ") : ""} />);
      return wrap(<select {...common} className="p-input" value={text} onChange={(event) => change(event.target.value)}><option value="">{say("choose")}</option>{tools.programmes?.map((entry) => <option key={entry.id} value={entry.id}>{[entry.name, entry.university].filter(Boolean).join(", ")}</option>)}</select>);
    }
    case "intake": {
      const chosen = tools.lockedProgrammeId ?? programmeOf(tools, answers), programme = tools.programmes?.find((entry) => entry.id === chosen), open = programme?.intakes.filter((intake) => intake.isOpen || intake.id === value) ?? [];
      return wrap(<select {...common} className="p-input" value={text} disabled={!programme} onChange={(event) => change(event.target.value)}><option value="">{programme ? say("choose") : say("chooseProgrammeFirst")}</option>{open.map((intake) => <option key={intake.id} value={intake.id}>{intake.name}{intake.closesOn ? ` (${say("intakeCloses", { date: day(intake.closesOn) })})` : ""}</option>)}</select>);
    }
    case "file": return tools.file ? <div className="p-field" data-width={field.width} data-field={field.key}><span className="p-label" id={`${id}-label`}>{label}{mark}</span>{help ? <p className="p-help">{help}</p> : null}{tools.file(field)}{error ? <p className="p-error" id={`${id}-error`}>{site.said(error)}</p> : null}</div> : null;
    case "repeat": return group(<Repeat field={field} value={value} tools={tools} prefix={id} />, "full");
    default: return wrap(<input {...common} className="p-input" type={inputType[field.type] ?? "text"} inputMode={field.type === "number" ? "decimal" : field.format === "digits" || field.format === "pincode_in" ? "numeric" : undefined} autoComplete={autoComplete(field)} placeholder={placeholder} maxLength={field.type === "date" ? undefined : field.maxLength ?? 500} value={text} onChange={(event) => change(event.target.value)} />);
  }
});
/** The programme chosen in the same form; the form names its question itself. */
const programmeOf = (tools: FieldTools, answers: Answers) => tools.programmes?.find((entry) => Object.values(answers).includes(entry.id))?.id ?? null;

function Repeat({ field, value, tools, prefix }: { field: Extract<PortalField, { type: "repeat" }>; value: unknown; tools: FieldTools; prefix: string }) {
  const site = usePortalSite(), say = useSay(), items: Answers[] = Array.isArray(value) ? value : [], name = field.itemLabel ? site.t(`field:${field.id}.itemLabel`, field.itemLabel) : "";
  // As many entries as are needed are there to begin with.
  const shown: Answers[] = items.length >= field.minItems ? items : [...items, ...Array.from({ length: field.minItems - items.length }, () => ({}))];
  const put = (next: Answers[]) => tools.onChange(field.key, next);
  return (
    <div className="p-stack" data-gap="small">
      {shown.map((item, at) => (
        <div key={at} className="p-card" data-tone="plain" role="group" aria-label={`${name} ${at + 1}`.trim()}>
          <div className="p-spread"><strong>{`${name} ${at + 1}`.trim()}</strong>{shown.length > field.minItems ? <button type="button" className="p-icon-button" aria-label={say("removeEntry", { name: `${name} ${at + 1}`.trim() })} onClick={() => put(shown.filter((_, index) => index !== at))}><PortalIcon name="x" size={18} /></button> : null}</div>
          <div className="p-form-grid">{field.fields.filter((part) => conditionHolds(part.showIf, item)).map((part) => <FormField key={part.id} field={part} value={item[part.key]} answers={item} tools={{ ...tools, prefix: `${prefix}-${at}`, onLeave: undefined, onChange: (key, next) => put(shown.map((entry, index) => (index === at ? { ...entry, [key]: next } : entry))) }} />)}</div>
        </div>
      ))}
      {shown.length < field.maxItems ? <div><button type="button" className="p-button" data-look="soft" data-size="small" onClick={() => put([...shown, {}])}><PortalIcon name="plus" size={16} />{name ? say("addEntryOf", { name }) : say("addEntry")}</button></div> : null}
    </div>
  );
}

/** An answer in words, for the review and for what was sent in. */
export function useAnswerWords() {
  const site = usePortalSite(), say = useSay(), { day } = useDay();
  return function words(field: PortalField, value: unknown, programmes: SiteProgramme[] | null): ReactNode {
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)) return null;
    const option = (one: unknown) => { const found = field.options?.find((entry) => entry.value === one); return found ? site.t(`option:${field.id}.${found.value}`, found.label) : String(one); };
    switch (field.type) {
      case "yesno": return say(value ? "yes" : "no");
      case "consent": return value ? say("yes") : null;
      case "date": return day(String(value));
      case "select": case "radio": return option(value);
      case "multiselect": return (value as unknown[]).map(option).join(", ");
      case "address": return addressText(value as AddressAnswer);
      case "programme": return programmes?.find((entry) => entry.id === value)?.name ?? null;
      case "intake": return programmes?.flatMap((entry) => entry.intakes).find((entry) => entry.id === value)?.name ?? null;
      case "repeat": return <ol className="p-answer-list">{(value as Answers[]).map((item, at) => <li key={at}>{field.fields.map((part) => words(part, item[part.key], programmes)).filter(Boolean).map((part, index) => <span key={index}>{index ? ", " : ""}{part}</span>)}</li>)}</ol>;
      default: return String(value);
    }
  };
}

/** The question that is wrong comes into view and can be typed into at once. */
export function focusFirstError(root: HTMLElement | null, keys: string[]) {
  requestAnimationFrame(() => {
    for (const box of root?.querySelectorAll<HTMLElement>("[data-field]") ?? []) if (keys.includes(box.dataset.field!)) { const input = box.querySelector<HTMLElement>("[aria-invalid=true]:not(fieldset), input:not([type=file]), select, textarea, button"); (input ?? box).focus(); box.scrollIntoView({ block: "center" }); return; }
  });
}
