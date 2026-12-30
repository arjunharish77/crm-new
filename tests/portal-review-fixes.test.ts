import { afterEach, describe, expect, it, vi } from "vitest";
import { namesField } from "@/lib/custom-field-usage";
import { checkAnswer, type PortalField } from "@/lib/portals/forms";
import { fitting, type Sheet } from "@/lib/server/portals/sheet-pdf";

afterEach(() => { vi.useRealTimers(); });

describe("the day on a portal", () => {
  const day = (dateRule: "past" | "future") => ({ id: "a", key: "d", type: "date", label: "Day", width: "full", dateRule }) as unknown as PortalField;
  it("is the day in India, also before half past five in the morning", () => {
    vi.useFakeTimers({ now: new Date("2026-12-31T20:00:00Z") }); // 01:30 on 1 January in India
    expect(checkAnswer(day("past"), "2027-01-01")).toEqual({ value: "2027-01-01" });
    expect(checkAnswer(day("future"), "2026-12-31").error).toBeTruthy();
    expect(checkAnswer(day("future"), "2027-01-01")).toEqual({ value: "2027-01-01" });
  });
});

describe("room on a PDF", () => {
  const sheet = (...texts: string[]): Sheet => ({ heading: "Site", title: "Design", number: 1, isTest: false, madeAt: "1 Jan 2027", facts: [], sections: [{ title: "About", rows: texts.map((text) => ({ label: "Q", text })) }], documents: [{ label: "Paper", text: "Sent" }], fees: [] });
  it("keeps ordinary answers as they are", () => { const doc = sheet("a".repeat(5000), "अ".repeat(5000)); expect(fitting(doc)).toEqual(doc); });
  it("shortens what is too much and says so", () => {
    const [first, second] = fitting(sheet("a".repeat(100), "अ".repeat(100)), 200).sections[0].rows;
    expect(first.text).toBe("a".repeat(100));
    expect(second.text).toMatch(/^अ{25} … \(shortened/);
  });
});

it("a portal's question names the field its answers go to", () => {
  const field = { id: "f1", key: "city", record: "LEAD" as const };
  expect(namesField('{"mapTo":"lead.custom.city"}', field)).toBe(true);
  expect(namesField('{"mapTo":"lead.custom.city_two"}', field)).toBe(false);
  expect(namesField('{"mapTo":"application.custom.city"}', field)).toBe(false);
});
