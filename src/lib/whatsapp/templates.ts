// WhatsApp templates: which blanks one has, how it looks filled in, and what Meta expects. Browser-safe.
// A blank is named by where it is: "header.1", "body.2", "body.first_name", "button.0" (a link's ending
// or a coupon code). Since W15 (owner, 25 Dec 2026) a blank can also be a file ("header.media"), a place
// ("header.location"), the end of an offer ("offer.expiry"), a login code ("code"), or sit on one card of a
// carousel ("card.0.header.media", "card.1.body.1", "card.0.button.1").
// Meta's formats were read from its documentation on 26 Dec 2026 (Graph API examples up to v27.0).
import { sampleFileProblem } from "@/lib/whatsapp/files";

export type TemplateButton = { type?: string; text?: string; url?: string; phone_number?: string; example?: unknown; flow_id?: string; flow_action?: string; navigate_screen?: string; otp_type?: string };
export type TemplateComponent = {
  type?: string; format?: string; text?: string; buttons?: TemplateButton[];
  /** A carousel's cards: each has its own heading file, text and buttons. */
  cards?: Array<{ components?: TemplateComponent[] }>;
  limited_time_offer?: { text?: string; has_expiration?: boolean };
  add_security_recommendation?: boolean; code_expiration_minutes?: number;
};
/** What a blank holds. No `kind` means text. */
export type FieldKind = "text" | "file" | "location" | "expiry" | "code";
export type MediaKind = "IMAGE" | "VIDEO" | "DOCUMENT";
export type TemplateField = {
  key: string; label: string; kind?: FieldKind;
  /** For a file: what the heading takes. */
  media?: MediaKind;
  /** The most characters Meta takes here (a coupon code, a login code). */
  maxLength?: number;
  /** The card of a carousel this blank is on, counted from 0. */
  card?: number;
};
/** A stored file that fills a heading (private storage; the key never reaches a browser). */
export type FileValue = { storageKey?: string; mimeType: string | null; fileName: string; size: number };
export type LocationValue = { latitude: number; longitude: number; name?: string; address?: string };
/** What fills one blank when a message is made: words, a stored file, or a place. An offer's end is a string (see `parseExpiry`). */
export type TemplateValue = string | FileValue | LocationValue;

export type PreviewMedia = { kind: MediaKind; name: string | null };
export type PreviewLocation = { name: string | null; address: string | null; point: string | null };
export type PreviewCard = { media: PreviewMedia | null; body: string; buttons: string[] };
export type TemplatePreview = {
  header: string | null; body: string; footer: string | null; buttons: string[];
  /** The picture, video or file on top, by its file name when one is chosen. */
  media?: PreviewMedia | null;
  location?: PreviewLocation | null;
  /** A limited-time offer: its line, and when it ends in words (null: no end time). */
  offer?: { text: string; ends: string | null } | null;
  /** A carousel's cards, in order. */
  cards?: PreviewCard[];
};

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
/** Meta refuses a value with line breaks, tabs or long runs of spaces. */
export const MAX_VALUE_LENGTH = 1024;
/** Meta's limits for a coupon code (shorter inside a limited-time offer) and a login code. */
export const CODE_LIMITS = { coupon: 20, offerCoupon: 15, login: 15 } as const;
export const MEDIA_NAMES: Record<MediaKind, string> = { IMAGE: "Picture", VIDEO: "Video", DOCUMENT: "File" };

const upper = (value: unknown) => String(value ?? "").toUpperCase();
const list = (components: TemplateComponent[] | null | undefined): TemplateComponent[] => (Array.isArray(components) ? components.filter((item) => item && typeof item === "object") : []);
const component = (components: TemplateComponent[], type: string) => list(components).find((item) => upper(item?.type) === type);
const names = (text: string | undefined) => [...new Set([...String(text ?? "").matchAll(PLACEHOLDER)].map((match) => match[1]))];
const buttonsOf = (components: TemplateComponent[]): TemplateButton[] => { const found = component(components, "BUTTONS")?.buttons; return Array.isArray(found) ? found : []; };
const cardsOf = (components: TemplateComponent[]) => { const found = component(components, "CAROUSEL")?.cards; return Array.isArray(found) ? found.map((card) => list(card?.components)) : []; };
const isMedia = (format: string): format is MediaKind => format === "IMAGE" || format === "VIDEO" || format === "DOCUMENT";
const blankLabel = (name: string) => (/^\d+$/.test(name) ? `Blank ${name}` : name.replace(/_/g, " "));

/**
 * A login-code (authentication) template, by its parts. Meta writes its text itself; a template made with
 * a "copy code" button is read back with a link button to whatsapp.com/otp, so both are recognised.
 */
