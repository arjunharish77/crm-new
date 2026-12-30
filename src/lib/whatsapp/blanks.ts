// A template's blanks: what fills each one and whether the person sending may change it (W12), which
// opportunity a blank reads (W13), which of our numbers a template may be sent from (W14) and who may
// start a chat from a number (W16). Decided by the owner on 25 Dec 2026 (docs/crm/WHATSAPP_DESIGN.md).
// Browser-safe: only the rules. The values come from src/lib/server/whatsapp/blanks.ts.
import {
  cleanTemplateValue, fileValue, isCatalogueTemplate, isLoginCodeTemplate, locationValue, parseExpiry, templateFields,
  type FieldKind, type FileValue, type LocationValue, type MediaKind, type TemplateComponent, type TemplateField, type TemplateValue,
} from "@/lib/whatsapp/templates";

/**
 * What an admin chose for one blank, as "WhatsAppTemplate".variables keeps it by the blank's key.
 * `source`: "none" (no default), "text" (the same words every time, in `value`), or a field to read:
 * "lead.<field>", "opportunity.<field>", "owner.<field>", "sender.<field>", "workspace.name".
 * `fallback`: used when that field is empty for the lead. `editable`: "Users may change this value".
 * An entry with no `editable` at all was saved before blanks could be locked and keeps that rule:
 * the person sending sees the value and may change it.
 *
 * Later kinds of blank (a heading's picture, video or file, W15) are one more entry in the same map,
 * under their own key and with their own source (a stored file), and carry the same `editable`.
 */
export type BlankSetting = {
  source: string; value?: string; fallback?: string; editable?: boolean;
  /**
   * W15. A heading's picture, video or file: `source` "file" and the stored file (its storage key never
   * reaches a browser). `uploads`: the id Meta gave this file for each of our numbers and when, so one
   * upload serves every message for 25 days (Meta keeps an uploaded file for 30).
   */
  file?: FileValue; uploads?: Record<string, MediaUpload>;
  /** A heading's place: `source` "location". */
  location?: LocationValue;
};
export type MediaUpload = { id: string; at: string; storageKey: string };
export const NO_DEFAULT = "none";
/**
 * Besides a field: "none", "text", "file" (a heading's file), "location" (a heading's place), and for the
 * end of a limited-time offer "after" (`value` "48h" or "3d": that long after sending) or "at" (`value`
 * "2027-01-05T18:00": a date and time in the workspace's time zone).
 */
export const BLANK_SOURCE = /^(none|text|file|location|after|at|workspace\.name|(lead|opportunity|owner|sender)\.[A-Za-z0-9_]{1,100})$/;
const FIXED_SOURCES = new Set(["text", NO_DEFAULT, "file", "location", "after", "at"]);
/** How long an id Meta gave an uploaded file is used again. Meta keeps the file for 30 days. */
export const MEDIA_REUSE_MS = 25 * 24 * 60 * 60 * 1000;
/** In a message's snapshot: a value the sender typed, and a file the sender chose. */
export const TYPED_SOURCE = "typed";
export const UPLOAD_SOURCE = "upload";
/** Shown to a person in place of a value they may not see. The real value is still sent. */
export const MASKED_VALUE = "•••••";

const clean = cleanTemplateValue;
/** A source that reads a field, as opposed to fixed words or nothing. */
export const isMergeSource = (source: string) => !FIXED_SOURCES.has(source);

