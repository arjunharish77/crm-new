import { phoneFromWaId } from "@/lib/whatsapp/rules";

// Reads Meta's webhook body into plain events. Pure: nothing here trusts the body beyond its shape; the
// signature is checked before, and the business number is matched to the connection after.
//
// Since 2026 a customer with a username can write without showing a phone number: `from` and `wa_id` are
// then missing and only the business-scoped user id is there (checked against Meta's documentation on
// 22 Dec 2026). A customer who changes number gets a new id, announced by a "system" message.

export type InboundKind = "TEXT" | "IMAGE" | "VIDEO" | "AUDIO" | "DOCUMENT" | "STICKER" | "LOCATION" | "CONTACTS" | "REPLY" | "REACTION" | "UNSUPPORTED";
export type Contact = { userId: string | null; phone: string | null; name: string | null; username: string | null };

export type WhatsAppEvent =
  | { type: "MESSAGE"; numberId: string; contact: Contact; providerId: string; at: Date; kind: InboundKind; body: string | null; replyTo: string | null; media: { providerId: string; mimeType: string | null; fileName: string | null } | null }
  | { type: "STATUS"; numberId: string; providerId: string; reference: string | null; status: "SENT" | "DELIVERED" | "READ" | "FAILED"; at: Date; errorCode: number | null; pricing: Record<string, unknown> | null; contact: Contact }
  | { type: "CONTACT_CHANGED"; numberId: string; previousUserId: string | null; previousPhone: string | null; contact: Contact }
  | { type: "TEMPLATE_STATUS"; name: string; language: string; status: string }
  | { type: "TEMPLATE_CATEGORY"; name: string; language: string; category: string };

export type ParsedWebhook = { accountIds: string[]; events: Array<{ accountId: string; event: WhatsAppEvent }> };

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const text = (value: unknown, max = 200): string | null => {
  const clean = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
  return clean ? clean.slice(0, max) : null;
};
const seconds = (value: unknown): Date => {
  const at = Number(value) * 1000;
  return Number.isFinite(at) && at > 0 ? new Date(at) : new Date();
};
const FILE_KINDS: Record<string, InboundKind> = { image: "IMAGE", video: "VIDEO", audio: "AUDIO", voice: "AUDIO", document: "DOCUMENT", sticker: "STICKER" };
const STATUSES: Record<string, "SENT" | "DELIVERED" | "READ" | "FAILED"> = { sent: "SENT", delivered: "DELIVERED", read: "READ", played: "READ", failed: "FAILED" };

function contactOf(value: Json, userId: unknown, waId: unknown): Contact {
  // One webhook can carry several customers: match by id or number, never by position.
  const people = list(value.contacts);
  const person = people.find((item) => (userId && item.user_id === userId) || (waId && item.wa_id === waId)) ?? (people.length === 1 && !userId && !waId ? people[0] : {});
  const profile = object(person.profile);
  return {
    userId: text(userId ?? person.user_id, 160), phone: phoneFromWaId(waId ?? person.wa_id),
    name: text(profile.name, 120), username: text(profile.username, 80),
  };
}

function bodyOf(message: Json, type: string): { kind: InboundKind; body: string | null } {
  if (type === "text") return { kind: "TEXT", body: text(object(message.text).body, 8192) };
  if (FILE_KINDS[type]) return { kind: FILE_KINDS[type], body: text(object(message[type]).caption, 4096) };
  if (type === "button") return { kind: "REPLY", body: text(object(message.button).text, 1024) };
  if (type === "interactive") {
    const answer = object(message.interactive);
    const chosen = object(answer.button_reply ?? answer.list_reply);
    return { kind: "REPLY", body: text(chosen.title, 1024) ?? (answer.nfm_reply ? "Submitted a form" : null) };
  }
  if (type === "location") {
    const place = object(message.location);
    const label = [text(place.name), text(place.address)].filter(Boolean).join(", ");
    const point = Number.isFinite(Number(place.latitude)) && Number.isFinite(Number(place.longitude)) ? `${Number(place.latitude)}, ${Number(place.longitude)}` : "";
    return { kind: "LOCATION", body: [label, point].filter(Boolean).join(" · ") || null };
  }
  if (type === "contacts") {
    const names = list(message.contacts).map((item) => {
      const phone = text(list(item.phones)[0]?.phone, 40);
      return [text(object(item.name).formatted_name, 120), phone].filter(Boolean).join(" ");
    }).filter(Boolean);
    return { kind: "CONTACTS", body: names.join(", ").slice(0, 2000) || null };
  }
  if (type === "reaction") return { kind: "REACTION", body: text(object(message.reaction).emoji, 16) };
  return { kind: "UNSUPPORTED", body: null };
}