export function isLoginCodeTemplate(template: { category?: unknown; components: TemplateComponent[] }): boolean {
  if (upper(template.category) === "AUTHENTICATION") return true;
  const parts = list(template.components);
  return buttonsOf(parts).some((button) => upper(button.type) === "OTP" || /whatsapp\.com\/otp\//i.test(String(button.url ?? "")))
    || parts.some((part) => part.add_security_recommendation !== undefined || part.code_expiration_minutes !== undefined);
}

/** The blanks of a template, in the order a person fills them. `category`: Meta's, when it is known. */
export function templateFields(components: TemplateComponent[], category?: unknown): TemplateField[] {
  const parts = list(components);
  // One blank, however Meta wrote the text: the code goes into the text and into the button.
  if (isLoginCodeTemplate({ category, components: parts })) return [{ key: "code", label: "Login code", kind: "code", maxLength: CODE_LIMITS.login }];
  const fields: TemplateField[] = [];
  const header = component(parts, "HEADER"), format = upper(header?.format);
  if (format === "TEXT") for (const name of names(header?.text)) fields.push({ key: `header.${name}`, label: `Heading: ${name}` });
  if (isMedia(format)) fields.push({ key: "header.media", label: `${MEDIA_NAMES[format]} on top`, kind: "file", media: format });
  if (format === "LOCATION") fields.push({ key: "header.location", label: "Place on top", kind: "location" });
  for (const name of names(component(parts, "BODY")?.text)) fields.push({ key: `body.${name}`, label: blankLabel(name) });
  const offer = component(parts, "LIMITED_TIME_OFFER");
  if (offer?.limited_time_offer?.has_expiration === true) fields.push({ key: "offer.expiry", label: "Offer ends", kind: "expiry" });
  buttonsOf(parts).forEach((button, index) => {
    if (upper(button.type) === "URL" && names(button.url).length) fields.push({ key: `button.${index}`, label: `Link: ${button.text ?? "button"}` });
    if (upper(button.type) === "COPY_CODE") fields.push({ key: `button.${index}`, label: "Coupon code", maxLength: offer ? CODE_LIMITS.offerCoupon : CODE_LIMITS.coupon });
  });
  cardsOf(parts).forEach((card, index) => {
    const title = `Card ${index + 1}`;
    const cardFormat = upper(component(card, "HEADER")?.format);
    if (isMedia(cardFormat)) fields.push({ key: `card.${index}.header.media`, label: `${title}: ${MEDIA_NAMES[cardFormat].toLowerCase()}`, kind: "file", media: cardFormat, card: index });
    for (const name of names(component(card, "BODY")?.text)) fields.push({ key: `card.${index}.body.${name}`, label: `${title}: ${blankLabel(name).toLowerCase()}`, card: index });
    buttonsOf(card).forEach((button, at) => {
      if (upper(button.type) === "URL" && names(button.url).length) fields.push({ key: `card.${index}.button.${at}`, label: `${title} link: ${button.text ?? "button"}`, card: index });
    });
  });
  return fields;
}

const PARTS = new Set(["HEADER", "BODY", "FOOTER", "BUTTONS", "CAROUSEL", "LIMITED_TIME_OFFER"]);
const HEADERS = new Set(["", "TEXT", "IMAGE", "VIDEO", "DOCUMENT", "LOCATION"]);
/** Buttons the CRM can send: the last three need nothing from us, or one value. */
const BUTTONS = new Set(["URL", "QUICK_REPLY", "PHONE_NUMBER", "COPY_CODE", "FLOW", "VOICE_CALL"]);
const CARD_BUTTONS = new Set(["URL", "QUICK_REPLY", "PHONE_NUMBER"]);
const CATALOGUE_BUTTONS = new Set(["CATALOG", "MPM", "SPM"]);

export const CATALOGUE_REASON = "This template shows products from a catalogue connected in Meta. The CRM has no product catalogue, so it can't be sent from here; send it from Meta's own tools.";
export const LOGIN_CODE_REASON = "A login-code template is sent only by an automation that supplies the code, never from a chat or a campaign.";
export const FLOW_DATA_REASON = "This template's form (a WhatsApp Flow) asks a server for its data when it opens. The CRM has no such data to give, so it can't be sent from here.";
/** Said on a template with a form button that can be sent: the CRM sends no data with it. */
export const FLOW_NOTE = "Opens a form (a WhatsApp Flow). The CRM sends it without data, which works when the form's first screen needs none.";

/** Whether the template shows products of a catalogue: a catalogue or product button, or a product on top or on a card. */
export function isCatalogueTemplate(components: TemplateComponent[]): boolean {
  const parts = list(components);
  const product = (items: TemplateComponent[]) => upper(component(items, "HEADER")?.format) === "PRODUCT" || buttonsOf(items).some((button) => CATALOGUE_BUTTONS.has(upper(button.type)));
  return product(parts) || cardsOf(parts).some(product);
}
export const hasFlowButton = (components: TemplateComponent[]) => buttonsOf(list(components)).some((button) => upper(button.type) === "FLOW");

/** Where a template is about to be sent from: a person in a chat, a campaign, or an automation step. */
export type TemplateUse = "chat" | "campaign" | "automation";

/**
 * Why a template can't be sent, or null when it can. A login-code template goes only from an automation
 * (W15); a catalogue or product template never; a part or a button the CRM doesn't know keeps the safe
 * answer: shown, not sendable.
 */
export function templateBlockedReason(template: { status: string; category: string; components: TemplateComponent[] }, use: TemplateUse = "chat"): string | null {
  if (template.status !== "APPROVED") return "Meta hasn't approved this template, or has paused it.";
  const parts = list(template.components);
  if (isCatalogueTemplate(parts)) return CATALOGUE_REASON;
  if (parts.some((item) => !PARTS.has(upper(item.type)))) return "This template has a part the CRM doesn't support yet.";
  const buttons = buttonsOf(parts);
  if (isLoginCodeTemplate(template)) {
    if (use !== "automation") return LOGIN_CODE_REASON;
    // Meta's own layout: its text, perhaps a footer, and one button that carries the code.
    return parts.some((item) => upper(item.type) === "CAROUSEL" || upper(item.type) === "LIMITED_TIME_OFFER" || upper(item.type) === "HEADER") || buttons.length > 1
      || buttons.some((button) => !["OTP", "URL"].includes(upper(button.type))) ? "This login-code template has a part the CRM doesn't support yet." : null;
  }
  const format = upper(component(parts, "HEADER")?.format);
  if (!HEADERS.has(format)) return "This template has a kind of heading the CRM doesn't support yet.";
  if (!component(parts, "BODY")?.text) return "This template has no text.";
  if (buttons.some((button) => !BUTTONS.has(upper(button.type)))) return "This template has a button the CRM doesn't support yet.";
  if (buttons.some((button) => upper(button.type) === "FLOW" && upper(button.flow_action) === "DATA_EXCHANGE")) return FLOW_DATA_REASON;
  const carousel = component(parts, "CAROUSEL");
  if (carousel) {
    const cards = cardsOf(parts);
    if (!cards.length || cards.length > 10) return "This template's cards can't be read.";
    const known = cards.every((card) => card.every((item) => ["HEADER", "BODY", "BUTTONS"].includes(upper(item.type))) && isMedia(upper(component(card, "HEADER")?.format))
      && upper(component(card, "HEADER")?.format) !== "DOCUMENT" && buttonsOf(card).every((button) => CARD_BUTTONS.has(upper(button.type))));
    if (!known) return "This template's cards have a part the CRM doesn't support yet.";
  }
  return null;
}

export function cleanTemplateValue(value: unknown): string {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim().slice(0, MAX_VALUE_LENGTH);
}

// ---- The kinds of value that aren't words -------------------------------------------------------------------

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** A stored file as a blank's value, or null. */
export function fileValue(value: unknown): FileValue | null {
  const item = record(value);
  if (!item || typeof item.fileName !== "string" || !item.fileName) return null;
  return { ...(typeof item.storageKey === "string" && item.storageKey ? { storageKey: item.storageKey } : {}), mimeType: typeof item.mimeType === "string" ? item.mimeType : null, fileName: item.fileName, size: Number(item.size) || 0 };
}

/** A place as a blank's value: an object, or the same as JSON text (how the chat's form sends it). Null when it isn't one. */
export function locationValue(value: unknown): LocationValue | null {
  let item = record(value);
  if (!item && typeof value === "string" && value.trim().startsWith("{")) { try { item = record(JSON.parse(value)); } catch { item = null; } }
  if (!item || item.latitude === "" || item.longitude === "" || item.latitude === null || item.longitude === null) return null;
  const latitude = Number(item.latitude), longitude = Number(item.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const words = (text: unknown) => cleanTemplateValue(text).slice(0, 200);
  return { latitude, longitude, ...(words(item.name) ? { name: words(item.name) } : {}), ...(words(item.address) ? { address: words(item.address) } : {}) };
}

export type Expiry = { after: number } | { at: { year: number; month: number; day: number; hour: number; minute: number } } | { ms: number };
const HOUR = 60 * 60 * 1000;
/** The longest "ends after": 90 days. Meta shows a countdown, so longer makes no sense. */
export const MAX_EXPIRY_MS = 90 * 24 * HOUR;
/**
 * When an offer ends, as it is kept and passed around:
 * "after:48h" or "after:3d" (that long after the message is sent), "at:2027-01-05T18:00" (a date and time in
 * the workspace's time zone), and, once the server has worked it out, "+172800000" (milliseconds after
 * sending) or "1767614400000" (the moment itself).
 */
export function parseExpiry(value: unknown): Expiry | null {
  const text = typeof value === "string" ? value.trim() : "";
  const after = /^after:(\d{1,4})(h|d)$/.exec(text);
  if (after) { const ms = Number(after[1]) * (after[2] === "d" ? 24 * HOUR : HOUR); return ms > 0 && ms <= MAX_EXPIRY_MS ? { after: ms } : null; }
  const at = /^at:(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text);
  if (at) {
    const [year, month, day, hour, minute] = at.slice(1).map(Number);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 ? { at: { year, month, day, hour, minute } } : null;
  }
  if (/^\+\d{1,12}$/.test(text)) return { after: Number(text) };
  if (/^\d{12,14}$/.test(text)) return { ms: Number(text) };
  return null;
}

/** An offer's end in words, for a preview: "48 hours after it is sent", "5 Jan 2027, 18:00". */
export function expiryWords(value: unknown): string | null {
  const found = parseExpiry(value);
  if (!found) return null;
  if ("after" in found) {
    const hours = Math.round(found.after / HOUR);
    return hours % 24 === 0 ? `${hours / 24} day${hours === 24 ? "" : "s"} after it is sent` : `${hours} hour${hours === 1 ? "" : "s"} after it is sent`;
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  if ("at" in found) return `${found.at.day} ${months[found.at.month - 1]} ${found.at.year}, ${String(found.at.hour).padStart(2, "0")}:${String(found.at.minute).padStart(2, "0")}`;
  return new Date(found.ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

/** Whether a blank has something Meta would take: words (not too many), a file, a place, an end time. */
function usable(field: TemplateField, value: unknown): boolean {
  if (field.kind === "file") return typeof value === "string" ? !!value.trim() : !!fileValue(value);
  if (field.kind === "location") return !!locationValue(value);
  if (field.kind === "expiry") return !!parseExpiry(value);
  const text = cleanTemplateValue(typeof value === "object" ? "" : value);
  return !!text && (!field.maxLength || text.length <= field.maxLength);
}

/** The blanks that can't go to Meta as they are: empty, or a code longer than Meta takes. */
export function missingTemplateValues(components: TemplateComponent[], values: Record<string, unknown>, category?: unknown): TemplateField[] {
  return templateFields(components, category).filter((field) => !usable(field, values[field.key]));
}
/** A coupon or login code that is longer than Meta takes. */
export function tooLongTemplateValues(components: TemplateComponent[], values: Record<string, unknown>, category?: unknown): TemplateField[] {
  return templateFields(components, category).filter((field) => !!field.maxLength && typeof values[field.key] === "string" && cleanTemplateValue(values[field.key]).length > field.maxLength);
}

const words = (value: unknown) => cleanTemplateValue(typeof value === "object" ? "" : value);
const buttonLabel = (button: TemplateButton) => String(button.text ?? "").trim() || (upper(button.type) === "COPY_CODE" ? "Copy offer code" : upper(button.type) === "OTP" ? "Copy code" : "");

/**
 * The template as WhatsApp would show it with these values. A file is shown by its name (a value can be
 * the stored file, or just a name for a sample), a place by its name and address.
 */
export function renderTemplate(components: TemplateComponent[], values: Record<string, unknown>, category?: unknown): TemplatePreview {
  const parts = list(components);
  const login = isLoginCodeTemplate({ category, components: parts });
  const fill = (text: string | undefined, prefix: string) => String(text ?? "").replace(PLACEHOLDER, (whole, name) => words(values[login ? "code" : `${prefix}.${name}`]) || whole);
  const media = (items: TemplateComponent[], key: string): PreviewMedia | null => {
    const format = upper(component(items, "HEADER")?.format);
    if (!isMedia(format)) return null;
    const value = values[key];
    return { kind: format, name: fileValue(value)?.fileName ?? (typeof value === "string" && value.trim() ? value.trim() : null) };
  };
  const header = component(parts, "HEADER"), format = upper(header?.format);
  const place = format === "LOCATION" ? locationValue(values["header.location"]) : null;
  const offer = component(parts, "LIMITED_TIME_OFFER");
  const cards = cardsOf(parts);
  return {
    header: format === "TEXT" ? fill(header?.text, "header") : null,
    // Meta writes a login-code template's text; when it isn't in what Meta returns, the usual sentence stands in.
    body: fill(component(parts, "BODY")?.text, "body") || (login ? `${words(values.code) || "{{1}}"} is your verification code.` : ""),
    footer: component(parts, "FOOTER")?.text ?? (login && component(parts, "FOOTER")?.code_expiration_minutes ? `This code expires in ${component(parts, "FOOTER")!.code_expiration_minutes} minutes.` : null),
    buttons: buttonsOf(parts).map(buttonLabel).filter(Boolean),
    ...(isMedia(format) ? { media: media(parts, "header.media") } : {}),
    ...(format === "LOCATION" ? { location: { name: place?.name ?? null, address: place?.address ?? null, point: place ? `${place.latitude}, ${place.longitude}` : null } } : {}),
    ...(offer ? { offer: { text: String(offer.limited_time_offer?.text ?? "").trim() || "Limited-time offer", ends: offer.limited_time_offer?.has_expiration === true ? expiryWords(values["offer.expiry"]) : null } } : {}),
    ...(cards.length ? { cards: cards.map((card, index) => ({ media: media(card, `card.${index}.header.media`), body: fill(component(card, "BODY")?.text, `card.${index}.body`), buttons: buttonsOf(card).map(buttonLabel).filter(Boolean) })) } : {}),
  };
}

// ---- What Meta expects when sending -------------------------------------------------------------------------

/** Stands in for a file's Meta id until the message is sent: the file is given to Meta (or an earlier upload reused) then. */
export const FILE_REF = "crm-file:";

/**
 * The `components` Meta expects when sending. Named blanks carry their name; numbered ones go in order.
 * A file is written as `{ id: "crm-file:<blank>" }` and an offer that ends some time after sending as
 * `expiration_time_ms: "+<milliseconds>"`; `sendComponents` puts the real values in at the moment of sending.
 * A button's `index` is written as Meta's own example for that kind of template writes it: a number where
 * the template has a coupon code or a limited-time offer and on a carousel's cards, text everywhere else.
 */
export function metaTemplateParameters(components: TemplateComponent[], values: Record<string, unknown>, category?: unknown): Array<Record<string, unknown>> {
  const parts = list(components);
  const text = (value: unknown) => ({ type: "text", text: words(value) });
  if (isLoginCodeTemplate({ category, components: parts })) {
    // The code goes into Meta's text and into its button (read back as a link button, whatever it was made as).
    const out: Array<Record<string, unknown>> = [{ type: "body", parameters: [text(values.code)] }];
    if (buttonsOf(parts).length) out.push({ type: "button", sub_type: "url", index: "0", parameters: [text(values.code)] });
    return out;
  }
  const parameters = (source: string | undefined, prefix: string) => {
    const found = names(source);
    const ordered = found.every((name) => /^\d+$/.test(name)) ? [...found].sort((a, b) => Number(a) - Number(b)) : found;
    return ordered.map((name) => ({ type: "text", ...(/^\d+$/.test(name) ? {} : { parameter_name: name }), text: words(values[`${prefix}.${name}`]) }));
  };
  const file = (format: MediaKind, key: string) => {
    const kind = format.toLowerCase();
    const name = fileValue(values[key])?.fileName;
    return { type: kind, [kind]: { id: `${FILE_REF}${key}`, ...(format === "DOCUMENT" && name ? { filename: name } : {}) } };
  };
  const buttons = (items: TemplateButton[], prefix: string, numeric: boolean) => items.flatMap((button, index): Array<Record<string, unknown>> => {
    const type = upper(button.type), at = numeric ? index : String(index);
    if (type === "URL" && names(button.url).length) return [{ type: "button", sub_type: "url", index: at, parameters: [text(values[`${prefix}button.${index}`])] }];
    if (type === "COPY_CODE") return [{ type: "button", sub_type: "copy_code", index: at, parameters: [{ type: "coupon_code", coupon_code: words(values[`${prefix}button.${index}`]) }] }];
    // No data of ours: the token is Meta's own default, written out because its example always sends the button.
    if (type === "FLOW") return [{ type: "button", sub_type: "flow", index: at, parameters: [{ type: "action", action: { flow_token: "unused" } }] }];
    return [];
  });
  const out: Array<Record<string, unknown>> = [];
  const header = component(parts, "HEADER"), format = upper(header?.format);
  const headerParameters = format === "TEXT" ? parameters(header?.text, "header") : [];
  if (headerParameters.length) out.push({ type: "header", parameters: headerParameters });
  if (isMedia(format)) out.push({ type: "header", parameters: [file(format, "header.media")] });
  if (format === "LOCATION") {
    const place = locationValue(values["header.location"]);
    out.push({ type: "header", parameters: [{ type: "location", location: { latitude: String(place?.latitude ?? ""), longitude: String(place?.longitude ?? ""), ...(place?.name ? { name: place.name } : {}), ...(place?.address ? { address: place.address } : {}) } }] });
  }
  const body = parameters(component(parts, "BODY")?.text, "body");
  if (body.length) out.push({ type: "body", parameters: body });
  const offer = component(parts, "LIMITED_TIME_OFFER");
  if (offer?.limited_time_offer?.has_expiration === true) {
    const ends = parseExpiry(values["offer.expiry"]);
    out.push({ type: "limited_time_offer", parameters: [{ type: "limited_time_offer", limited_time_offer: { expiration_time_ms: ends && "ms" in ends ? ends.ms : ends && "after" in ends ? `+${ends.after}` : null } }] });
  }
  const all = buttonsOf(parts);
  out.push(...buttons(all, "", !!offer || all.some((button) => upper(button.type) === "COPY_CODE")));
  const cards = cardsOf(parts);
  if (cards.length) {
    out.push({ type: "carousel", cards: cards.map((card, index) => {
      const cardFormat = upper(component(card, "HEADER")?.format);
      const cardBody = parameters(component(card, "BODY")?.text, `card.${index}.body`);
      return { card_index: index, components: [
        ...(isMedia(cardFormat) ? [{ type: "header", parameters: [file(cardFormat, `card.${index}.header.media`)] }] : []),
        ...(cardBody.length ? [{ type: "body", parameters: cardBody }] : []),
        ...buttons(buttonsOf(card), `card.${index}.`, true),
      ] };
    }) });
  }
  return out;
}

/** The blanks whose file a stored message still has to give to Meta: every "crm-file:<blank>" in its components. */
export function fileRefs(components: unknown): string[] {
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === "string") { if (value.startsWith(FILE_REF)) found.add(value.slice(FILE_REF.length)); return; }
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(components);
  return [...found];
}

/**
 * A stored message's components as they go to Meta now: each file by the id Meta gave it, and an offer's
 * end as a moment (`now` plus the stored wait). Null when a file has no id, or the offer has no end.
 */
export function sendComponents(components: unknown, mediaIds: Record<string, string>, now: number): unknown[] | null {
  let complete = true;
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "string" && value.startsWith(FILE_REF)) { const id = mediaIds[value.slice(FILE_REF.length)]; if (!id) complete = false; return id ?? value; }
    if (key === "expiration_time_ms") {
      if (typeof value === "string" && /^\+\d+$/.test(value)) return now + Number(value);
      if (typeof value !== "number" || !Number.isFinite(value)) complete = false;
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item, name)]));
    return value;
  };
  const out = walk(Array.isArray(components) ? components : []) as unknown[];
  return complete ? out : null;
}