/** "Portal": only in an automation that a portal starts (automation-step.ts). */
export type MergeGroup = "Lead" | "Opportunity" | "Lead's owner" | "Sender" | "Workspace" | "Portal";
export type MergeField = { source: string; label: string; group: MergeGroup };
/** The built-in fields a blank can read. Custom lead and opportunity fields are added by their key. */
export const STANDARD_MERGE_FIELDS: readonly MergeField[] = [
  { source: "lead.name", label: "Lead's name", group: "Lead" }, { source: "lead.firstName", label: "Lead's first name", group: "Lead" },
  { source: "lead.email", label: "Lead's email", group: "Lead" }, { source: "lead.phone", label: "Lead's phone", group: "Lead" },
  { source: "lead.company", label: "Lead's company", group: "Lead" }, { source: "lead.source", label: "Lead's source", group: "Lead" }, { source: "lead.status", label: "Lead's status", group: "Lead" },
  { source: "opportunity.title", label: "Opportunity's name", group: "Opportunity" }, { source: "opportunity.type", label: "Opportunity's type", group: "Opportunity" },
  { source: "opportunity.stage", label: "Opportunity's stage", group: "Opportunity" }, { source: "opportunity.amount", label: "Opportunity's amount", group: "Opportunity" },
  { source: "opportunity.expectedCloseDate", label: "Opportunity's expected close date", group: "Opportunity" }, { source: "opportunity.priority", label: "Opportunity's priority", group: "Opportunity" },
  { source: "owner.name", label: "Owner's name", group: "Lead's owner" }, { source: "owner.firstName", label: "Owner's first name", group: "Lead's owner" },
  { source: "owner.email", label: "Owner's email", group: "Lead's owner" }, { source: "owner.phone", label: "Owner's phone", group: "Lead's owner" },
  { source: "sender.name", label: "Sender's name", group: "Sender" }, { source: "sender.firstName", label: "Sender's first name", group: "Sender" },
  { source: "sender.email", label: "Sender's email", group: "Sender" }, { source: "sender.phone", label: "Sender's phone", group: "Sender" },
  { source: "workspace.name", label: "Workspace's name", group: "Workspace" },
];
const STANDARD = new Map(STANDARD_MERGE_FIELDS.map((field) => [field.source, field]));
export const isStandardSource = (source: string) => STANDARD.has(source);

/** The name of a source for people: a built-in one, a custom field by its label, or "A removed field". */
export function sourceLabel(source: string, custom?: ReadonlyMap<string, string> | null): string {
  return STANDARD.get(source)?.label ?? custom?.get(source) ?? (source.startsWith("opportunity.") ? "An opportunity field" : "A lead field");
}

/** Which record's field permission decides whether a person may see what a source reads; null when everyone may. */
export function sourcePermission(source: string): { module: "leads" | "opportunities"; field: string } | null {
  const [part, field] = [source.slice(0, source.indexOf(".")), source.slice(source.indexOf(".") + 1)];
  if (part === "lead") return { module: "leads", field: field === "firstName" ? "name" : field };
  // The owner's details are part of the lead: hidden with the lead's owner.
  if (part === "owner") return { module: "leads", field: "ownerId" };
  if (part === "opportunity") return { module: "opportunities", field: field === "stage" ? "stageId" : field === "type" ? "opportunityTypeId" : field };
  return null;
}

/** The saved settings, read tolerantly: anything that isn't a setting is left out. */
export function blankSettings(raw: unknown): Record<string, BlankSetting> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw as Record<string, Partial<BlankSetting> | null>).flatMap(([key, item]) => {
    if (!item || typeof item.source !== "string" || !BLANK_SOURCE.test(item.source)) return [];
    const setting: BlankSetting = { source: item.source };
    if (item.source === "text") setting.value = String(item.value ?? "");
    if (isMergeSource(item.source) && typeof item.fallback === "string" && item.fallback.trim()) setting.fallback = item.fallback;
    if (typeof item.editable === "boolean") setting.editable = item.editable;
    if (item.source === "file") {
      const file = fileValue(item.file);
      if (file) setting.file = file;
      if (file && item.uploads && typeof item.uploads === "object" && !Array.isArray(item.uploads)) setting.uploads = item.uploads;
    }
    if (item.source === "location") { const place = locationValue(item.location); if (place) setting.location = place; }
    if (item.source === "after" || item.source === "at") setting.value = String(item.value ?? "");
    return [[key, setting]];
  }));
}

