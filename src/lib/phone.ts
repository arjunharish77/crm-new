import { getCountries, parsePhoneNumberWithError } from "libphonenumber-js/max";
import { PHONE_TOKEN_VARIANTS } from "@/lib/phone-token-names";
import { PHONE_ERROR, PHONE_FORMATS, type CountryCode, type PhoneFormat } from "@/lib/phone-formats";

export * from "@/lib/phone-formats";
export { PHONE_COUNTRIES } from "@/lib/phone-client";

export const DEFAULT_PHONE_COUNTRY: CountryCode = "IN";
export class PhoneValidationError extends Error {
  constructor(message = PHONE_ERROR) { super(message); this.name = "PhoneValidationError"; }
}

export function isPhoneCountry(value: unknown): value is CountryCode {
  return typeof value === "string" && getCountries().includes(value as CountryCode);
}

export function phoneCountry(value: unknown): CountryCode {
  return isPhoneCountry(value) ? value : DEFAULT_PHONE_COUNTRY;
}

// CSV exports protect leading '+' from spreadsheet formulas with a text marker.
export function phoneInputText(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^'(?=\+|\d)/, "") : "";
}

export function parsePhone(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY) {
  let input = phoneInputText(value);
  if (typeof value !== "string" || !input || value.length > 80 || !/^\+?[\d\s().-]+$/.test(input)) throw new PhoneValidationError();
  if (input.startsWith("00")) input = `+${input.slice(2)}`;
  try {
    const parsed = parsePhoneNumberWithError(input, { defaultCountry: country, extract: false });
    if (!parsed.isValid() || parsed.ext) throw new PhoneValidationError();
    return parsed;
  } catch { throw new PhoneValidationError(); }
}

export function formatPhone(value: unknown, format: PhoneFormat = "DASHED", country: CountryCode = DEFAULT_PHONE_COUNTRY): string {
  if (value === null || value === undefined || value === "") return "";
  const parsed = parsePhone(value, country);
  switch (format) {
    case "E164": return parsed.number;
    case "DIGITS": return parsed.number.slice(1);
    case "NATIONAL": return parsed.nationalNumber;
    case "COUNTRY_CODE": return `+${parsed.countryCallingCode}`;
    case "COUNTRY_CODE_DIGITS": return parsed.countryCallingCode;
    case "NATIONAL_DIAL": return parsed.formatNational().replace(/\D/g, "");
    default: return `+${parsed.countryCallingCode}-${parsed.nationalNumber}`;
  }
}

export type PhoneColumns = { phone: string | null; phoneCountryCode: string | null; phoneNational: string | null };
const NO_PHONE: PhoneColumns = { phone: null, phoneCountryCode: null, phoneNational: null };

function isBlankPhone(value: unknown) {
  return value === null || value === undefined || (typeof value === "string" && !phoneInputText(value));
}

// The stored form (E.164) and its two parts. E.164 is "+" + calling code + national significant
// number by definition, so the three always agree.
export function phoneParts(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY) {
  if (isBlankPhone(value)) return null;
  const parsed = parsePhone(value, country);
  return { phone: parsed.number as string, phoneCountryCode: String(parsed.countryCallingCode), phoneNational: String(parsed.nationalNumber) };
}

// Spread into every write of a phone column that has parts (Lead, User): all three or none.
export function phoneColumns(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY): PhoneColumns {
  return phoneParts(value, country) ?? NO_PHONE;
}

export function phoneForStorage(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY): string | null {
  return phoneParts(value, country)?.phone ?? null;
}

// Imports (21 Dec 2026): a number written without its "+" ("971 547908902") that isn't valid for
// the workspace country but is valid once "+" is added is read as that international number, with
// a warning for the row. Only for 11+ digits (a country code plus a number): a shorter string is more
// likely a mistyped local number. And never when dropping any one digit leaves a valid local number
// ("79876543210" is an Indian mobile with a stray 0, not Russia's +7): that row still fails, as before.
// Anything else behaves as phoneForStorage (blank -> null, invalid -> throws).
function couldBeLocalWithStrayDigit(digits: string, country: CountryCode) {
  for (let index = 0; index < digits.length; index++) {
    try {
      if (phoneParts(digits.slice(0, index) + digits.slice(index + 1), country)) return true;
    } catch { /* not valid without this digit either */ }
  }
  return false;
}