/** The moment an offer in these components ends when sent at `now`; null when it has none. */
export function offerEndsAt(components: unknown, now: number): number | null {
  let ends: number | null = null;
  const walk = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== "object") return;
    for (const [name, item] of Object.entries(value)) {
      if (name === "expiration_time_ms") ends = typeof item === "number" ? item : typeof item === "string" && /^\+\d+$/.test(item) ? now + Number(item) : ends;
      else walk(item);
    }
  };
  walk(components);
  return ends;
}

// ---- What a sent message keeps to be shown again (the chat's bubble, the lead's Activity entry) -------------------

/** A template message as the chat shows it. `key`: the blank a file belongs to, for the address it is read from. */
export type ShownTemplate = {
  name: string | null; buttons: string[];
  media?: (PreviewMedia & { key: string; type: string | null; size: number | null }) | null;
  location?: PreviewLocation | null;
  /** `ends`: in words, for an offer that ends some time after sending; `endsAt`: the moment, for one with a date and time. */
  offer?: { text: string; ends: string | null; endsAt?: string | null } | null;
  cards?: Array<{ media: (PreviewMedia & { key: string; type: string | null; size: number | null }) | null; body: string; buttons: string[] }>;
  /** A login code went out: the chat says so and never shows the code. */
  loginCode?: boolean;
};
export const LOGIN_CODE_SENT = "Login code sent";