export type BlankRule = TemplateField & {
  /** Words, a file, a place, the end of an offer, or a login code (W15). */
  kind: FieldKind;
  /** `value`: the fixed words; for the end of an offer, "48h" (after sending) or "2027-01-05T18:00" (at). */
  source: string; value: string; fallback: string;
  /** The default file or place, for those kinds. */
  file?: FileValue; location?: LocationValue;
  /** "Users may change this value". */
  editable: boolean;
  hasDefault: boolean;
  /** It can be filled by someone: it has a default, or people may type it. */
  ready: boolean;
  /** Set up before blanks could be locked: people may change it, as they could then. */
  oldRule: boolean;
};
export type BlankTemplate = { components: TemplateComponent[]; variables?: unknown; legacyBlanks?: boolean | null; category?: unknown };
/** An offer's end as it travels with the values: "after:48h" or "at:2027-01-05T18:00"; "" when it has none. */
export const expirySetting = (rule: Pick<BlankRule, "source" | "value">) => (rule.source === "after" || rule.source === "at" ? `${rule.source}:${rule.value}` : "");

/**
 * The rule of each blank of a template.
 * - Saved in the new screen: as the admin set it (a blank with no entry has no default and is locked).
 * - Carried over from before this release: nothing changes until an admin saves the template once. A
 *   blank that was matched keeps its match and may still be changed; one that wasn't is still typed.
 */
export function blankRules(template: BlankTemplate): BlankRule[] {
  const saved = blankSettings(template.variables);
  return templateFields(Array.isArray(template.components) ? template.components : [], template.category).map((field): BlankRule => {
    const entry = saved[field.key];
    const kind: FieldKind = field.kind ?? "text";
    if (kind === "file" || kind === "location" || kind === "expiry") {
      // These came with W15: there is no rule from before locks for them. Without a default and without the
      // switch the template needs set-up, also when its text blanks still run under the old rule.
      const editable = entry?.editable === true;
      const file = kind === "file" && entry?.source === "file" ? entry.file : undefined;
      const location = kind === "location" && entry?.source === "location" ? entry.location : undefined;
      const ends = kind === "expiry" && (entry?.source === "after" || entry?.source === "at") && parseExpiry(`${entry.source}:${entry.value ?? ""}`) ? entry : undefined;
      const hasDefault = !!file || !!location || !!ends;
      const source = file ? "file" : location ? "location" : ends ? ends.source : NO_DEFAULT;
      return { ...field, kind, source, value: ends?.value ?? "", fallback: "", ...(file ? { file } : {}), ...(location ? { location } : {}), editable, hasDefault, ready: hasDefault || editable, oldRule: false };
    }
    // Words (also a coupon code and a login code): fixed, or read from a field.
    const source = entry && (entry.source === "text" || isMergeSource(entry.source)) ? entry.source : NO_DEFAULT;
    const value = source === "text" ? clean(entry?.value) : "";
    const hasDefault = source === "text" ? !!value : source !== NO_DEFAULT;
    const oldRule = entry ? entry.editable === undefined : template.legacyBlanks === true;
    // A login code is never typed by a person: an automation's step supplies it.
    const editable = kind !== "code" && (oldRule || entry?.editable === true);
    return { ...field, kind, source, value, fallback: isMergeSource(source) ? clean(entry?.fallback) : "", editable, hasDefault, ready: hasDefault || editable, oldRule: kind !== "code" && oldRule };
  });
}

export type SetupState = "READY" | "NEEDS_SETUP" | "OLD_RULE";
export const SETUP_NAMES: Record<SetupState, string> = { READY: "Set up", NEEDS_SETUP: "Needs set-up", OLD_RULE: "Old set-up" };
/** NEEDS_SETUP: a blank nobody can fill. OLD_RULE: works, under the rule from before locks (people change every value). */
export function setupState(template: BlankTemplate): SetupState {
  // A login code is supplied by its automation step, and a catalogue template is never sent: nothing to set up here.
  if (isLoginCodeTemplate(template) || isCatalogueTemplate(template.components)) return "READY";
  const rules = blankRules(template);
  return rules.some((rule) => !rule.ready) ? "NEEDS_SETUP" : rules.some((rule) => rule.oldRule) ? "OLD_RULE" : "READY";
}
export const NEEDS_SETUP_NOTE = "An admin needs to set up this template's blanks.";

