import { describe, expect, it } from "vitest";
import { listOf, searchParamsFor, togglePicked, toRecord } from "@/components/common/record-picker";

// Every lead/opportunity picker searches the server instead of loading the newest 100.
describe("record picker helpers", () => {
  it("labels a lead without an empty '()' and shows email · company as detail", () => {
    expect(toRecord("lead", { id: "l1", name: "Aarav Sharma", email: null, company: "" })).toEqual({ id: "l1", label: "Aarav Sharma", detail: undefined });
    expect(toRecord("lead", { id: "l2", name: "Diya", email: "d@x.example", company: "DPS" })).toEqual({ id: "l2", label: "Diya", detail: "d@x.example · DPS" });
    expect(toRecord("lead", { id: "l3", name: "", email: "e@x.example" }).label).toBe("e@x.example");
  });
  it("labels an opportunity with its lead as detail", () => {
    expect(toRecord("opportunity", { id: "o1", title: "University 3 – MBA 2026", lead: { name: "Kabir" } })).toEqual({ id: "o1", label: "University 3 – MBA 2026", detail: "Kabir" });
  });
  it("reads plain and paginated list responses", () => {
    expect(listOf([{ id: 1 }])).toEqual([{ id: 1 }]);
    expect(listOf({ data: [{ id: 2 }], total: 1 })).toEqual([{ id: 2 }]);
    expect(listOf(null)).toEqual([]);
  });
  it("searches name, email and company for leads, title for opportunities", () => {
    const leads = searchParamsFor("lead", "sharma");
    expect(leads.get("limit")).toBe("20");
    expect(JSON.parse(leads.get("filters")!)).toEqual([{ logic: "OR", conditions: ["name", "email", "company"].map((field) => ({ field, operator: "contains", value: "sharma" })) }]);
    expect(JSON.parse(searchParamsFor("opportunity", "MBA").get("filters")!)[0].conditions).toEqual([{ field: "title", operator: "contains", value: "MBA" }]);
    expect(searchParamsFor("lead", "").has("filters")).toBe(false);
  });
});

describe("togglePicked", () => {
  it("adds once, removes, keeps order", () => {
    expect(togglePicked([], "a", true)).toEqual(["a"]);
    expect(togglePicked(["a"], "a", true)).toEqual(["a"]);
    expect(togglePicked(["a", "b"], "a", false)).toEqual(["b"]);
    expect(togglePicked(["a"], "b", true)).toEqual(["a", "b"]);
  });
});