/**
 * What a message's snapshot shows, read tolerantly (older messages have only a name and buttons). Nothing
 * that isn't for the browser passes: no storage key, no sealed part. `mask`: applied to a card's words, as
 * the chat does with the message text for someone who may not see a number or a name.
 */
export function shownTemplate(snapshot: unknown, mask: (text: string) => string = (text) => text): ShownTemplate | null {
  const item = record(snapshot);
  if (!item) return null;
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  const shown = record(item.shown) ?? {};
  const media = (value: unknown, key: string) => {
    const found = record(value);
    const kind = upper(found?.kind);
    return found && isMedia(kind) ? { kind, name: typeof found.name === "string" ? found.name : null, key, type: typeof found.type === "string" ? found.type : null, size: Number(found.size) || null } : null;
  };
  const place = record(shown.location), offer = record(shown.offer);
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  return {
    name: text(item.name), buttons: strings(item.buttons),
    ...(shown.media ? { media: media(shown.media, "header.media") } : {}),
    ...(place ? { location: { name: text(place.name), address: text(place.address), point: text(place.point) } } : {}),
    ...(offer ? { offer: { text: text(offer.text) ?? "Limited-time offer", ends: text(offer.ends), endsAt: text(offer.endsAt) } } : {}),
    ...(Array.isArray(shown.cards) ? { cards: shown.cards.map((card, index) => { const found = record(card) ?? {}; return { media: media(found.media, `card.${index}.header.media`), body: mask(typeof found.body === "string" ? found.body : ""), buttons: strings(found.buttons) }; }) } : {}),
    ...(shown.loginCode === true ? { loginCode: true } : {}),
  };
}

