import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NewOptionsList } from "@/components/imports/new-options-list";
import type { NewOption } from "@/lib/field-rules";
import { keepArrivedOptions, mergeNewOptions, plannedOptions } from "@/lib/new-options";
import { addsNewValues, isListed, MOST_OPTIONS } from "@/lib/option-match";
import { checkCustomFieldWrite, type CustomFieldDefinition } from "@/lib/repositories/custom-field-values-postgres";

// Dropdowns that take new values by themselves (owner, 1 Jan 2027): what a write from outside notes down, and what
// becomes an option of it. The database side is in scripts/sources-and-options-smoke.ts.

const field = (over: Partial<CustomFieldDefinition>): CustomFieldDefinition => ({ id: "city", key: "city", label: "City", type: "DROPDOWN", options: ["Pune", "Delhi"], entityTypeId: null, isRequired: false, order: 0, addNewValues: true, ...over });
const branch = field({ id: "branch", key: "branch", label: "Branch", options: ["Kothrud", "Saket"], dependency: { parentId: "city", optionParents: { Kothrud: ["Pune"], Saket: ["Delhi"] } } });
const note = (value: string, parentValue: string | null = null, fieldId = "city"): NewOption => ({ fieldId, value, parentValue });
const write = (definitions: CustomFieldDefinition[], values: Record<string, unknown>, outside: boolean, current: Record<string, unknown> = {}) =>
  checkCustomFieldWrite({ definitions, values, current, mode: outside ? { newOptions: [] } : {} });

describe("what a write notes down", () => {
  it("notes a value the dropdown doesn't have, only from outside and only with the switch on", () => {
    expect(write([field({})], { city: " Nagpur " }, true).newOptions).toEqual([note("Nagpur")]);
    expect(write([field({})], { city: "Nagpur" }, false).newOptions).toBeUndefined();
    expect(write([field({ addNewValues: false })], { city: "Nagpur" }, true).newOptions).toEqual([]);
    expect(write([field({})], { city: "PUNE" }, true)).toMatchObject({ after: { city: "Pune" }, newOptions: [] });
  });
  it("notes each new choice of a multi-select", () => {
    expect(write([field({ type: "MULTI_SELECT" })], { city: ["Pune", "Nagpur", "Goa"] }, true).newOptions).toEqual([note("Nagpur"), note("Goa")]);
    expect(write([field({ type: "MULTI_SELECT" })], { city: "pune; Goa" }, true)).toMatchObject({ after: { city: ["Pune", "Goa"] }, newOptions: [note("Goa")] });
  });
  it("accepts a value under the parent value that came with it, where the switch off refuses it", () => {
    const from = write([field({}), branch], { city: "Pune", branch: "Baner" }, true);
    expect(from).toMatchObject({ refusal: null, newOptions: [note("Baner", "Pune", "branch")] });
    const other = { city: "Pune", branch: "Saket" };
    expect(write([field({}), branch], other, true)).toMatchObject({ refusal: null, newOptions: [note("Saket", "Pune", "branch")] });
    expect(write([field({}), { ...branch, addNewValues: false }], other, true).refusal?.errors).toHaveProperty("branch");
    expect(write([field({}), branch], other, false).refusal?.errors).toHaveProperty("branch");
  });
  it("takes the parent value from the record when only the dependent dropdown came", () => {
    expect(write([field({}), branch], { branch: "Baner" }, true, { city: "Pune" }).newOptions).toEqual([note("Baner", "Pune", "branch")]);
  });
  it("is only for dropdowns", () => {
    expect(addsNewValues({ type: "TEXT", addNewValues: true })).toBe(false);
    expect(addsNewValues({ type: "SELECT", addNewValues: undefined })).toBe(false);
  });
});