/** What a source's field holds for one lead, by source ("lead.name": "Asha Rao"). Built on the server. */
export type MergeValues = Record<string, string>;

/** A blank's default for this record: its words, or its field's value, or the fallback when the field is empty. */
export function defaultValue(rule: Pick<BlankRule, "source" | "value" | "fallback">, values: MergeValues): string {
  if (rule.source === "text") return clean(rule.value);
  if (!isMergeSource(rule.source)) return "";
  return clean(values[rule.source]) || clean(rule.fallback);
}

/** A blank's default whatever its kind: words, the stored file, the place, or the offer's end ("after:48h"); "" when it has none. */
export function defaultOf(rule: BlankRule, values: MergeValues): TemplateValue {
  if (rule.kind === "file") return rule.file ?? "";
  if (rule.kind === "location") return rule.location ?? "";
  if (rule.kind === "expiry") return expirySetting(rule);
  return defaultValue(rule, values);
}

/** Campaigns and automations: every blank gets its default, whatever its switch says. */
export function valuesFromDefaults(rules: BlankRule[], values: MergeValues): Record<string, TemplateValue> {
  return Object.fromEntries(rules.map((rule) => [rule.key, defaultOf(rule, values)]));
}

/** As a default travels to a browser: a place as JSON text, a file by its name, an offer's end as "after:48h". */
const shownDefault = (rule: BlankRule, values: MergeValues): string => (rule.kind === "file" ? rule.file?.fileName ?? "" : rule.kind === "location" ? (rule.location ? JSON.stringify(rule.location) : "") : rule.kind === "expiry" ? expirySetting(rule) : defaultValue(rule, values));

/** `file`: the default file of a file blank, by name, type and size (never where it is stored). */
export type ShownBlank = { key: string; editable: boolean; masked: boolean; value: string; kind: FieldKind; media?: MediaKind; file?: { name: string; type: string | null; size: number } | null };
/**
 * What the person sending sees in each blank. `hidden`: the sources this person may not see.
 * A locked blank from a hidden field shows a placeholder (the real value is sent); a blank they may
 * change starts empty instead of showing a value they may not see.
 */
export function shownBlanks(rules: BlankRule[], values: MergeValues, hidden: ReadonlySet<string>): ShownBlank[] {
  return rules.map((rule) => {
    const secret = isMergeSource(rule.source) && hidden.has(rule.source);
    const more = { kind: rule.kind, ...(rule.media ? { media: rule.media } : {}), ...(rule.kind === "file" ? { file: rule.file ? { name: rule.file.fileName, type: rule.file.mimeType, size: rule.file.size } : null } : {}) };
    if (rule.editable) return { key: rule.key, editable: true, masked: false, value: secret ? "" : shownDefault(rule, values), ...more };
    return { key: rule.key, editable: false, masked: secret, value: secret ? MASKED_VALUE : shownDefault(rule, values), ...more };
  });
}

export type BlankRefusal = "TEMPLATE_NOT_SET_UP" | "BLANK_LOCKED" | "BLANK_EMPTY" | "FIELDS_REQUIRED" | "VALUE_TOO_LONG";
/**
 * The values a person's message goes out with. `given`: what the request carried, by blank.
 * A locked blank always gets its default. A request that carries anything else for it is refused, not
 * quietly corrected: only the value this person was shown (or nothing) is accepted, and for a field
 * hidden from them only the placeholder, so the real value can't be found by trying.
 */
/**
 * `files`: the files the request carried, by blank (a heading's file the person chose instead of the default).
 * `sources`: where each value came from, kept with the message: the blank's own source, or "typed" for
 * what the person wrote and "upload" for a file they chose.
 */