// ---- Writing a template in the CRM (owner, 23 Dec 2026: templates can be written here as well as in Meta) ----
// A text heading, the message, a footer and up to three buttons; since 26 Dec 2026 (owner) the heading can
// also be a picture, a video or a file, which Meta reviews with a sample file (`headerMedia`, `sample`). A
// place on top, coupons, offers, forms, cards and login codes still need Meta's own tool and sync in.

export type TemplateDraftButton = { type: "QUICK_REPLY"; text: string } | { type: "URL"; text: string; url: string } | { type: "PHONE_NUMBER"; text: string; phone: string };
export type TemplateDraft = {
  name: string; language: string; category: "MARKETING" | "UTILITY";
  header?: string; body: string; footer?: string; buttons?: TemplateDraftButton[];
  /** A picture, video or file on top instead of a text heading; `header` is then not used. */
  headerMedia?: MediaKind;
  /** The sample file chosen for that heading, by its name and size: Meta reviews the template with it. */
  sample?: { name: string; size: number } | null;
  /** An example for each blank ("header.1", "body.2"): Meta reviews the template with them filled in. */
  examples?: Record<string, string>;
};
export const TEMPLATE_LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: "en", label: "English" }, { code: "en_US", label: "English (US)" }, { code: "en_GB", label: "English (UK)" }, { code: "hi", label: "Hindi" },
  { code: "kn", label: "Kannada" }, { code: "ta", label: "Tamil" }, { code: "te", label: "Telugu" }, { code: "ml", label: "Malayalam" },
  { code: "mr", label: "Marathi" }, { code: "bn", label: "Bengali" }, { code: "gu", label: "Gujarati" }, { code: "pa", label: "Punjabi" }, { code: "ur", label: "Urdu" },
];
export const TEMPLATE_LIMITS = { name: 512, header: 60, body: 1024, footer: 60, buttonText: 25, buttons: 3, example: 200 } as const;

