import { readPrivateFile } from "@/lib/storage/file-storage";
import { inWorkspace, WhatsAppError } from "@/lib/server/whatsapp/access";
import type { StoredFile } from "@/lib/server/whatsapp/files";
import { openLoginCode, sealLoginCode } from "@/lib/server/whatsapp/login-code";
import { metaSendMessage, metaUpload, type MetaCredentials, type SendOutcome } from "@/lib/server/whatsapp/meta-client";
import { filesToSend, forgetUploads, rememberUpload, type FileToSend } from "@/lib/server/whatsapp/template-files";
import { blankSettings } from "@/lib/whatsapp/blanks";
import { frameMark, hasFrameMark, MESSAGE_TEXT_LIMIT, type MessageFrame } from "@/lib/whatsapp/hidden-merge";
import type { SendErrorCode } from "@/lib/whatsapp/rules";
import {
  cleanTemplateValue, expiryWords, fileValue, isLoginCodeTemplate, locationValue, LOGIN_CODE_SENT, metaTemplateParameters, missingTemplateValues, offerEndsAt, parseExpiry, renderTemplate, sendComponents,
  templateFields, tooLongTemplateValues, type PreviewMedia, type TemplateComponent, type TemplateField, type TemplateValue,
} from "@/lib/whatsapp/templates";

// A template message of any type (W15): what is kept when it is stored, and what goes to Meta when it is sent.
//
// What a message's snapshot ("WhatsAppMessage"."templateSnapshot") holds:
//   name, language, category   the template, as it was
//   buttons                    the labels of its buttons
//   components                 what Meta is to get. A file is written "crm-file:<blank>" and an offer that ends
//                              some time after sending "+<milliseconds>"; both get their real value when the
//                              message is sent. Empty for a login code (see `sealed`).
//   values                     what each blank was sent with, by blank: the words; a file by its name; a place as
//                              "name · address · latitude, longitude"; an offer's end. Never a login code.
//   sources                    where each blank's value came from, by blank: the blank's source ("lead.name",
//                              "opportunity.amount", "owner.phone", "sender.name", "workspace.name", "text", "file",
//                              "location", "after", "at"), "typed" for what the person sending wrote, "upload" for a
//                              file they chose. "" when it isn't known (a message made before this was kept).
//   frame                      the message's text with a mark in place of each blank's value (and each card's
//                              text the same way), so the text can be drawn for someone who may not see the field
//                              a blank was filled from (src/lib/whatsapp/hidden-merge.ts). Not kept for a login code.
//   files                      the stored file of each file blank, by blank: storageKey, mimeType, fileName, size,
//                              and `shared` (the template's default file, as opposed to one the sender chose).
//                              Never sent to a browser.
//   shown                      what the chat draws besides the text: media, location, offer, cards, loginCode.
//   sealed                     a login code's components, sealed with the workspace's key for this one message and
//                              removed as soon as the message is sent or has failed.
//   campaign, opportunityId    as before (messages.ts).

type SnapshotFile = StoredFile & { shared: boolean };
export type TemplateSnapshot = {
  name: string; language: string; category?: string; buttons?: string[]; components: unknown[]; values?: Record<string, string>; sources?: Record<string, string>;
  files?: Record<string, SnapshotFile>; shown?: Record<string, unknown>; sealed?: unknown; campaign?: { id?: string } | null; opportunityId?: string; frame?: MessageFrame;
};
type SendableTemplate = { name: string; language: string; category: string; components: TemplateComponent[]; variables?: unknown };

function sentAs(field: TemplateField, value: TemplateValue | undefined): string {
  if (field.kind === "file") return fileValue(value)?.fileName ?? "";
  if (field.kind === "location") { const place = locationValue(value); return place ? [place.name, place.address, `${place.latitude}, ${place.longitude}`].filter(Boolean).join(" · ") : ""; }
  return typeof value === "string" ? (field.kind === "expiry" ? value : cleanTemplateValue(value)) : "";
}

/**
 * The text and the snapshot a template message is stored with. Refuses a blank without a value
 * (`FIELDS_REQUIRED`) and a coupon or login code longer than Meta takes (`VALUE_TOO_LONG`).
 * `sources`: where each value came from (see the list above).
 */
