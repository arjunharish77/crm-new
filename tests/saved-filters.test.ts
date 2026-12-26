import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
const stored = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/api", () => ({ apiFetch }));
vi.mock("@/lib/storage", () => ({
  storageGet: (key: string) => stored.get(key) ?? null,
  storageRemove: (key: string) => { stored.delete(key); },
  userScopedKey: (key: string) => `${key}@t1:u1`,
}));

import { loadSavedFilters } from "@/hooks/use-saved-filters";
import { cleanSavedFilter, cleanSavedFilters, MAX_FILTER_NAME, withImportedFilters, withSavedFilter, type SavedFilter } from "@/lib/saved-filters";
import { moduleRequirementForRequest } from "@/lib/module-access";

const filter = (name: string, value: unknown = "Web", id = "c1"): SavedFilter => ({ name, groups: [{ id: "g1", logic: "AND", conditions: [{ id, field: "source", operator: "equals", value }] }] });
const KEY = "advanced-filters.leads@t1:u1";

beforeEach(() => { apiFetch.mockReset(); stored.clear(); });

describe("a saved filter", () => {
  it("keeps only what a filter is made of", () => {
    expect(cleanSavedFilter({ name: "  Hot   leads ", extra: 1, groups: [{ logic: "XOR", conditions: [{ field: "source", value: ["a", { b: 1 }, 3] }, { field: "" }] }, { conditions: [] }] })).toEqual({
      name: "Hot leads", groups: [{ id: "g1", logic: "AND", conditions: [{ id: "c1", field: "source", operator: "equals", value: ["a", 3] }] }],
    });
  });
  it("without a name or a condition is not a filter", () => {
    for (const value of [null, {}, { name: "", groups: filter("x").groups }, { name: "x", groups: [] }, { name: "x", groups: [{ conditions: [{ field: "" }] }] }]) expect(cleanSavedFilter(value)).toBeNull();
    expect(cleanSavedFilters("nonsense")).toEqual([]);
    expect(cleanSavedFilter(filter("n".repeat(200)))!.name).toHaveLength(MAX_FILTER_NAME);
  });
  it("saved under the same name replaces it where it stood", () => {
    expect(withSavedFilter([filter("a"), filter("b")], filter("a", "Phone"))).toEqual([filter("a", "Phone"), filter("b")]);
  });
  it("from a browser is never put over another one", () => {
    const all = withImportedFilters([filter("a"), filter("a (2)", "x")], [filter("a", "Web", "other-id"), filter("a", "Phone"), filter("b")]);
    expect(all.map((item) => [item.name, item.groups[0].conditions[0].value])).toEqual([["a", "Web"], ["a (2)", "x"], ["a (3)", "Phone"], ["b", "Web"]]);
    // Doing it again adds nothing.
    expect(withImportedFilters(all, [filter("a"), filter("a", "Phone"), filter("b")])).toEqual(all);
  });
});

describe("moving a browser's filters to the CRM", () => {
  it("happens once, and then the CRM is asked", async () => {
    stored.set(KEY, JSON.stringify([filter("mine")]));
    apiFetch.mockResolvedValue({ filters: [filter("mine")] });
    expect(await loadSavedFilters("leads")).toEqual([filter("mine")]);
    expect(stored.has(KEY)).toBe(false);
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ list: "leads", import: [filter("mine")] });
    await loadSavedFilters("leads");
    expect(apiFetch.mock.calls[1]).toEqual(["/saved-filters?list=leads"]);
  });
  it("that fails keeps them in the browser and still shows them", async () => {
    stored.set(KEY, JSON.stringify([filter("mine")]));
    apiFetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ filters: [filter("theirs")] });
    expect((await loadSavedFilters("leads")).map((item) => item.name)).toEqual(["theirs", "mine"]);
    expect(stored.has(KEY)).toBe(true);
  });
});

it("needs no module permission: the filters are the person's own", () => {
  expect(moduleRequirementForRequest("POST", "/api/saved-filters")).toBeNull();
});
