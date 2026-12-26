// A sent template message as one person may read it (owner, 26 Dec 2026, answer "C"): a blank that was
// filled from a field hidden from that person is drawn as the placeholder the template form uses, everything
// else as it was sent. The customer got the real value; the stored message is never changed.
// Browser-safe: only the rules. Who may see which field is decided on the server, by the functions the rest
// of the CRM enforces field permissions with (src/lib/server/whatsapp/shown-message.ts).
import { MASKED_VALUE } from "@/lib/whatsapp/blanks";

/**
 * The text of a template message with a mark where each blank's value goes, kept with the message
 * (`templateSnapshot.frame`). The stored `body` is the finished text, and a value can be the same as other
 * words in it, so the text alone doesn't say which part came from a blank. `cards`: each card's text.
 */
export type MessageFrame = { text: string; cards?: string[] };

// Two characters from Unicode's private-use area: no template and no field value is written with them.
const OPEN = "\uE000", CLOSE = "\uE001";
const MARK = /\uE000([A-Za-z0-9_.]{1,160})\uE001/g;
/** Stands in for the value of one blank ("body.1", "card.0.body.2") in a frame. */
export const frameMark = (blank: string) => `${OPEN}${blank}${CLOSE}`;
/** Text that already holds one of the two mark characters can't be framed: it would be read as a blank. */
export const hasFrameMark = (text: string) => text.includes(OPEN) || text.includes(CLOSE);
/** The framed text with each blank's value put in. */
export const fillFrame = (frame: string, value: (blank: string) => string) => frame.replace(MARK, (_whole, blank: string) => value(blank));
/** The longest text a message keeps (as `templateMessageParts` cuts it). */
export const MESSAGE_TEXT_LIMIT = 8192;

/** Shown under a message that has a hidden part: once, however many blanks are hidden. */
export const HIDDEN_PART_NOTE = "Part of this message is hidden from you.";

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const strings = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(record(value) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

/** The frame a message keeps, or null (a message from before frames were kept, a login code). */
export function messageFrame(snapshot: unknown): MessageFrame | null {
  const frame = record(record(snapshot)?.frame);
  if (!frame || typeof frame.text !== "string") return null;
  return { text: frame.text, ...(Array.isArray(frame.cards) ? { cards: frame.cards.map((card) => (typeof card === "string" ? card : "")) } : {}) };
}

/**
 * Where each blank's value came from, as it counts for "may this person see it": the stored source, except
 * that "the sender" of a message nobody typed is the lead's owner. A campaign, an automation and a
 * campaign's test send fill "sender.<field>" from the lead's owner (`systemFilled`), so it is hidden with the
 * owner; in a person's own message the sender is that person, whose name the chat shows to everyone.
 * Empty for a message from before sources were kept: such a message is shown as it always was.
 */
export function blankSources(snapshot: unknown, systemFilled: boolean): Record<string, string> {
  const sources = strings(record(snapshot)?.sources);
  return Object.fromEntries(Object.entries(sources).filter(([, source]) => !!source).map(([blank, source]) => [blank, systemFilled && source.startsWith("sender.") ? `owner.${source.slice("sender.".length)}` : source]));
}

/** The blanks whose source is one of the hidden ones. */
export function hiddenBlanksOf(sources: Record<string, string>, hidden: ReadonlySet<string>): Set<string> {
  return new Set(Object.entries(sources).filter(([, source]) => hidden.has(source)).map(([blank]) => blank));
}

export type ViewedMessage = {
  /** The text for this person. */
  body: string | null;
  /** The snapshot for this person: what it shows (cards, a heading's file or place) without the hidden parts. Never for storing. */
  snapshot: unknown;
  /** Something this person would otherwise have read was replaced or left out. */
  hiddenPart: boolean;
};

/**
 * A stored template message for a person who may not see the values of `hiddenBlanks`.
 * - With a frame: each hidden blank in the text and in a card's text is the placeholder; a heading's file or
 *   place and an offer's end that came from a hidden blank are left out. A hidden blank that shows nowhere
 *   (a link's ending, a coupon code) changes nothing.
 * - Without a frame (a message stored between 26 Dec 2026's two builds, never released): the whole text is
 *   the placeholder, because nothing says where the hidden value sits.
 * - A login-code message shows no value at all, so it is left as it is.
 * No hidden blank: the message exactly as stored.
 */
export function messageForViewer(body: string | null, snapshot: unknown, hiddenBlanks: ReadonlySet<string>): ViewedMessage {
  const item = record(snapshot);
  const shown = record(item?.shown);
  if (!item || !hiddenBlanks.size || shown?.loginCode === true) return { body, snapshot, hiddenPart: false };
  const values = strings(item.values);
  const frame = messageFrame(item);
  let hiddenPart = false;
  const fill = (text: string) => fillFrame(text, (blank) => {
    if (!hiddenBlanks.has(blank)) return values[blank] ?? "";
    hiddenPart = true;
    return MASKED_VALUE;
  });
  const without = <T>(blank: string, value: T): T | null => {
    if (!hiddenBlanks.has(blank) || value === null || value === undefined) return value;
    hiddenPart = true;
    return null;
  };
  const cards = Array.isArray(shown?.cards) ? shown.cards.map((card, index) => {
    const found = record(card) ?? {};
    const text = frame?.cards?.[index];
    if (typeof text !== "string" && typeof found.body === "string" && found.body) hiddenPart = true;
    return { ...found, media: without(`card.${index}.header.media`, found.media ?? null), body: typeof text === "string" ? fill(text) : found.body ? MASKED_VALUE : "" };
  }) : null;
  const offer = record(shown?.offer);
  const nextShown = shown ? {
    ...shown,
    ...("media" in shown ? { media: without("header.media", shown.media) } : {}),
    ...("location" in shown ? { location: without("header.location", shown.location) } : {}),
    ...(offer && hiddenBlanks.has("offer.expiry") && (offer.ends || offer.endsAt) ? { offer: { ...offer, ends: without("offer.expiry", offer.ends ?? null), endsAt: without("offer.expiry", offer.endsAt ?? null) } } : {}),
    ...(cards ? { cards } : {}),
  } : null;
  let text = body;
  if (frame) text = fill(frame.text).slice(0, MESSAGE_TEXT_LIMIT);
  else if (body) { text = MASKED_VALUE; hiddenPart = true; }
  return { body: text, snapshot: { ...item, ...(nextShown ? { shown: nextShown } : {}) }, hiddenPart };
}

/**
 * The values of a message that isn't sent yet (a campaign's preview), for a person who may not see
 * `hiddenBlanks`: those blanks hold the placeholder, so the usual preview can be drawn from the result.
 */
export function valuesForViewer<T>(values: Record<string, T>, hiddenBlanks: ReadonlySet<string>): { values: Record<string, T | string>; hiddenPart: boolean } {
  const masked = Object.keys(values).filter((blank) => hiddenBlanks.has(blank));
  return { values: { ...values, ...Object.fromEntries(masked.map((blank) => [blank, MASKED_VALUE])) }, hiddenPart: masked.length > 0 };
}