export function templateMessageParts(tenantId: string, messageId: string, template: SendableTemplate, values: Record<string, TemplateValue>, sources: Record<string, string> = {}): { body: string; snapshot: TemplateSnapshot } {
  const { components, category } = template;
  if (tooLongTemplateValues(components, values, category).length) throw new WhatsAppError("VALUE_TOO_LONG");
  if (missingTemplateValues(components, values, category).length) throw new WhatsAppError("FIELDS_REQUIRED");
  const fields = templateFields(components, category);
  const login = isLoginCodeTemplate(template);
  const defaults = blankSettings(template.variables);
  const files: Record<string, SnapshotFile> = {};
  for (const field of fields) {
    if (field.kind !== "file") continue;
    const file = fileValue(values[field.key]);
    if (!file?.storageKey) throw new WhatsAppError("FIELDS_REQUIRED");
    files[field.key] = { storageKey: file.storageKey, mimeType: file.mimeType, fileName: file.fileName, size: file.size, shared: defaults[field.key]?.file?.storageKey === file.storageKey };
  }
  const parameters = metaTemplateParameters(components, values, category);
  // A login code is in neither the text nor the snapshot: only sealed, for the moment of sending.
  const text = renderTemplate(components, login ? {} : values, category);
  // The same text with a mark where each blank's words go: which part of the text came from which blank.
  // (A template written with the mark's own characters keeps no frame; nobody writes one.)
  const marks = Object.fromEntries(fields.filter((field) => (field.kind ?? "text") === "text").map((field) => [field.key, frameMark(field.key)]));
  const framed = login || hasFrameMark(JSON.stringify(components)) ? null : renderTemplate(components, { ...values, ...marks }, category);
  const frame: MessageFrame | null = framed ? { text: [framed.header, framed.body, framed.footer].filter(Boolean).join("\n\n"), ...(framed.cards ? { cards: framed.cards.map((card) => card.body) } : {}) } : null;
  const media = (key: string, found: PreviewMedia | null | undefined) => (found ? { kind: found.kind, name: found.name, type: files[key]?.mimeType ?? null, size: files[key]?.size ?? null } : null);
  const ends = parseExpiry(values["offer.expiry"]);
  const shown: Record<string, unknown> = login ? { loginCode: true } : {
    ...(text.media ? { media: media("header.media", text.media) } : {}),
    ...(text.location ? { location: text.location } : {}),
    ...(text.offer ? { offer: { text: text.offer.text, ends: ends && "after" in ends ? text.offer.ends : null, endsAt: ends && "ms" in ends ? new Date(ends.ms).toISOString() : null } } : {}),
    ...(text.cards ? { cards: text.cards.map((card, index) => ({ media: media(`card.${index}.header.media`, card.media), body: card.body, buttons: card.buttons })) } : {}),
  };
  return {
    body: login ? LOGIN_CODE_SENT : [text.header, text.body, text.footer].filter(Boolean).join("\n\n").slice(0, MESSAGE_TEXT_LIMIT),
    snapshot: {
      name: template.name, language: template.language, category: template.category, buttons: text.buttons,
      components: login ? [] : parameters, ...(login ? { sealed: sealLoginCode(tenantId, messageId, parameters) } : {}),
      values: Object.fromEntries(fields.filter((field) => field.kind !== "code").map((field) => [field.key, sentAs(field, values[field.key])])),
      sources: Object.fromEntries(fields.map((field) => [field.key, sources[field.key] ?? ""])),
      ...(frame ? { frame } : {}),
      ...(Object.keys(shown).length ? { shown } : {}), ...(Object.keys(files).length ? { files } : {}),
    },
  };
}

/**
 * A campaign's message that waited (a pause, Meta's limit, the pace) follows the template as it is when it
 * goes: a heading's default file that was replaced, and an offer's end that was moved. Without this, Resume
 * after "Set a later end" closed the waiting messages as over, and a wrong picture still went out. Only what
 * is the same for every lead: the words filled in for this lead stay as they were checked. `end`: the offer's
 * end from the settings now ("+<ms>", a moment, or "" when it has passed). Null when nothing changed.
 */
export function withCurrentDefaults(snapshot: TemplateSnapshot, variables: unknown, end: string | null): TemplateSnapshot | null {
  const settings = blankSettings(variables), sources = snapshot.sources ?? {};
  const files = { ...(snapshot.files ?? {}) }, values = { ...(snapshot.values ?? {}) };
  const shown = structuredClone(snapshot.shown ?? {}) as { media?: Record<string, unknown> | null; offer?: Record<string, unknown>; cards?: Array<{ media?: Record<string, unknown> | null }> };
  const renamed = new Map<string, string>();
  for (const [key, held] of Object.entries(files)) {
    const now = settings[key]?.file;
    if (sources[key] !== "file" || !held?.shared || !now?.storageKey || now.storageKey === held.storageKey) continue;
    files[key] = { storageKey: now.storageKey, mimeType: now.mimeType, fileName: now.fileName, size: now.size, shared: true };
    values[key] = now.fileName;
    renamed.set(`crm-file:${key}`, now.fileName);
    const card = /^card\.(\d+)\./.exec(key);
    const drawn = card ? shown.cards?.[Number(card[1])]?.media : shown.media;
    if (drawn) Object.assign(drawn, { name: now.fileName, type: now.mimeType, size: now.size });
  }
  const expiry = "offer.expiry";
  const moved = (sources[expiry] === "at" || sources[expiry] === "after") && !!end && end !== values[expiry] ? end : null;
  if (moved) {
    values[expiry] = moved;
    const ends = parseExpiry(moved);
    if (shown.offer && ends) Object.assign(shown.offer, { ends: "after" in ends ? expiryWords(moved) : null, endsAt: "ms" in ends ? new Date(ends.ms).toISOString() : null });
  }
  if (!renamed.size && !moved) return null;
  const walk = (value: unknown, name?: string): unknown => {
    if (name === "expiration_time_ms" && moved) return moved.startsWith("+") ? moved : Number(moved);
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (!value || typeof value !== "object") return value;
    const item = Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner, key)])) as Record<string, unknown>;
    const file = typeof item.id === "string" ? renamed.get(item.id) : undefined;
    return file !== undefined && "filename" in item ? { ...item, filename: file } : item;
  };
  return { ...snapshot, components: walk(snapshot.components ?? []) as unknown[], values, files, shown: shown as Record<string, unknown> };
}

