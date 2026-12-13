import { describe, expect, it } from "vitest";
import { getCountries, getCountryCallingCode } from "libphonenumber-js/max";
import metadata from "libphonenumber-js/metadata.max.json";
import { MAIN_COUNTRY_FOR_CALLING_CODE, PHONE_COUNTRY_CODES } from "@/lib/phone-countries.generated";
import { splitE164 } from "@/lib/phone-client";

describe("generated country table", () => {
  it("matches the installed libphonenumber-js metadata (run scripts/generate-phone-countries.ts after an upgrade)", () => {
    expect(new Map(PHONE_COUNTRY_CODES)).toEqual(new Map(getCountries().map(code => [code, getCountryCallingCode(code)])));
    const main = Object.fromEntries(Object.entries((metadata as { country_calling_codes: Record<string, string[]> }).country_calling_codes).map(([code, countries]) => [code, countries[0]]));
    expect(MAIN_COUNTRY_FOR_CALLING_CODE).toEqual(main);
  });
  it("every calling code libphonenumber knows is present", () => {
    const known = Object.keys((metadata as { country_calling_codes: Record<string, string[]> }).country_calling_codes).sort();
    expect([...new Set(PHONE_COUNTRY_CODES.map(([, code]) => code))].sort()).toEqual(known);
  });
  it("calling codes are prefix-free, so splitting E.164 is unambiguous", () => {
    const codes = [...new Set(PHONE_COUNTRY_CODES.map(([, code]) => code))];
    expect(codes.filter(a => codes.some(b => b !== a && b.startsWith(a)))).toEqual([]);
  });
  it("splitE164 uses this same table", () => {
    expect(splitE164("+442079460958")).toEqual({ countryCallingCode: "44", nationalNumber: "2079460958" });
    expect(splitE164("+971501234567")?.countryCallingCode).toBe("971");
  });
});