/** "Fee reminder (Aug)" becomes "fee_reminder_aug": Meta allows small letters, numbers and _ only. */
export const templateNameFrom = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, TEMPLATE_LIMITS.name);

const tidy = (value: string | undefined) => String(value ?? "").trim();
const draftButtons = (draft: TemplateDraft) => (draft.buttons ?? []).filter((button) => tidy(button.text));

/** The template as the CRM stores and previews it. */
export function draftComponents(draft: TemplateDraft): TemplateComponent[] {
  const parts: TemplateComponent[] = [];
  if (draft.headerMedia) parts.push({ type: "HEADER", format: draft.headerMedia });
  else if (tidy(draft.header)) parts.push({ type: "HEADER", format: "TEXT", text: tidy(draft.header) });
  parts.push({ type: "BODY", text: tidy(draft.body) });
  if (tidy(draft.footer)) parts.push({ type: "FOOTER", text: tidy(draft.footer) });
  const buttons = draftButtons(draft);
  if (buttons.length) parts.push({ type: "BUTTONS", buttons: buttons.map((button) => button.type === "URL" ? { type: "URL", text: tidy(button.text), url: tidy(button.url) } : button.type === "PHONE_NUMBER" ? { type: "PHONE_NUMBER", text: tidy(button.text), phone_number: tidy(button.phone) } : { type: "QUICK_REPLY", text: tidy(button.text) }) });
  return parts;
}

