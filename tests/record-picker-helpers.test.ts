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
  it("labels an application with its number, and says whose it is", () => {
    expect(toRecord("application", { id: "a1", applicationNumber: "APP-7", applicantName: "Kabir", programName: "MBA" })).toEqual({ id: "a1", label: "APP-7", detail: "Kabir · MBA" });
    // The applicant's name is left out by the server when it is hidden from the person.
    expect(toRecord("application", { id: "a2", applicationNumber: "APP-8", applicantName: null, programName: "MBA" }).detail).toBe("MBA");
  });
  it("reads plain and paginated list responses", () => {
    expect(listOf([{ id: 1 }])).toEqual([{ id: 1 }]);
    expect(listOf({ data: [{ id: 2 }], total: 1 })).toEqual([{ id: 2 }]);
    expect(listOf(null)).toEqual([]);
  });
  // The list's own search box: it also finds a phone number and leaves out hidden fields.
  it("uses the lists' search box, 20 at a time", () => {
    expect(searchParamsFor("98765 43210").get("q")).toBe("98765 43210");
    expect(searchParamsFor("sharma").get("limit")).toBe("20");
    expect(searchParamsFor("sharma").has("filters")).toBe(false);
    expect(searchParamsFor("").has("q")).toBe(false);
  });
  it("shows the phone number of a lead without an email", () => {
    expect(toRecord("lead", { id: "l4", name: "Ishaan", email: null, phone: "+919000000601" }).detail).toBe("+919000000601");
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
