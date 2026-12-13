import { beforeEach, describe, expect, it, vi } from "vitest";
import { phoneColumns, phoneParts, phonePartsOfStored, PhoneValidationError, isPhoneDisplayFormat } from "@/lib/phone";
const db = vi.hoisted(() => ({ queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { getTenantPhoneSettings, tenantPhoneColumns } from "@/lib/server/phone";

// Phase A, A9-1 (owner decision 1 and 2): E.164 is stored; the calling code and the national
// significant number are stored beside it, and always agree with it.
describe("E.164 storage with parts", () => {
  beforeEach(() => db.queryOne.mockReset());

  it.each([
    ["9876543210", "IN", "+919876543210", "91", "9876543210"],
    ["020 7946 0958", "GB", "+442079460958", "44", "2079460958"],
    ["06 6982", "IT", "+39066982", "39", "066982"],
    ["+1 242 357 1234", "IN", "+12423571234", "1", "2423571234"],
  ] as const)("%s (%s) → %s", (input, country, e164, cc, national) => {
    expect(phoneParts(input, country)).toEqual({ phone: e164, phoneCountryCode: cc, phoneNational: national });
    const columns = phoneColumns(input, country);
    expect(`+${columns.phoneCountryCode}${columns.phoneNational}`).toBe(columns.phone);
  });

  it("blank is all-null; invalid throws", () => {
    expect(phoneColumns(" ")).toEqual({ phone: null, phoneCountryCode: null, phoneNational: null });
    expect(phoneColumns(null)).toEqual({ phone: null, phoneCountryCode: null, phoneNational: null });
    expect(() => phoneColumns("12")).toThrow(PhoneValidationError);
  });

  it("splits a stored value for exports without throwing", () => {
    expect(phonePartsOfStored("+919876543210")).toEqual({ phoneCountryCode: "91", phoneNational: "9876543210" });
    expect(phonePartsOfStored("+91-9876543210")).toEqual({ phoneCountryCode: "91", phoneNational: "9876543210" });
    expect(phonePartsOfStored("not a phone")).toBeNull();
    expect(phonePartsOfStored(null)).toBeNull();
  });

  it("only complete-number formats are display formats", () => {
    expect(["DASHED", "E164", "DIGITS"].every(isPhoneDisplayFormat)).toBe(true);
    expect(["NATIONAL", "COUNTRY_CODE", "NATIONAL_DIAL", "x"].some(isPhoneDisplayFormat)).toBe(false);
  });

  it("tenantPhoneColumns uses the workspace country for local numbers", async () => {
    db.queryOne.mockResolvedValueOnce({ country: "US" });
    expect(await tenantPhoneColumns("t-us", "2025550123")).toEqual({ phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123" });
    expect(await tenantPhoneColumns("t-us", "")).toEqual({ phone: null, phoneCountryCode: null, phoneNational: null });
  });

  it("reads country and display format in one query, with safe defaults", async () => {
    db.queryOne.mockResolvedValueOnce({ country: "GB", displayFormat: "E164" });
    expect(await getTenantPhoneSettings("t-1")).toEqual({ defaultPhoneCountry: "GB", phoneDisplayFormat: "E164" });
    db.queryOne.mockResolvedValueOnce({ country: null, displayFormat: "NATIONAL" });
    expect(await getTenantPhoneSettings("t-2")).toEqual({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" });
    expect(db.queryOne).toHaveBeenCalledTimes(2);
  });
});