/** What is wrong with a draft, in the words shown under the form. Empty when it can be sent to Meta. */
export function draftProblems(draft: TemplateDraft): string[] {
  const problems: string[] = [];
  const header = draft.headerMedia ? "" : tidy(draft.header), body = tidy(draft.body), footer = tidy(draft.footer);
  if (!/^[a-z0-9_]{1,512}$/.test(draft.name)) problems.push("Give the template a name with small letters, numbers and _ only.");
  if (!TEMPLATE_LANGUAGES.some((language) => language.code === draft.language)) problems.push("Choose a language.");
  if (!body) problems.push("Write the message.");
  if (body.length > TEMPLATE_LIMITS.body) problems.push(`The message can have up to ${TEMPLATE_LIMITS.body.toLocaleString()} characters.`);
  const blanks = names(body);
  if (blanks.some((name) => !/^\d+$/.test(name)) || blanks.map(Number).sort((a, b) => a - b).some((number, index) => number !== index + 1)) problems.push("Number the blanks in the message 1, 2, 3 without gaps.");
  if (/^\{\{[^}]*\}\}/.test(body) || /\{\{[^}]*\}\}$/.test(body)) problems.push("The message can't start or end with a blank. Add a word before or after it.");
  if (/\}\}\s*\{\{/.test(body)) problems.push("Put some words between two blanks.");
  if (header.length > TEMPLATE_LIMITS.header) problems.push(`The heading can have up to ${TEMPLATE_LIMITS.header} characters.`);
  const headerBlanks = names(header);
  if (headerBlanks.length > 1 || (headerBlanks.length === 1 && headerBlanks[0] !== "1")) problems.push("The heading can have one blank, written {{1}}.");
  // A picture, video or file on top: its example is the sample file.
  const sampleProblem = draft.headerMedia ? sampleFileProblem(draft.headerMedia, draft.sample) : null;
  if (sampleProblem) problems.push(sampleProblem);
  if (footer.length > TEMPLATE_LIMITS.footer) problems.push(`The footer can have up to ${TEMPLATE_LIMITS.footer} characters.`);
  if (names(footer).length) problems.push("The footer can't have a blank.");
  const buttons = draftButtons(draft);
  if (buttons.length > TEMPLATE_LIMITS.buttons) problems.push(`A template can have up to ${TEMPLATE_LIMITS.buttons} buttons.`);
  for (const button of buttons) {
    if (tidy(button.text).length > TEMPLATE_LIMITS.buttonText) problems.push(`"${tidy(button.text)}": a button can have up to ${TEMPLATE_LIMITS.buttonText} characters.`);
    if (button.type === "URL" && !/^https:\/\/[^\s{}]+$/.test(tidy(button.url))) problems.push(`"${tidy(button.text)}": the link must start with https:// and can't have a blank.`);
    if (button.type === "PHONE_NUMBER" && !/^\+[1-9]\d{6,14}$/.test(tidy(button.phone).replace(/[\s-]/g, ""))) problems.push(`"${tidy(button.text)}": write the phone number with its country code, such as +919876543210.`);
  }
  for (const field of templateFields(draftComponents(draft))) {
    if (field.kind === "file") continue;
    const example = tidy(draft.examples?.[field.key]);
    if (!example) problems.push(`Give an example for ${field.label.toLowerCase()}: Meta reviews the template with it.`);
    else if (example.length > TEMPLATE_LIMITS.example) problems.push(`The example for ${field.label.toLowerCase()} is too long.`);
  }
  return [...new Set(problems)];
}

