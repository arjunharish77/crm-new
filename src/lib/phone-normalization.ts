import { phoneKey, phoneParts, type CountryCode } from "@/lib/phone";

// Rules for scripts/normalize-phone-data.js. Kept pure so vitest covers them; the script only
// moves rows.
export type PhoneTarget = { table: string; column: string; kind: "parts" | "e164"; review?: boolean; where?: string; suppression?: boolean };

export const PHONE_TARGETS: readonly PhoneTarget[] = [
  { table: "Lead", column: "phone", kind: "parts", review: true },
  { table: "User", column: "phone", kind: "parts" },
  { table: "CustomFieldValue", column: "valueString", kind: "e164", where: `"fieldDefinitionId" in (select id from "FieldDefinition" where upper(type) = 'PHONE')` },
  { table: "Case", column: "requesterPhone", kind: "e164" },
  { table: "CommunicationSuppression", column: "address", kind: "e164", where: "channel in ('PHONE', 'SMS', 'WHATSAPP')", suppression: true },
  { table: "TelephonyCallLog", column: "fromNumber", kind: "e164" },
  { table: "TelephonyCallLog", column: "toNumber", kind: "e164" },
  { table: "VoiceBotStopList", column: "phone", kind: "e164" },
];

// Above this many phone rows the normaliser switches to short per-batch transactions.
export const NORMALIZE_SINGLE_TRANSACTION_LIMIT = 200_000;
export const PHONE_REVIEW_REASON = "Invalid or ambiguous phone number. Confirm the country and number.";

type StoredRow = { value: string; phoneCountryCode?: string | null; phoneNational?: string | null };
export type PhoneConversion =
  | { action: "unchanged" }
  | { action: "update"; phone: string; phoneCountryCode?: string; phoneNational?: string }
  | { action: "invalid" };

export function convertStoredPhone(target: PhoneTarget, row: StoredRow, country: CountryCode): PhoneConversion {
  let parts: ReturnType<typeof phoneParts>;
  try { parts = phoneParts(row.value, country); } catch { return { action: "invalid" }; }
  if (!parts) return { action: "unchanged" };
  if (target.kind === "e164") return parts.phone === row.value ? { action: "unchanged" } : { action: "update", phone: parts.phone };
  if (parts.phone === row.value && parts.phoneCountryCode === row.phoneCountryCode && parts.phoneNational === row.phoneNational) return { action: "unchanged" };
  return { action: "update", ...parts };
}

const EXACT = new Set(["equals", "not_equals", "eq", "neq", "in", "not_in"]);
const PHONE_FILTER_FIELDS = ["phone", "lead.phone"] as const;

// Exact-match phone conditions compare the stored E.164 value, so typed or saved values are
// converted. Partial matches (contains, starts with) and values that aren't phones stay as typed.
// A condition's own value is never walked into: it is data, not a nested condition.
export function convertPhoneFilters(value: unknown, country: CountryCode, phoneFields: readonly string[] = PHONE_FILTER_FIELDS): unknown {
  const convert = (item: unknown) => typeof item === "string" && item.trim() ? phoneKey(item, country) ?? item : item;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const result: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([key, item]) => [key, key === "value" ? item : walk(item)]));
    if (phoneFields.includes(String(result.field)) && EXACT.has(String(result.operator))) {
      result.value = Array.isArray(result.value) ? result.value.map(convert) : convert(result.value);
    }
    return result;
  };
  return walk(value);
}