export function phoneForImport(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY): { phone: string | null; warning: string | null } {
  try {
    return { phone: phoneForStorage(value, country), warning: null };
  } catch (error) {
    const input = phoneInputText(value);
    const digits = input.replace(/\D/g, "");
    if (typeof value === "string" && /^\d[\d\s().-]*$/.test(input) && !input.startsWith("00") && digits.length >= 11 && !couldBeLocalWithStrayDigit(digits, country)) {
      try {
        const parts = phoneParts(`+${input}`, country);
        if (parts) return { phone: parts.phone, warning: `Phone read as an international number: +${parts.phoneCountryCode} ${parts.phoneNational} (it isn't a valid number for ${country} as written). Check it if that's wrong.` };
      } catch { /* not valid either way: the original error */ }
    }
    throw error;
  }
}

// Export-time split of an already stored value (custom Phone fields, case phones, legacy rows).
export function phonePartsOfStored(value: unknown) {
  if (typeof value !== "string" || !/^\s*'?(\+|00)/.test(value)) return null;
  try {
    const parts = phoneParts(value);
    return parts ? { phoneCountryCode: parts.phoneCountryCode, phoneNational: parts.phoneNational } : null;
  } catch { return null; }
}

// A part that starts with 0 (Italian 066982...) would lose it in a spreadsheet; the text marker is stripped by phoneInputText on re-import.
export function phonePartExportText(value: string | null | undefined): string | null {
  return value && /^0\d*$/.test(value) ? `'${value}` : value ?? null;
}

// A stored E.164 phone ("+91...") in a CSV cell would be read by a spreadsheet as a number or formula; the marker is stripped by phoneInputText on re-import.
export function phoneExportText(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value);
  return /^\+\d/.test(text) ? `'${text}` : text;
}

export function phoneKey(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY): string | null {
  try { return value ? formatPhone(value, "E164", country) || null : null; } catch { return null; }
}

export function phonePayloadNeedsCountry(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(phonePayloadNeedsCountry);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => {
    if (["phone", "phoneNumber", "fromNumber", "toNumber", "agentPhone", "customerPhone"].includes(key) && typeof item === "string" && item.trim()) return !/^(\+|00)/.test(item.trim());
    return phonePayloadNeedsCountry(item);
  });
}

// Explicit variants allow two differently formatted phone fields in the same request.
export function phoneVariants(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY) {
  const formats = Object.fromEntries(PHONE_FORMATS.map(format => [format, formatPhone(value, format, country)])) as Record<PhoneFormat, string>;
  return {
    phone: formats.DASHED, phoneE164: formats.E164, phoneDigits: formats.DIGITS, phoneNational: formats.NATIONAL,
    phoneCountryCode: formats.COUNTRY_CODE, phoneCountryCodeDigits: formats.COUNTRY_CODE_DIGITS, phoneNationalDial: formats.NATIONAL_DIAL,
  };
}

// Only known phone fields are transformed; arbitrary text, notes, IDs, and money stay intact.
// withFormats adds `<key>Formats` (every variant) next to a phone that parses, for receivers that pick a format themselves.
export function formatPhonePayload(value: unknown, format: PhoneFormat = "DASHED", country: CountryCode = DEFAULT_PHONE_COUNTRY, options: { withFormats?: boolean } = {}): any {
  if (Array.isArray(value)) return value.map(item => formatPhonePayload(item, format, country, options));
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  const source = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(source).flatMap(([key, item]): [string, unknown][] => {
    if (["phone", "phoneNumber", "fromNumber", "toNumber", "agentPhone", "customerPhone"].includes(key) && typeof item === "string" && item.trim()) {
      // Historic invalid values are data, not a dialing target; retain them with their review flag.
      try {
        const formatted = formatPhone(item, format, country);
        const siblingKey = `${key}Formats`;
        if (!options.withFormats || siblingKey in source) return [[key, formatted]];
        return [[key, formatted], [siblingKey, Object.fromEntries(Object.entries(PHONE_TOKEN_VARIANTS).map(([variant, variantFormat]) => [variant, formatPhone(item, variantFormat, country)]))]];
      } catch { return [[key, item]]; }
    }
    return [[key, formatPhonePayload(item, format, country, options)]];
  }));
}
