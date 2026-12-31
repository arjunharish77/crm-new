import { describe, expect, it } from "vitest";
import { changedSomething, isStandInName, leftAsWas, newFields, planUpdate, sameValue, type FieldRules, type IncomingField } from "@/lib/capture/rules";
import { answerFor, captureSettings, findSameOpportunity, FIRST_MATCH, FIRST_SETTINGS, readCaptureSettings } from "@/lib/capture/settings";

const field = (key: string, value: unknown, invalid = false): IncomingField => ({ key, label: key, value, invalid });
const outcomes = (incoming: IncomingField[], current: Record<string, unknown>, rules?: FieldRules, more: Partial<Parameters<typeof planUpdate>[0]> = {}) => {
  const plan = planUpdate({ incoming, current, rules, ...more });
  return { patch: plan.patch, says: Object.fromEntries(plan.fields.map((item) => [item.key, item.outcome])) };
};

describe("capture field rules", () => {
  it("fills in what is empty and leaves the rest, until an admin decides otherwise", () => {
    const current = { name: "Asha", email: null, phone: "+919800000001", company: "  ", status: "HOT", ownerId: null };
    const incoming = [field("name", "Asha Rao"), field("email", "asha@example.test"), field("phone", "+919800000002"), field("company", "Acme"), field("status", "NEW"), field("ownerId", "u1")];
    expect(outcomes(incoming, current)).toEqual({ patch: { email: "asha@example.test", company: "Acme" }, says: { name: "KEPT", email: "FILLED", phone: "KEPT", company: "FILLED", status: "KEPT", ownerId: "KEPT" } });
    expect(outcomes(incoming, current, { name: "OVERWRITE", company: "KEEP", status: "OVERWRITE" })).toEqual({ patch: { name: "Asha Rao", email: "asha@example.test", status: "NEW" }, says: { name: "CHANGED", email: "FILLED", phone: "KEPT", company: "KEPT", status: "CHANGED", ownerId: "KEPT" } });
  });

  it("never clears a value, and says when it was the same", () => {
    expect(outcomes([field("name", ""), field("email", null), field("custom:course", [])], { name: "A", email: "a@b.test", "custom:course": ["x"] }, { name: "OVERWRITE", email: "OVERWRITE", "custom:course": "OVERWRITE" })).toEqual({ patch: {}, says: {} });
    expect(outcomes([field("email", "A@B.test "), field("custom:course", ["b", "a"])], { email: "a@b.test", "custom:course": ["a", "b"] }, { email: "OVERWRITE", "custom:course": "OVERWRITE" }).says).toEqual({ email: "SAME", "custom:course": "SAME" });
  });

  it("lets a source differ, and holds back what the sender may not replace or write", () => {
    const current = { phone: "+919800000001", email: null, company: null };
    const incoming = [field("phone", "+919800000002"), field("email", "a@b.test"), field("company", "Acme")];
    const all: FieldRules = { phone: "OVERWRITE", email: "OVERWRITE", company: "OVERWRITE" };
    expect(outcomes(incoming, current, all, { own: { company: "KEEP" } }).says).toEqual({ phone: "CHANGED", email: "FILLED", company: "KEPT" });
    expect(outcomes(incoming, current, all, { locked: new Set(["phone", "email"]) })).toEqual({ patch: { company: "Acme" }, says: { phone: "KEPT", email: "KEPT", company: "FILLED" } });
    expect(outcomes(incoming, current, all, { closed: new Set(["email"]) }).says).toEqual({ phone: "CHANGED", email: "KEPT", company: "FILLED" });
    expect(outcomes([field("phone", "abc", true)], { phone: null }, all)).toEqual({ patch: {}, says: { phone: "INVALID" } });
  });

  it("lets a sender take back its own answer, as long as nobody changed it", () => {
    const said = new Map<string, unknown>([["custom:city", "Pune"], ["custom:course", "MBA"]]), empty = [field("custom:city", null), field("custom:course", ""), field("custom:marks", null)];
    const plan = outcomes(empty, { "custom:city": "Pune", "custom:course": "BBA", "custom:marks": 80 }, undefined, { said });
    expect(plan).toEqual({ patch: { "custom:city": null }, says: { "custom:city": "CLEARED" } });
    expect(outcomes(empty, { "custom:city": "Pune" }, undefined, { said, closed: new Set(["custom:city"]) }).patch).toEqual({});
    expect(changedSomething(planUpdate({ incoming: empty, current: { "custom:city": "Pune" }, said }).fields)).toBe(true);
  });

  it("takes a number or address standing in for a name as no name", () => {
    expect(isStandInName("+91 98000 00001", { phone: "+919800000001" })).toBe(true);
    expect(isStandInName("9800000001", { phone: "+919800000001" })).toBe(true);
    expect(isStandInName("a@b.test", { email: "A@b.test" })).toBe(true);
    expect(isStandInName("Batch 2026", { phone: "+919800002026" })).toBe(false);
    expect(isStandInName("9800000009", { phone: "+919800000001" })).toBe(false);
    expect(outcomes([field("name", "Asha")], { name: "9800000001", phone: "+919800000001" })).toEqual({ patch: { name: "Asha" }, says: { name: "FILLED" } });
  });

  it("compares amounts and dates as what they are", () => {
    expect(sameValue("amount", "1000.00", 1000)).toBe(true);
    expect(sameValue("expectedCloseDate", new Date("2027-01-05T00:00:00Z"), "2027-01-05")).toBe(true);
    expect(sameValue("expectedCloseDate", "2027-01-05", "2027-01-06")).toBe(false);
  });

  it("tells what a refused change left behind", () => {
    const { fields } = planUpdate({ incoming: [field("email", "a@b.test"), field("company", "Acme")], current: {} });
    expect(changedSomething(fields)).toBe(true);
    expect(leftAsWas(fields, new Set(["email"])).map((item) => item.outcome)).toEqual(["KEPT", "FILLED"]);
    expect(changedSomething(leftAsWas(fields))).toBe(false);
    expect(newFields([field("name", "A"), field("email", ""), field("phone", "x", true)]).map((item) => item.outcome)).toEqual(["NEW", "INVALID"]);
  });
});

