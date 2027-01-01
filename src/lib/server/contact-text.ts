import { LEFT_OUT } from "@/lib/capture/left-out";
import { fieldPermissionMap, type FieldPermissionUser } from "@/lib/field-permission-map";

// Phone numbers and email addresses inside text, for people from whom the lead's phone or email is hidden.
// Used through record-privacy.ts (text) and field-permissions.ts (a lead's own name).

export const HIDDEN_NUMBER = "[number hidden]";
export const HIDDEN_EMAIL = "[email hidden]";

// 10 to 15 digits with single separators, not part of a longer word, address or id. A number written
// straight after a label ("ph-9876543210") or in a chat link (wa.me/…, phone=…) is one too. Nothing
// looser than that: ids and codes in what providers send must stay whole.
const NUMBER_LABELS = "ph|phone|mob|mobile|tel|cell|call|contact|no|num|number|whatsapp|wa|alt";
const NUMBER_IN_TEXT = new RegExp(
  String.raw`(?:(?<![\w=/&#%@.-])|(?<=(?<![\w-])(?:${NUMBER_LABELS})-)|(?<=wa\.me/)|(?<=(?<!\w)phone=))\+?\(?\d(?:[\s().-]{0,2}\d){9,14}(?![\w@-])`,
  "gi",
);
const DATE_START = /^(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{4})\b/;
const EMAIL_IN_TEXT = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// What came instead of an email address ("asha at example.com"): it doesn't look like one, so the whole rest of its line.
const SENT_AS_EMAIL = new RegExp(`(?<=^${LEFT_OUT.email}).+$`, "gim");

export function contactRules(user: FieldPermissionUser) {
  const hidden = fieldPermissionMap(user, "leads");
  return { phone: hidden.phone === "hidden", email: hidden.email === "hidden" };
}

export function replaceContacts(text: string, rules: { phone: boolean; email: boolean }, onHidden?: (value: string, marker: string) => void) {
  const hide = (value: string, marker: string) => { onHidden?.(value, marker); return marker; };
  const sentAt = rules.email && text.includes(LEFT_OUT.email) ? new Set([...text.matchAll(SENT_AS_EMAIL)].map((match) => match.index)) : null;
  // One pass over both, so the values are met in the order they are written.
  const pattern = new RegExp([sentAt?.size ? SENT_AS_EMAIL.source : null, rules.email ? EMAIL_IN_TEXT.source : null, rules.phone ? NUMBER_IN_TEXT.source : null].filter(Boolean).join("|"), sentAt?.size ? "gim" : "gi");
  return text.replace(pattern, (value: string, at: number) => (sentAt?.has(at) || value.includes("@") ? hide(value, HIDDEN_EMAIL) : DATE_START.test(value) ? value : hide(value, HIDDEN_NUMBER)));
}
