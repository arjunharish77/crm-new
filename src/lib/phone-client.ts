// Browser-safe phone helpers: no static libphonenumber-js import, nothing from src/lib/server.
// Display and links are pure string logic on E.164 values; the country table is generated. The
// server module (src/lib/phone.ts) stays the authority for validation and storage.
import type { CountryCode } from "libphonenumber-js/core";
import { MAIN_COUNTRY_FOR_CALLING_CODE, PHONE_COUNTRY_CODES } from "@/lib/phone-countries.generated";
import type { PhoneDisplayFormat } from "@/lib/phone-formats";

export * from "@/lib/phone-formats";
export type { CountryCode };

// The one country table (generated from libphonenumber-js); PhoneInput and splitE164 both use it.
// Calling codes are prefix-free (pinned by a test), so the first match is the only match.
const CALLING_CODES: ReadonlySet<string> = new Set(PHONE_COUNTRY_CODES.map(([, code]) => code));
const COUNTRY_SET: ReadonlySet<string> = new Set(PHONE_COUNTRY_CODES.map(([code]) => code));

export const isPhoneCountry = (value: unknown): value is CountryCode => typeof value === "string" && COUNTRY_SET.has(value);
export const phoneCountry = (value: unknown): CountryCode => isPhoneCountry(value) ? value : "IN";
export const PHONE_COUNTRIES = (() => {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  return PHONE_COUNTRY_CODES.map(([code, calling]) => ({ code, dialCode: `+${calling}`, name: names.of(code) || code }))
    .sort((a, b) => a.code === "IN" ? -1 : b.code === "IN" ? 1 : a.name.localeCompare(b.name));
})();

// A separate chunk, fetched after the page renders. /min is lenient: it only normalises what the
// user typed; the server (/max) decides validity.
let parser: Promise<typeof import("libphonenumber-js/min")> | null = null;
export function loadPhoneParser() {
  parser ??= import("libphonenumber-js/min").catch(error => { parser = null; throw error; });
  return parser;
}

// What PhoneInput reports: E.164 when the loaded parser understands the number, else the typed
// "+dial-digits" text. Never an error; a number the server would accept is never refused here.
// Text that already starts with + or 00 carries its own country code, so it is sent as typed.
export function phoneEmitValue(lib: typeof import("libphonenumber-js/min") | null, dial: string, digits: string, country: CountryCode): string {
  const typed = digits.trim();
  if (!typed) return "";
  if (/^(\+|00)/.test(typed)) return typed;
  const candidate = `${dial}-${typed}`;
  if (!lib) return candidate;
  try { return lib.parsePhoneNumberWithError(candidate, { defaultCountry: country }).number; } catch { return candidate; }
}

export type PhoneFieldState = { country: CountryCode | null; internationalCode: string | null; number: string; normalized: string | null };

// What PhoneInput shows for an existing value. With the parser it is exact; before it loads (or if
// the chunk never arrives) the value is split with the static table so a stored number is never blank.
export function phoneFieldState(lib: typeof import("libphonenumber-js/min") | null, value: string, country: CountryCode): PhoneFieldState {
  if (lib) {
    try {
      const parsed = lib.parsePhoneNumberWithError(value, { defaultCountry: country });
      return { country: parsed.country ?? null, internationalCode: parsed.country ? null : `+${parsed.countryCallingCode}`, number: parsed.nationalNumber, normalized: parsed.number };
    } catch { /* fall through to the static split */ }
  }
  const split = splitE164(value);
  if (split) return { country: (MAIN_COUNTRY_FOR_CALLING_CODE[split.countryCallingCode] as CountryCode | undefined) ?? null, internationalCode: null, number: split.nationalNumber, normalized: null };
  return { country: null, internationalCode: null, number: value.replace(/^\+\d{1,3}\s*-\s*/, ""), normalized: null };
}

export function splitE164(value: unknown): { countryCallingCode: string; nationalNumber: string } | null {
  const text = typeof value === "string" ? value.trim().replace(/^(\+\d{1,3})-/, "$1") : "";
  if (!/^\+[1-9]\d{6,14}$/.test(text)) return null;
  const digits = text.slice(1);
  for (const length of [1, 2, 3]) {
    const code = digits.slice(0, length);
    if (CALLING_CODES.has(code)) return { countryCallingCode: code, nationalNumber: digits.slice(length) };
  }
  return null;
}

export function displayPhone(value: unknown, format: PhoneDisplayFormat = "DASHED"): string {
  if (value === null || value === undefined) return "";
  const split = splitE164(value);
  if (!split) return String(value);
  if (format === "E164") return `+${split.countryCallingCode}${split.nationalNumber}`;
  if (format === "DIGITS") return `${split.countryCallingCode}${split.nationalNumber}`;
  return `+${split.countryCallingCode}-${split.nationalNumber}`;
}

export const telHref = (value: unknown): string | null => {
  const s = splitE164(value);
  return s ? `tel:+${s.countryCallingCode}${s.nationalNumber}` : null;
};

export const whatsAppHref = (value: unknown): string | null => {
  const s = splitE164(value);
  return s ? `https://wa.me/${s.countryCallingCode}${s.nationalNumber}` : null;
};