/** What a queued template message sends: its components (a login code's opened again) and the files Meta has to get first. */
export type TemplateToSend = { components: unknown[]; files: FileToSend[]; templateId: string | null; numberId: string };
/** An offer that ends within this time isn't sent: it would be over when it arrives. */
const OFFER_MARGIN_MS = 30_000;

/**
 * Read when a message is claimed for sending. `variables`: the template's settings now (they hold the ids
 * Meta gave its default files). A reason instead when it can't go: a login code that can't be opened, a
 * file the message no longer holds, an offer whose end has passed.
 */
export function templateToSend(tenantId: string, message: { id: string; templateId: string | null; templateSnapshot: TemplateSnapshot | null }, variables: unknown, numberId: string, now: number = Date.now()): TemplateToSend | SendErrorCode {
  const snapshot = message.templateSnapshot;
  if (!snapshot) return "TEMPLATE_UNAVAILABLE";
  const components = snapshot.sealed ? openLoginCode(tenantId, message.id, snapshot.sealed) : Array.isArray(snapshot.components) ? snapshot.components : [];
  if (!components) return "TEMPLATE_VALUES";
  const files = filesToSend({ components, files: snapshot.files }, variables, numberId, now);
  if (!files) return "FILE_REFUSED";
  const ends = offerEndsAt(components, now);
  if (ends !== null && ends <= now + OFFER_MARGIN_MS) return "OFFER_ENDED";
  return { components, files, templateId: message.templateId, numberId };
}

/**
 * Sends a template message: gives Meta each file it doesn't have yet (an id from an earlier upload is used
 * again), then the message. When Meta itself refuses a message that used an earlier id, the id is forgotten
 * and the message is sent once more with the file uploaded again. Only after a refusal that is certain: an
 * answer from something in between, or without Meta's own code, could come after Meta took the message, and
 * the customer would get it twice.
 */
export async function deliverTemplate(credentials: MetaCredentials, tenantId: string, phoneNumberId: string, payload: Record<string, unknown>, toSend: TemplateToSend): Promise<SendOutcome> {
  const attempt = async (files: FileToSend[]): Promise<SendOutcome> => {
    const ids: Record<string, string> = {};
    for (const item of files) {
      if (item.mediaId) { ids[item.key] = item.mediaId; continue; }
      const bytes = await readPrivateFile(item.file.storageKey).catch(() => null);
      if (!bytes || !item.file.mimeType) return { kind: "REFUSED", code: "FILE_REFUSED" };
      const uploaded = await metaUpload(credentials, phoneNumberId, { bytes, mimeType: item.file.mimeType, fileName: item.file.fileName });
      if ("kind" in uploaded) return uploaded;
      ids[item.key] = uploaded.mediaId;
      // Kept for the next message. Not keeping it costs one more upload, never a message.
      if (item.shared && toSend.templateId) await rememberUpload(tenantId, toSend.templateId, item.key, toSend.numberId, item.file, uploaded.mediaId).catch(() => undefined);
    }
    const components = sendComponents(toSend.components, ids, Date.now());
    if (!components) return { kind: "REFUSED", code: "TEMPLATE_VALUES" };
    return metaSendMessage(credentials, phoneNumberId, { ...payload, template: { ...(payload.template as Record<string, unknown>), components } });
  };
  const first = await attempt(toSend.files);
  const reused = toSend.files.filter((item) => item.mediaId);
  if (first.kind !== "REFUSED" || !first.certain || !reused.length || !toSend.templateId || !["FILE_REFUSED", "TEMPLATE_VALUES", "REFUSED"].includes(first.code)) return first;
  const templateId = toSend.templateId;
  await inWorkspace(tenantId, (tx) => forgetUploads(tx, tenantId, templateId, reused.map((item) => item.key), toSend.numberId)).catch(() => undefined);
  return attempt(toSend.files.map((item) => ({ ...item, mediaId: null })));
}

/** In SQL, on a message row: its snapshot without the sealed login code. Used once the message is sent or closed. */
export const WITHOUT_SEALED_SQL = `"templateSnapshot" - 'sealed'`;
