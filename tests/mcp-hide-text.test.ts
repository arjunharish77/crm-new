import { describe, expect, it } from "vitest";
import { hideContactsStrictly } from "@/lib/server/mcp/hide-text";
import { HIDDEN_EMAIL, HIDDEN_NUMBER } from "@/lib/server/record-privacy";
import { isContactKey, isSecretKey } from "@/lib/server/mcp/hide";
import { cut } from "@/mcp/inputs";

const both = { phone: true, email: true };
const hide = (text: string) => hideContactsStrictly(text, both);

describe("numbers and addresses in text for an AI app", () => {
  it.each([
    "9811122233/9811122244", "Mob.9811122233", "#9811122233", "x=9811122233", "M-9811122233", "a_9811122233", "9811122233-Father", "9811122233x",
    "98111 - 22233", "98111/22233", "98111,22233", "98111–22233", "98111\u200B22233", "98\u200D11\u206012\u00AD2233", "+91 (98111) 22233", "98 11 12 22 33", "98111\n22233", "0091-98111-22233",
    "९८१११२२२३३", "９８１１１２２２３３", "98111२२२३३", "9.8.1.1.1.2.2.2.3.3", "98111 … 22233", "\"98111\", \"22233\"",
    "98-11-12-2033", "98 11/12/2033", "+91 98 11-12-2033", "98 11:12 2233", "+1 20 26-12-2026", "98,111 22,233", "98,111-22,233", "+91 98,111 22,233", "98111      22233", "98111\t\t\t\t\t\t22233", "৯৮১১১২২২৩৩", "9,81,11,22,233",
  ])("hides %s", (text) => {
    const shown = hide(`Call ${text} today`);
    expect(shown).toContain(HIDDEN_NUMBER);
    expect(shown.normalize("NFKC")).not.toMatch(/\p{Nd}{3}/u);
    expect(shown).toMatch(/^Call [\s\S]* today$/);
  });
  it.each(["asha@x.com", "asha(at)x.com", "asha [at] x [dot] com", "asha @ x.com", "asha at gmail dot com", "ASHA＠x.com", "आशा@उदाहरण.भारत", "asha@okaxis", "9811122233@upi", "asha at gmail.com", "asha @ gmail", "asha at yahoo.co.in", "a.s+h_a@mail.x.co.in"])("hides %s", (text) => {
    expect(hide(`Write to ${text} today`)).toBe(`Write to ${HIDDEN_EMAIL} today`);
  });
  it.each([
    "Fee 1,39,500 - 1,44,000 for 2026", "2024-25, 2025-26, 2026-27", "On 2026-12-26 10:30", "2026-12-26T10:30:00.000Z", "From 26/12/2026 to 28/12/2026", "10:30-11:30, 12:30-13:30", "#4821", "Room 12, floor 3",
    "12345678-1234-4123-8123-123456789012", "नमस्ते 👨‍👩‍👧 मिलते हैं", "@me", "Meet at 5.30 in Block 2", "₹1,50,000.00 now", "₹1,50,000.00 - ₹2,00,000.00",
    "₹1,23,45,678.00", "₹12,34,56,78,900", "₹98,11,12,22,330", "Value: ₹6,54,32,10,987.50", "APP-2026-000123", "Applications APP-2026-000123, APP-2026-27-000124", "01/12/26 - 26/12/26", "Rs 50000 - 100000", "Fees 50000 + 25000", "Fee 75,000 - 80,000", "1. 26/12/2026 10:30", "26/12/2026 - 50000",
    "2026-12-26 10:30:00.000+05:30", "Apply at unnatividya.com", "Meet at live events", "One    two    2026-12-26",
  ])("leaves %s alone", (text) => expect(hide(text)).toBe(text));
  it("still hides a phone number behind a rupee sign", () => {
    for (const text of ["₹9811122233", "₹98111 22233", "₹98,111,22,233", "₹+91 98,111,22,233", "₹ 9,81,11,22,233"]) expect(hide(text)).toContain(HIDDEN_NUMBER);
  });
  it("hides the number next to a date, not the date", () => {
    expect(hide("26/12/2026 10:30 98111 22233, 27/12/2026")).toBe(`26/12/2026 10:30 ${HIDDEN_NUMBER}, 27/12/2026`);
    expect(hide("Rs 98111 - 22233")).toBe(`Rs ${HIDDEN_NUMBER}`);
    expect(hide("(98111) 22233 / 98222-33344")).toBe(HIDDEN_NUMBER);
  });
  it("follows each rule on its own", () => {
    expect(hideContactsStrictly("9811122233 a@b.com", { phone: false, email: false })).toBe("9811122233 a@b.com");
    expect(hideContactsStrictly("9811122233 a@b.com", { phone: true, email: false })).toBe(`${HIDDEN_NUMBER} a@b.com`);
    expect(hideContactsStrictly("9811122233@upi", { phone: true, email: false })).toBe(`${HIDDEN_NUMBER}@upi`);
    expect(hideContactsStrictly("9811122233 a@b.com", { phone: false, email: true })).toBe(`9811122233 ${HIDDEN_EMAIL}`);
  });
  it("stays fast on long text", () => {
    const start = Date.now();
    for (const piece of ["1 ", "a.", "9", "a ", "( ", "a at b ", "1,", "1:23 ", "1/1/26 ", "98 1/1/2026 ", "a at gmail", "    "]) hide(piece.repeat(50_000 / piece.length));
    expect(Date.now() - start).toBeLessThan(2_000);
  });
  it("a cut leaves no half number behind", () => {
    for (let length = 10; length < 32; length++) expect(cut("Please call 98111 / 22233 now", length)).not.toMatch(/\d{3}(?!.*now)/);
  });
});

describe("field names that say what is in them", () => {
  it.each(["Account No", "A/c No", "accountNumber", "GST No", "UID", "TAN", "Passport number", "PAN", "aadhaar_no", "Bank account"])("%s is never sent", (name) => expect(isSecretKey(name)).toBe(true));
  it.each(["Contact no", "Father's number", "Father’s number", "Mob no", "Landline", "Mail ID", "Cell", "alternate_mobile", "phoneCountryCode", "Tel."])("%s is a contact", (name) => expect(isContactKey(name)).toBe(true));
  it.each(["telephonyOn", "Roll number", "Account name", "City", "cancelled", "stage", "mobility", "tankSize", "Number of calls"])("%s is neither", (name) => expect(isContactKey(name) || isSecretKey(name)).toBe(false));
});