export function valuesFromPerson(rules: BlankRule[], values: MergeValues, hidden: ReadonlySet<string>, given: Record<string, unknown>, files: Record<string, FileValue> = {}):
  { values: Record<string, TemplateValue>; sources: Record<string, string> } | { refusal: BlankRefusal; key: string } {
  // A login code never comes from a person.
  const unready = rules.find((rule) => !rule.ready || rule.kind === "code");
  if (unready) return { refusal: "TEMPLATE_NOT_SET_UP", key: unready.key };
  const out: Record<string, TemplateValue> = {}, sources: Record<string, string> = {};
  for (const rule of rules) {
    const raw = given[rule.key];
    if (rule.kind === "file") {
      const chosen = files[rule.key] ?? null;
      if (chosen && !rule.editable) return { refusal: "BLANK_LOCKED", key: rule.key };
      // Unlike words, nothing chosen means the default file: the form shows it and offers another.
      if (!chosen && !rule.file) return { refusal: rule.editable ? "FIELDS_REQUIRED" : "BLANK_EMPTY", key: rule.key };
      out[rule.key] = chosen ?? rule.file!;
      sources[rule.key] = chosen ? UPLOAD_SOURCE : "file";
      continue;
    }
    if (rule.kind === "location" || rule.kind === "expiry") {
      const text = typeof raw === "string" ? raw.trim() : "";
      const standard = shownDefault(rule, values);
      const valid = (value: string) => (rule.kind === "location" ? !!locationValue(value) : !!parseExpiry(value) && /^(after|at):/.test(value));
      if (rule.editable) {
        if (!text || !valid(text)) return { refusal: "FIELDS_REQUIRED", key: rule.key };
        out[rule.key] = rule.kind === "location" ? locationValue(text)! : text;
        sources[rule.key] = text === standard ? rule.source : TYPED_SOURCE;
        continue;
      }
      if (text && text !== standard) return { refusal: "BLANK_LOCKED", key: rule.key };
      if (!standard) return { refusal: "BLANK_EMPTY", key: rule.key };
      out[rule.key] = defaultOf(rule, values);
      sources[rule.key] = rule.source;
      continue;
    }
    const sent = raw === undefined || raw === null ? null : clean(raw);
    const secret = isMergeSource(rule.source) && hidden.has(rule.source);
    const standard = defaultValue(rule, values);
    if (rule.editable) {
      // What the person typed (the form starts with the default in it). Nothing sent is an empty blank:
      // a default is never used behind the person's back, least of all one they may not see.
      if (!sent) return { refusal: "FIELDS_REQUIRED", key: rule.key };
      if (rule.maxLength && sent.length > rule.maxLength) return { refusal: "VALUE_TOO_LONG", key: rule.key };
      out[rule.key] = sent;
      // Left as the field's own value, it is still that field's value; anything else is the sender's words.
      sources[rule.key] = !secret && sent === standard ? rule.source : TYPED_SOURCE;
      continue;
    }
    if (sent !== null && sent !== "" && sent !== (secret ? MASKED_VALUE : standard)) return { refusal: "BLANK_LOCKED", key: rule.key };
    if (!standard) return { refusal: "BLANK_EMPTY", key: rule.key };
    if (rule.maxLength && standard.length > rule.maxLength) return { refusal: "VALUE_TOO_LONG", key: rule.key };
    out[rule.key] = standard;
    sources[rule.key] = rule.source;
  }
  return { values: out, sources };
}

/** Where each default came from, for a message a campaign or an automation makes. */
export const sourcesOfDefaults = (rules: BlankRule[]): Record<string, string> => Object.fromEntries(rules.map((rule) => [rule.key, rule.source]));

// ---- Which opportunity (W13) ----------------------------------------------------------------------

export const usesOpportunity = (sources: Iterable<string>) => [...sources].some((source) => source.startsWith("opportunity."));

/**
 * The opportunity a blank reads. `given`: the opportunity the message is about (its own page, an
 * automation running on it, or the one the sender chose). `open`: the lead's open opportunities, the
 * one changed most recently first; for a person, only those they may open.
 * A person with several must choose; a campaign or an automation on a lead takes the first.
 */
export function pickOpportunity(input: { open: string[]; given?: string | null; who: "person" | "system" }): { id: string | null; mustChoose: boolean } {
  if (input.given) return { id: input.given, mustChoose: false };
  if (input.open.length <= 1) return { id: input.open[0] ?? null, mustChoose: false };
  return input.who === "system" ? { id: input.open[0], mustChoose: false } : { id: null, mustChoose: true };
}