/**
 * What Meta's "create template" call expects, with the examples in place. `sampleHandle`: for a picture,
 * video or file on top, the handle Meta's upload gave the sample file (`metaUploadSample`).
 */
export function metaTemplateRequest(draft: TemplateDraft, sampleHandle?: string): Record<string, unknown> {
  const example = (key: string) => cleanTemplateValue(draft.examples?.[key]);
  const components = draftComponents(draft).map((part): Record<string, unknown> => {
    if (part.type === "HEADER" && part.format !== "TEXT") return { ...part, ...(sampleHandle ? { example: { header_handle: [sampleHandle] } } : {}) };
    if (part.type === "HEADER") { const blanks = names(part.text); return blanks.length ? { ...part, example: { header_text: blanks.map((name) => example(`header.${name}`)) } } : { ...part }; }
    if (part.type === "BODY") { const blanks = names(part.text).sort((a, b) => Number(a) - Number(b)); return blanks.length ? { ...part, example: { body_text: [blanks.map((name) => example(`body.${name}`))] } } : { ...part }; }
    if (part.type === "BUTTONS") return { type: "BUTTONS", buttons: (part.buttons ?? []).map((button) => (button.type === "PHONE_NUMBER" ? { ...button, phone_number: String(button.phone_number ?? "").replace(/[\s-]/g, "") } : button)) };
    return { ...part };
  });
  return { name: draft.name, language: draft.language, category: draft.category, components };
}
