import { DUPLICATE_FIELDS } from "@/lib/duplicate-rules";
import { phoneKey } from "@/lib/phone";

// A person who is already a lead is recognised by the workspace's duplicate rules (Settings,
// Duplicates). These helpers reproduce, in TypeScript, what the lead_duplicate_rules trigger does
// in SQL (migrations 0116/0117): crm_duplicate_key's normalisation (text trimmed and lower-cased;
// phone digits only; every field of a rule present) and crm_duplicate_field_sql's column
// expressions, which the 0117 expression indexes cover. Keep the two in step: a change to the
// trigger's normalisation must change these too.
export type LeadDuplicateField = (typeof DUPLICATE_FIELDS.Lead)[number];

const LEAD_FIELDS: readonly string[] = DUPLICATE_FIELDS.Lead;

export function duplicateFieldValue(field: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = field === "phone" ? String(value).replace(/[^0-9]/g, "") : String(value).trim().toLowerCase();
  return text === "" ? null : text;
}

// A rule's key for one record, or null when the record lacks one of the rule's fields (the rule
// then doesn't apply, as in the trigger).
export function duplicateRuleKey(record: Record<string, unknown>, fields: readonly string[]): string[] | null {
  const key: string[] = [];
  for (const field of fields) {
    const value = duplicateFieldValue(field, record[field]);
    if (value === null) return null;
    key.push(value);
  }
  return key;
}

// The SQL for one field of lead `t`. Only the six fields a lead rule may use (the DuplicateRule
// table's check constraint); anything else is refused, so a rule can never inject SQL.
export function duplicateFieldSql(field: string): string {
  if (!LEAD_FIELDS.includes(field)) throw new Error("DUPLICATE_FIELD_UNSUPPORTED");
  return field === "phone" ? `regexp_replace(t."phone", '[^0-9]', '', 'g')` : `lower(btrim(t."${field}"))`;
}

/** The spellings an address may be stored under: as typed, and trimmed in small letters. */
export function addressSpellings(addresses: Array<string | null | undefined>): string[] {
  return [...new Set(addresses.flatMap((address) => (address?.trim() ? [address, address.trim().toLowerCase()] : [])))];
}

// The fallback when the workspace has no enabled lead rule: the email; the shared phone key only
// when there is no email (siblings often share a parent's phone).
export function formLeadIdentity(input: { email?: string | null; phone?: string | null }) {
  const emailKey = typeof input.email === "string" && input.email.trim() ? input.email.trim().toLowerCase() : null;
  const key = typeof input.phone === "string" && input.phone.trim() ? phoneKey(input.phone) : null;
  return { emailKey, phoneDigits: key ? key.replace(/\D/g, "") : null };
}
