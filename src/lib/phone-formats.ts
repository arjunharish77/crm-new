// Browser-safe phone names, examples and the browser's lenient check (type-only library import,
// so nothing is bundled); src/lib/phone.ts re-exports them for server callers.
import type { CountryCode } from "libphonenumber-js/core";
export type { CountryCode };
export const PHONE_ERROR = "Enter a valid phone number with its country code, for example +91-9876543210.";

export const PHONE_FORMATS = ["DASHED", "E164", "DIGITS", "NATIONAL", "COUNTRY_CODE", "COUNTRY_CODE_DIGITS", "NATIONAL_DIAL"] as const;
export type PhoneFormat = typeof PHONE_FORMATS[number];

export function isPhoneFormat(value: unknown): value is PhoneFormat {
  return typeof value === "string" && PHONE_FORMATS.includes(value as PhoneFormat);
}

// On-screen formats a workspace may choose: complete numbers only.
export const PHONE_DISPLAY_FORMATS = ["DASHED", "E164", "DIGITS"] as const;
export type PhoneDisplayFormat = typeof PHONE_DISPLAY_FORMATS[number];

export const PHONE_FORMAT_EXAMPLES: Record<PhoneFormat, string> = {
  DASHED: "+91-9876543210", E164: "+919876543210", DIGITS: "919876543210", NATIONAL: "9876543210",
  COUNTRY_CODE: "+91", COUNTRY_CODE_DIGITS: "91", NATIONAL_DIAL: "09876543210",
};

export function isPhoneDisplayFormat(value: unknown): value is PhoneDisplayFormat {
  return typeof value === "string" && (PHONE_DISPLAY_FORMATS as readonly string[]).includes(value);
}

export type PhoneAnswerCheck = (value: string, country: CountryCode) => { value: string } | { error: string };
// The browser's check: any answer with 4+ digits passes as typed; the server decides.
export const lenientPhoneCheck: PhoneAnswerCheck = value => value.replace(/\D/g, "").length >= 4 ? { value } : { error: PHONE_ERROR };
