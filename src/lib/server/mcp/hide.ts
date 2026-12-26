import { appBaseUrlString } from "@/lib/app-url";
import { hideContactsStrictly } from "@/lib/server/mcp/hide-text";
import { hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import type { McpCaller } from "@/lib/server/mcp/access";

// Decision 4. Hiding happens twice. First the CRM's own field rules: the reader is given a permission
// template that hides a lead's phone and email, so every CRM function already leaves them out. Then this
// last step over the finished answer, which no tool can skip.

const CONTACTS_HIDDEN = { id: "mcp-contacts-hidden", permissions: { fieldPermissions: { lead: { phone: "hidden", email: "hidden" } } } };

/** The caller for reading: exactly what they may see, minus contact details unless the workspace shows them. */
export function readerOf(caller: McpCaller): McpCaller["user"] {
  if (caller.showContacts) return caller.user;
  return { ...caller.user, permissionTemplates: [...(Array.isArray(caller.user.permissionTemplates) ? caller.user.permissionTemplates : []), CONTACTS_HIDDEN] };
}

// Whole words of a field's name: "phoneCountryCode" and "alternate_mobile" are contacts, "telephonyOn" isn't.
const CONTACT_WORDS = new Set(["phone", "phones", "mobile", "email", "emails", "whatsapp", "msisdn", "recipient", "tonumber", "fromnumber", "contactnumber", "alternatenumber",
  "telephone", "tel", "landline", "cell", "mob", "contactno", "alternateno", "callingnumber", "homenumber", "officenumber", "fathernumber", "mothernumber", "parentnumber", "guardiannumber", "spousenumber",
  "fatherno", "motherno", "parentno", "guardianno", "mailid", "mailaddress"]);
const SECRET_WORDS = new Set(["password", "passcode", "secret", "token", "otp", "credential", "credentials", "apikey", "aadhaar", "aadhar", "pan", "ifsc", "iban", "gstin", "upi", "cvv", "recordingurl", "accountnumber", "accountno", "acnumber", "acno", "bankaccount",
  "gstnumber", "gstno", "tan", "uid", "passportnumber", "passportno", "voterid", "licencenumber", "licenceno", "licensenumber", "licenseno"]);

function words(key: string) {
  const parts = key.replace(/['’]s\b/g, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // Also two and three words together: "Account No", "A/c No".
  return parts.flatMap((part, index) => [part, part + (parts[index + 1] ?? ""), part + (parts[index + 1] ?? "") + (parts[index + 2] ?? "")]);
}

const hasWord = (key: string, list: Set<string>) => words(key).some((word) => list.has(word));

/** Does this field name (a key or a label) say that it holds a phone number or an address? */
export const isContactKey = (name: string) => hasWord(name, CONTACT_WORDS);

/** Does it say that the field holds something that is never given to an AI app, such as an identity number? */
export const isSecretKey = (name: string) => hasWord(name, SECRET_WORDS);

// The CRM's own ids and links: long codes that must stay whole, and that no person writes. By their form, too:
// a field somebody named "StudentId" may hold anything.
const ID_KEY = /^(?:id|ids|[A-Za-z]+Ids?)$/;
const RECORD_ID = /^(?:[a-z]+:)?(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=.*[a-z])[a-z0-9]{24,32})$/;
const isOwnCode = (key: string, text: string) => (ID_KEY.test(key) && RECORD_ID.test(text)) || (/^(?:url|link|href)$/i.test(key) && text.startsWith(`${appBaseUrlString()}/`) && !/[\s?#]/.test(text));

/** The last step for every answer and every error text. */
export function hideForCaller<T>(caller: McpCaller, value: T): T {
  const walk = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(walk);
    if (item instanceof Date) return item.toISOString();
    if (!item || typeof item !== "object") return item;
    const result: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(item)) {
      // Never sent, whatever the settings: these have no place in an answer, so the field itself goes.
      if (hasWord(key, SECRET_WORDS)) continue;
      const isText = typeof inner === "string" || typeof inner === "number";
      result[key] = !caller.showContacts && isText && inner !== "" && hasWord(key, CONTACT_WORDS) ? null : walk(inner);
    }
    return result;
  };
  // The reader's own rules cover the other case too: a person whose role hides phones, in a workspace that
  // shows them to AI apps.
  const reader = readerOf(caller) as never;
  const rules = { phone: isFieldHidden(reader, "leads", "phone"), email: isFieldHidden(reader, "leads", "email") };
  // `sent`: the same place before the CRM's own rules. `own`: false inside custom fields, whose names people choose.
  const strict = (item: unknown, sent: any, key: string, own: boolean): unknown => {
    // An opportunity's amount is a sum of money, also with ten digits.
    if (own && key === "amount" && typeof sent === "number") return sent;
    if (typeof item === "string") return own && isOwnCode(key, item) ? item : hideContactsStrictly(item, rules);
    if (Array.isArray(item)) return item.map((inner, index) => strict(inner, sent?.[index], key, own));
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([name, inner]) => [name, strict(inner, sent?.[name], name, own && key !== "customFields")]));
    return item;
  };
  const shown = walk(value);
  return strict(hideContactsInValue(reader, shown), shown, "", true) as T;
}
