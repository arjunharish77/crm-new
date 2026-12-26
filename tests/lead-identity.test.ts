import { describe, expect, it } from "vitest";
import { addressSpellings, duplicateFieldSql, duplicateFieldValue, duplicateRuleKey, formLeadIdentity } from "@/lib/lead-identity";

describe("lead identity for forms (U05)", () => {
  it("normalises each rule field exactly like the duplicate-rules trigger (crm_duplicate_key)", () => {
    expect(duplicateFieldValue("email", "  Asha@Example.COM ")).toBe("asha@example.com");
    expect(duplicateFieldValue("name", " Asha  R ")).toBe("asha  r");
    expect(duplicateFieldValue("phone", "+91-9876543210")).toBe("919876543210");
    expect(duplicateFieldValue("company", "")).toBeNull();
    expect(duplicateFieldValue("phone", "--")).toBeNull();
  });

  it("a rule's key needs every one of its fields", () => {
    const record = { email: "A@x.in", name: "Asha", phone: null };
    expect(duplicateRuleKey(record, ["email", "name"])).toEqual(["a@x.in", "asha"]);
    expect(duplicateRuleKey(record, ["email", "phone"])).toBeNull();
  });

  it("builds the trigger's indexed SQL expression, and only for the allowed lead fields", () => {
    expect(duplicateFieldSql("email")).toBe('lower(btrim(t."email"))');
    expect(duplicateFieldSql("phone")).toBe(`regexp_replace(t."phone", '[^0-9]', '', 'g')`);
    expect(() => duplicateFieldSql('email") or true --')).toThrow("DUPLICATE_FIELD_UNSUPPORTED");
  });

  it("the no-rules fallback: email, and the shared phone key only when there is no email", () => {
    expect(formLeadIdentity({ email: "  Asha@Example.COM ", phone: "+91-9876543210" })).toEqual({ emailKey: "asha@example.com", phoneDigits: "919876543210" });
    expect(formLeadIdentity({ email: null, phone: "98765 43210" })).toEqual({ emailKey: null, phoneDigits: "919876543210" });
    expect(formLeadIdentity({ email: " ", phone: "12" })).toEqual({ emailKey: null, phoneDigits: null });
  });
});

describe("the spellings of an address", () => {
  it("looks for it as typed and in small letters, once each, without empty ones", () => {
    expect(addressSpellings([" Priya@Gmail.com", "+919800000001", null, ""])).toEqual([" Priya@Gmail.com", "priya@gmail.com", "+919800000001"]);
  });
});
