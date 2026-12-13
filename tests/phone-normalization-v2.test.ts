import { describe, expect, it } from "vitest";
import { convertPhoneFilters, convertStoredPhone, NORMALIZE_SINGLE_TRANSACTION_LIMIT, PHONE_TARGETS } from "@/lib/phone-normalization";
import { normalizePhoneFilterValues } from "@/lib/phone-filters";

const lead = PHONE_TARGETS.find(target => target.table === "Lead")!;
const user = PHONE_TARGETS.find(target => target.table === "User")!;
const callLog = PHONE_TARGETS.find(target => target.table === "TelephonyCallLog")!;
const customPhone = PHONE_TARGETS.find(target => target.table === "CustomFieldValue")!;

// Normaliser v2 turns raw, DASHED or E.164 values into E.164 and fills the parts.
describe("normaliser v2 rules", () => {
  it.each([["9876543210"], ["+91-9876543210"], ["+91 98765 43210"], ["09876543210"]])("lead %s → E.164 with parts", value => {
    expect(convertStoredPhone(lead, { value }, "IN")).toEqual({ action: "update", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" });
  });
  it("an already converted lead is unchanged; missing parts are filled", () => {
    expect(convertStoredPhone(lead, { value: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" }, "IN")).toEqual({ action: "unchanged" });
    expect(convertStoredPhone(lead, { value: "+919876543210", phoneCountryCode: null, phoneNational: null }, "IN")).toEqual({ action: "update", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" });
  });
  it("stale parts are rewritten from the phone", () => {
    expect(convertStoredPhone(user, { value: "+442079460958", phoneCountryCode: "91", phoneNational: "2079460958" }, "IN")).toEqual({ action: "update", phone: "+442079460958", phoneCountryCode: "44", phoneNational: "2079460958" });
  });
  it("uses the workspace country for local numbers", () => {
    expect(convertStoredPhone(lead, { value: "2025550123" }, "US")).toMatchObject({ phone: "+12025550123", phoneCountryCode: "1" });
  });
  it("E.164-only targets carry no parts", () => {
    expect(convertStoredPhone(callLog, { value: "+91-9876543210" }, "IN")).toEqual({ action: "update", phone: "+919876543210" });
    expect(convertStoredPhone(customPhone, { value: "098765 43210" }, "IN")).toEqual({ action: "update", phone: "+919876543210" });
    expect(convertStoredPhone(callLog, { value: "+919876543210" }, "IN")).toEqual({ action: "unchanged" });
  });
  it("invalid stays invalid", () => {
    expect(convertStoredPhone(lead, { value: "12" }, "IN")).toEqual({ action: "invalid" });
    expect(convertStoredPhone(callLog, { value: "56161" }, "IN")).toEqual({ action: "invalid" });
  });
  it("a blank value is left alone", () => {
    expect(convertStoredPhone(lead, { value: "   " }, "IN")).toEqual({ action: "unchanged" });
  });
  it("covers every phone column", () => {
    expect(PHONE_TARGETS.map(target => `${target.table}.${target.column}`)).toEqual([
      "Lead.phone", "User.phone", "CustomFieldValue.valueString", "Case.requesterPhone",
      "CommunicationSuppression.address", "TelephonyCallLog.fromNumber", "TelephonyCallLog.toNumber", "VoiceBotStopList.phone",
    ]);
    expect(PHONE_TARGETS.filter(target => target.kind === "parts").map(target => target.table)).toEqual(["Lead", "User"]);
    expect(NORMALIZE_SINGLE_TRANSACTION_LIMIT).toBe(200_000);
  });
  it("converts exact-match saved filters again, E.164 this time", () => {
    const saved = { groups: [{ conditions: [
      { field: "phone", operator: "equals", value: "+91-9876543210" },
      { field: "lead.phone", operator: "in", value: ["+91-9876543210", "nonsense"] },
      { field: "phone", operator: "contains", value: "+91-98" },
    ] }] };
    expect(convertPhoneFilters(saved, "IN")).toEqual({ groups: [{ conditions: [
      { field: "phone", operator: "equals", value: "+919876543210" },
      { field: "lead.phone", operator: "in", value: ["+919876543210", "nonsense"] },
      { field: "phone", operator: "contains", value: "+91-98" },
    ] }] });
  });
  it("the query-time filter helper is the same walk", () => {
    const saved = [{ conditions: [{ field: "phone", operator: "eq", value: "98765 43210" }, { field: "mobile", operator: "eq", value: "98765 43210" }] }];
    expect(normalizePhoneFilterValues(saved, "IN")).toEqual(convertPhoneFilters(saved, "IN"));
    expect(normalizePhoneFilterValues(saved, "IN", ["mobile"])[0].conditions.map((c: any) => c.value)).toEqual(["98765 43210", "+919876543210"]);
  });
});
