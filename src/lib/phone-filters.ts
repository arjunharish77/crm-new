import type { CountryCode } from "@/lib/phone";
import { convertPhoneFilters } from "@/lib/phone-normalization";

// Query-time conversion of exact-match phone conditions; the same walk the normaliser applies to
// saved filters, so a saved filter it missed still matches.
export function normalizePhoneFilterValues<T>(filters: T, country: CountryCode, phoneFields: readonly string[] = ["phone", "lead.phone"]): T {
  return convertPhoneFilters(filters, country, phoneFields) as T;
}

const PHONE_CONDITION_FIELDS = ["phone", "lead.phone"] as const;

// "equals" compares E.164 to the stored E.164; "contains" compares digits to digits, so a typed
// "+91-98765 43210" or "98765 43210" still matches. This normalises the condition's input only;
// stored values are already E.164.
export function normalizePhoneConditionValues<T>(conditions: T, country: CountryCode, phoneFields: readonly string[] = PHONE_CONDITION_FIELDS): T {
  const equalsDone = convertPhoneFilters(conditions, country, phoneFields);
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const result: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([key, item]) => [key, key === "value" ? item : walk(item)]));
    if (phoneFields.includes(String(result.field)) && result.operator === "contains" && typeof result.value === "string") {
      const digits = result.value.replace(/\D/g, "");
      if (digits) result.value = digits;
    }
    return result;
  };
  return walk(equalsDone) as T;
}