/**
 * The template status an update leaves behind. Meta's update names what happened, which isn't always a
 * status: REINSTATED means approved again, and FLAGGED is a warning about a template that can still be
 * sent (null: the status stays as it is). Everything else is kept in Meta's word.
 */
export function templateStatusOf(event: string | null | undefined): string | null {
  const word = String(event ?? "").trim().toUpperCase();
  if (word === "REINSTATED") return "APPROVED";
  if (word === "FLAGGED") return null;
  return /^[A-Z][A-Z_]{1,39}$/.test(word) ? word : null;
}

// PostgreSQL's jsonb takes neither a zero character nor half of a character pair, and neither means
// anything in a message. They are taken out of the parsed values, never out of the raw text: there
// "\\u0000" can also be a backslash followed by the letters u0000.
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const storableText = (value: string) => value.replace(UNSTORABLE, (found) => (found === "\u0000" ? "" : "\uFFFD"));
function storable(value: unknown): unknown {
  if (typeof value === "string") return storableText(value);
  if (Array.isArray(value)) return value.map(storable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [storableText(key), storable(item)]));
  return value;
}

/** A webhook body as it can be stored and read; null when it isn't JSON at all (or is nested absurdly deep). */
export function readWebhookBody(raw: Buffer | string): { payload: unknown } | null {
  try {
    return { payload: storable(JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"))) };
  } catch {
    return null;
  }
}

export function parseMetaWebhook(payload: unknown): ParsedWebhook {
  const root = object(payload);
  const parsed: ParsedWebhook = { accountIds: [], events: [] };
  if (root.object !== "whatsapp_business_account") return parsed;
  for (const entry of list(root.entry)) {
    const accountId = text(entry.id, 200);
    if (!accountId) continue;
    parsed.accountIds.push(accountId);
    const add = (event: WhatsAppEvent) => parsed.events.push({ accountId, event });
    for (const change of list(entry.changes)) {
      const value = object(change.value);
      if (change.field === "message_template_status_update" || change.field === "template_category_update") {
        const name = text(value.message_template_name, 512);
        const language = text(value.message_template_language, 20);
        if (!name || !language) continue;
        const status = templateStatusOf(text(value.event, 40));
        const category = text(value.new_category, 40)?.toUpperCase();
        if (change.field === "message_template_status_update" && status) add({ type: "TEMPLATE_STATUS", name, language, status });
        if (change.field === "template_category_update" && category) add({ type: "TEMPLATE_CATEGORY", name, language, category });
        continue;
      }
      if (change.field !== "messages") continue;
      const numberId = text(object(value.metadata).phone_number_id, 100);
      if (!numberId) continue;
      for (const message of list(value.messages)) {
        const providerId = text(message.id, 300);
        const type = text(message.type, 40) ?? "unsupported";
        const contact = contactOf(value, message.from_user_id, message.from);
        if (type === "system") {
          const system = object(message.system);
          const changed = { ...contact, userId: text(system.user_id, 160) ?? contact.userId, phone: phoneFromWaId(system.wa_id) };
          const previousUserId = text(system.previous_user_id, 160);
          if (previousUserId || contact.phone) add({ type: "CONTACT_CHANGED", numberId, previousUserId, previousPhone: contact.phone, contact: changed });
          continue;
        }
        if (!providerId || (!contact.userId && !contact.phone)) continue;
        const file = object(message[type]);
        add({
          type: "MESSAGE", numberId, contact, providerId, at: seconds(message.timestamp), ...bodyOf(message, type),
          replyTo: text(object(message.context).id ?? object(message.reaction).message_id, 300),
          media: FILE_KINDS[type] && text(file.id, 200) ? { providerId: text(file.id, 200)!, mimeType: text(file.mime_type, 120), fileName: text(file.filename, 200) } : null,
        });
      }
      for (const update of list(value.statuses)) {
        const status = STATUSES[String(update.status)];
        const providerId = text(update.id, 300);
        if (!status || !providerId) continue;
        const pricing = object(update.pricing);
        add({
          type: "STATUS", numberId, providerId, status, at: seconds(update.timestamp), reference: text(update.biz_opaque_callback_data, 200),
          errorCode: status === "FAILED" ? Number(list(update.errors)[0]?.code) || null : null,
          pricing: Object.keys(pricing).length ? { billable: pricing.billable === true, category: text(pricing.category, 40), type: text(pricing.type, 40) } : null,
          contact: contactOf(value, update.recipient_user_id, update.recipient_id),
        });
      }
    }
  }
  return parsed;
}
