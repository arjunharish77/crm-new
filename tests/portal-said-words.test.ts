import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chargeTodoText, feeWhen } from "@/lib/portals/payments";
import { SAID_WORDS, saidIn, saidKey } from "@/lib/portals/said-words";

const read = (path: string) => readFileSync(path, "utf8");
const list = new Set<string>(SAID_WORDS);
const hindi = (text: string, words: Record<string, string>) => saidIn(Object.fromEntries(Object.entries(words).map(([key, value]) => [saidKey(key), value])))(text);

describe("what a portal says", () => {
  it("has one key per wording", () => { expect(new Set(SAID_WORDS.map(saidKey)).size).toBe(SAID_WORDS.length); });
  it("says it in the visitor's language, with the parts filled in", () => {
    const words = { "Closed": "बंद", "Pay {amount}: {name}": "{name} के लिए {amount} दें", "Pay {amount}: {name} (late)": "{name}: {amount} (देर)" };
    expect(hindi("Closed", words)).toBe("बंद");
    expect(hindi("Pay ₹1,500: Application fee", words)).toBe("Application fee के लिए ₹1,500 दें");
    expect(hindi("Pay ₹1,500: Application fee (late)", words)).toBe("Application fee: ₹1,500 (देर)");
    expect(hindi("Something else", words)).toBe("Something else");
    expect(saidIn(undefined)("Closed")).toBe("Closed");
  });
  it("never reads a name as a wording to fill in", () => { expect(hindi("Upload: {amount} $& $1", { "Upload: {name}": "भेजें: {name}" })).toBe("भेजें: {amount} $& $1"); });
  it("lists every message a visitor can get from the server", () => {
    const files = ["accounts", "codes", "enquiry", "files", "messages", "submissions", "site", "site-http", "submission-row", "payments/visitor", "interviews", "staff-session"].map((name) => `src/lib/server/portals/${name}.ts`);
    // The code before an enquiry (ATK-03) is shared with the CRM's own forms.
    files.push("src/lib/server/visitor-codes/engine.ts", "src/lib/server/visitor-codes/entry.ts", "src/lib/server/visitor-codes/wrong-codes.ts", "src/lib/server/visitor-codes/paid-codes.ts");
    const said = files.flatMap((file) => [...read(file).matchAll(/PortalError\((?:[^"`(]*\? )?"([^"]+)"(?: : "([^"]+)")?/g)].flatMap((match) => [match[1], match[2]]).filter(Boolean));
    expect(said.length).toBeGreaterThan(40);
    expect(said.filter((text) => !list.has(text))).toEqual([]);
  });
  it("lists every problem a form can have, where something stands and what happened", () => {
    const forms = read("src/lib/portals/forms.ts"), page = read("src/lib/server/portals/page.ts"), checks = forms.slice(forms.indexOf("export function checkAnswer("));
    const words = [...checks.matchAll(/error: (?:[^"`]*\? )?"([^"]+)"(?: : "([^"]+)")?/g)].flatMap((match) => [match[1], match[2]]).filter(Boolean);
    const states = page.slice(page.indexOf("const STATE_WORDS"), page.indexOf("export function statusOf")), events = page.slice(page.indexOf("const EVENT_WORDS"), page.indexOf("async function timeline"));
    words.push(...[...`${states}${events}`.matchAll(/: "([^"]+)"/g)].map((match) => match[1]), ...[...page.matchAll(/kind: "[A-Z]+", text: "([^"]+)"/g)].map((match) => match[1]));
    expect(words.length).toBeGreaterThan(35);
    expect(words.filter((text) => !list.has(text))).toEqual([]);
  });
  it("lists the words of the payment blocks", () => {
    const words = ["payments", "fee-table"].flatMap((name) => [...read(`src/components/portal-site/crm/${name}.tsx`).matchAll(/said\((?:[^"`)]*\? )?"([^"]+)"/g)].map((match) => match[1]));
    expect(words.length).toBeGreaterThan(15);
    expect(words.filter((text) => !list.has(text))).toEqual([]);
  });
  it("knows every way a fee is described", () => {
    const all = saidIn(Object.fromEntries(SAID_WORDS.map((text) => [saidKey(text), `#${text}`])));
    for (const dueWhen of ["BEFORE_SUBMIT", "AFTER_SUBMIT", "BY_STAGE"] as const) for (const dueDays of [0, 1, 14]) for (const instalments of [[], [1, 2]]) expect(all(feeWhen({ dueWhen, dueDays, instalments } as never))).toMatch(/^#/);
    expect(all(chargeTodoText({ name: "Fee", state: "LATE", payableMinor: 100, paidMinor: 0, currency: "INR" }))).toMatch(/^#Pay/);
  });
});