// ---- Templates per number (W14) and numbers per team (W16) ---------------------------------------------

/** A stored list of ids (jsonb): null when there is no limit. */
export function idList(raw: unknown): string[] | null {
  return Array.isArray(raw) ? [...new Set(raw.filter((item): item is string => typeof item === "string" && !!item))] : null;
}

/** A template is sent from numbers of its own account: all of them, or the ones an admin chose. */
export function templateOnNumber(template: { connectionId: string; numberIds?: unknown }, number: { id: string; connectionId: string }): boolean {
  if (template.connectionId !== number.connectionId) return false;
  const chosen = idList(template.numberIds);
  return chosen === null || chosen.includes(number.id);
}

export type NumberRule = { id: string; isDefault: boolean; teamIds: string[] | null; defaultForTeamIds: string[] };
/** `isPartner`: a partner login keeps its own rule (W7) and isn't held to teams. */
export type NumberPerson = { isAdmin: boolean; isPartner?: boolean; teamId: string | null };

/** Whether this person may start a new chat from this number. Replying in a chat that exists is never held to this. */
export function mayStartFrom(person: NumberPerson, number: Pick<NumberRule, "teamIds">): boolean {
  if (person.isAdmin || person.isPartner || number.teamIds === null) return true;
  return !!person.teamId && number.teamIds.includes(person.teamId);
}

/** The numbers this person may start a chat from, in the order given. */
export const numbersFor = <T extends Pick<NumberRule, "teamIds">>(person: NumberPerson, numbers: T[]): T[] => numbers.filter((number) => mayStartFrom(person, number));

/**
 * The number a person's new chat starts from: their team's default, else the workspace's default, else
 * the first number they may use (the workspace's default can be limited to other teams). Null: none.
 */
export function defaultNumberFor(person: NumberPerson, numbers: NumberRule[]): string | null {
  const allowed = numbersFor(person, numbers);
  const team = person.teamId ? allowed.find((number) => number.defaultForTeamIds.includes(person.teamId!)) : undefined;
  return (team ?? allowed.find((number) => number.isDefault) ?? allowed[0])?.id ?? null;
}

// ---- A template's type, for the settings list's filter (W14) -------------------------------------------

export const TEMPLATE_TYPES = {
  TEXT: "Text only", BUTTONS: "Text with buttons", IMAGE: "Picture on top", VIDEO: "Video on top", DOCUMENT: "File on top", LOCATION: "Location on top",
  CAROUSEL: "Cards to swipe", OFFER: "Limited-time offer", COUPON: "Coupon code", FLOW: "Form (flow)", CODE: "Login code", CATALOGUE: "Products from a catalogue",
} as const;
export type TemplateType = keyof typeof TEMPLATE_TYPES;

const upper = (value: unknown) => String(value ?? "").toUpperCase();
/** What a template is made of: its heading and its buttons. */
export function templateType(template: { category?: string; components: TemplateComponent[] }): TemplateType {
  const parts = Array.isArray(template.components) ? template.components : [];
  const types = parts.map((part) => upper(part?.type));
  if (isLoginCodeTemplate({ category: template.category, components: parts })) return "CODE";
  if (isCatalogueTemplate(parts)) return "CATALOGUE";
  if (types.includes("CAROUSEL")) return "CAROUSEL";
  if (types.includes("LIMITED_TIME_OFFER")) return "OFFER";
  const heading = upper(parts.find((part) => upper(part?.type) === "HEADER")?.format);
  if (heading === "IMAGE" || heading === "VIDEO" || heading === "DOCUMENT" || heading === "LOCATION") return heading;
  const found = parts.find((part) => upper(part?.type) === "BUTTONS")?.buttons;
  const buttons = (Array.isArray(found) ? found : []).map((button) => upper(button?.type));
  // One label for each template: what is most particular about it.
  return buttons.includes("COPY_CODE") ? "COUPON" : buttons.includes("FLOW") ? "FLOW" : buttons.length ? "BUTTONS" : "TEXT";
}