describe("what becomes an option", () => {
  it("adds each value once, whatever its capitals and spaces, and keeps what is there", () => {
    const made = mergeNewOptions({ options: ["Pune", { value: "del", label: "Delhi" }] }, [note("Nagpur"), note("NAGPUR"), note("New  Town"), note("delhi")]);
    expect(made).toMatchObject({ options: ["Pune", { value: "del", label: "Delhi" }, "Nagpur", "New Town"], added: ["Nagpur", "New Town"], noRoom: false });
    expect(isListed(made.options, "new town")).toBe(true);
  });
  it("stops at the most a list can have, and leaves out a text that is no choice", () => {
    const full = Array.from({ length: MOST_OPTIONS - 1 }, (_, index) => `City ${index}`);
    const made = mergeNewOptions({ options: full }, [note("x".repeat(201)), note("One more"), note("Too many")]);
    expect(made.added).toEqual(["One more"]);
    expect(made.noRoom).toBe(true);
    expect(made.options).toHaveLength(MOST_OPTIONS);
  });
  it("offers a new value under its parent value, in the parent's own spelling, and adds nothing without one", () => {
    const made = mergeNewOptions({ options: ["Kothrud"], ties: { Kothrud: ["Pune"] }, parentOptions: ["Pune", "Delhi"] }, [note("Baner", "PUNE"), note("Lost"), note("Nowhere", "Mars"), note("Kothrud", "Delhi")]);
    expect(made).toMatchObject({ added: ["Baner"], tied: ["Kothrud"], ties: { Kothrud: ["Pune", "Delhi"], Baner: ["Pune"] } });
  });
});

describe("an admin's save of the list", () => {
  it("keeps what came in after the page was opened, and still deletes and renames", () => {
    expect(keepArrivedOptions(["Pune", "Delhi", "Goa"], ["Pune", "Delhi"], ["Poona"])).toEqual({ options: ["Poona", "Goa"], arrived: ["Goa"] });
    expect(keepArrivedOptions(["Pune", "Goa"], ["Pune"], ["Pune", "goa"])).toEqual({ options: ["Pune", "goa"], arrived: [] });
  });
  it("saves the list as it is sent when nobody says what the page had", () => {
    expect(keepArrivedOptions(["Pune", "Goa"], undefined, ["Pune"])).toEqual({ options: ["Pune"], arrived: [] });
  });
});

describe("what the import's preview says", () => {
  it("names the new options of each field, a new parent value first", () => {
    const plan = plannedOptions([branch, field({})], [note("Baner", "Pune", "branch"), note("Camp", "Goa", "branch"), note("Goa"), note("goa")]);
    expect(plan).toEqual([{ field: "City", values: ["Goa"], count: 1, full: false }, { field: "Branch", values: ["Baner", "Camp"], count: 2, full: false }]);
  });
  it("names the first ones of many", () => {
    const [plan] = plannedOptions([field({})], Array.from({ length: 30 }, (_, index) => note(`Town ${index}`)));
    expect(plan.count).toBe(30);
    expect(plan.values).toHaveLength(10);
  });
  it("follows a chain of three", () => {
    const desk = field({ id: "desk", key: "desk", label: "Desk", options: [], dependency: { parentId: "branch", optionParents: {} } });
    expect(plannedOptions([desk, branch, field({})], [note("D1", "Camp", "desk"), note("Camp", "Goa", "branch"), note("Goa")]).map((item) => item.values)).toEqual([["Goa"], ["Camp"], ["D1"]]);
  });
  it("shows them in the preview, with what doesn't fit", () => {
    const html = renderToStaticMarkup(createElement(NewOptionsList, { fields: [{ field: "City", values: ["Goa", "Surat"], count: 12, full: true }] }));
    expect(html).toContain("New options this import will add");
    expect(html).toContain("Goa, Surat and 10 more");
    expect(html).toContain("the most it can have");
    expect(renderToStaticMarkup(createElement(NewOptionsList, { fields: [] }))).toBe("");
  });
  it("says nothing of a field that gets none", () => {
    expect(plannedOptions([field({}), branch], [note("Lost", null, "branch")])).toEqual([]);
  });
});