describe("capture settings", () => {
  it("falls back to the rules at the start for what can't be read", () => {
    for (const value of [null, undefined, {}, "x", { answer: "MAYBE" }, { lead: { rules: { name: "SOMETIMES" } } }]) expect(readCaptureSettings(value)).toEqual(FIRST_SETTINGS);
    expect(captureSettings.safeParse({ extra: 1 }).success).toBe(false);
  });
  it("answers per connection, else for the workspace", () => {
    const settings = captureSettings.parse({ answer: "EXISTS", answers: { "API:k1": "EXISTS_ERROR" } });
    expect([answerFor(settings, "API:k1"), answerFor(settings, "API:k2"), answerFor(settings, null)]).toEqual(["EXISTS_ERROR", "EXISTS", "EXISTS"]);
  });
});

describe("the same opportunity", () => {
  const now = new Date("2026-12-31T00:00:00Z");
  const deal = (id: string, days: number, state: "OPEN" | "WON" | "LOST", values: Record<string, unknown> = {}) => ({ id, isWon: state === "WON", isClosed: state !== "OPEN", createdAt: new Date(now.getTime() - days * 86_400_000), values });
  const all = [deal("old", 90, "OPEN", { "custom:course": "MBA" }), deal("new", 10, "OPEN", { "custom:course": "BBA" }), deal("won", 5, "WON"), deal("lost", 1, "LOST")];
  it("is the newest open one unless the type says more", () => {
    expect(findSameOpportunity(all, {}, FIRST_MATCH, now)?.id).toBe("new");
    expect(findSameOpportunity(all.slice(2), {}, FIRST_MATCH, now)).toBeNull();
  });
  it("can ask for the same course, closed ones and a number of days", () => {
    const match = { ...FIRST_MATCH, fields: ["custom:course"] };
    expect(findSameOpportunity(all, { "custom:course": "MBA" }, match, now)?.id).toBe("old");
    expect(findSameOpportunity(all, { "custom:course": "MCA" }, match, now)).toBeNull();
    expect(findSameOpportunity(all, {}, match, now)?.id).toBe("new");
    expect(findSameOpportunity(all, { "custom:course": "MBA" }, { ...match, days: 30 }, now)).toBeNull();
    expect(findSameOpportunity(all.slice(2), {}, { ...FIRST_MATCH, lost: true }, now)?.id).toBe("lost");
    expect(findSameOpportunity(all.slice(2), {}, { ...FIRST_MATCH, won: true }, now)?.id).toBe("won");
    expect(findSameOpportunity(all, {}, { ...FIRST_MATCH, won: true, lost: true }, now)?.id).toBe("new");
  });
});
