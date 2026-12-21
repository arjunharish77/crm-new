import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// 16 Dec 2026: an imported dropdown value ("MBA") showed as "None" in edit forms when it wasn't
// spelled exactly like the option. Values are matched ignoring capitals and extra spaces (one option), an
// unmatched value is still shown, saves store the option's own spelling, and Status is a dropdown.

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);

import { matchOptionValue, matchOptionValues, optionLabelOf, optionValueOf } from "@/lib/option-match";
import { saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";

describe("matchOptionValue", () => {
  const options = ["MBA", "M.Com", "MA in Economics", { value: "bca", label: "BCA" }];
  it("matches exactly first, then ignoring capitals and extra spaces only", () => {
    expect(matchOptionValue(options, "MBA")).toBe("MBA");
    expect(matchOptionValue(options, "mba")).toBe("MBA");
    expect(matchOptionValue(options, " m.com ")).toBe("M.Com");
    expect(matchOptionValue(options, "ma  in   economics")).toBe("MA in Economics");
    expect(matchOptionValue(options, "BCA")).toBe("bca");
  });
  it("never ignores symbols, and needs exactly one option to fit (review, 21 Dec 2026)", () => {
    expect(matchOptionValue(options, "MCOM")).toBeNull();
    expect(matchOptionValue(["C", "C#"], "C++")).toBeNull();
    expect(matchOptionValue(["1-2 yrs", "12 yrs"], "1-2 YRS")).toBe("1-2 yrs");
    expect(matchOptionValue(["Mba", "MBA "], "mba")).toBeNull();
  });
  it("de-duplicates multi-select values", () => {
    expect(matchOptionValues(["MBA", "BBA"], ["mba", "MBA", "VIP"])).toEqual(["MBA", "VIP"]);
  });
  it("returns null for no match or no value", () => {
    expect(matchOptionValue(options, "PhD")).toBeNull();
    expect(matchOptionValue(options, "")).toBeNull();
    expect(matchOptionValue(options, null)).toBeNull();
    expect(matchOptionValue(null, "MBA")).toBeNull();
  });
  it("reads string and object options", () => {
    expect(optionValueOf({ value: "x", label: "X" })).toBe("x");
    expect(optionLabelOf({ value: "x", label: "X" })).toBe("X");
    expect(optionValueOf("y")).toBe("y");
  });
});

describe("saving dropdown values", () => {
  beforeEach(() => {
    dbMocks.execute.mockReset().mockResolvedValue(1);
    dbMocks.query.mockReset().mockResolvedValue([
      { id: "f-course", key: "muj_course", label: "MUJ Course", type: "DROPDOWN", options: ["MBA", "M.Com"], entityTypeId: null, isRequired: false, order: 1 },
      { id: "f-tags", key: "tags", label: "Tags", type: "MULTI_SELECT", options: ["Hot", "Scholarship"], entityTypeId: null, isRequired: false, order: 2 },
    ]);
  });

  it("stores the option's own spelling, and keeps an unmatched value as given", async () => {
    await saveCustomFieldValues("tenant-a", "LEAD", "lead-1", null, { muj_course: "m.com", tags: ["hot", "VIP", "Hot"] });
    const inserts = dbMocks.execute.mock.calls.filter(([sql]) => String(sql).includes('insert into "CustomFieldValue"'));
    expect(inserts[0][1][5]).toBe("M.Com");
    expect(JSON.parse(String(inserts[1][1][9]))).toEqual(["Hot", "VIP"]);
  });
});

describe("forms", () => {
  const field = readFileSync("src/components/forms/dynamic-field.tsx", "utf8");
  it("shows a saved dropdown value even when it isn't an option", () => {
    expect(field).toContain("matchOptionValue(options, value)");
    expect(field).toContain("(not in the list)");
  });
  it("lead Status is the workspace's status dropdown", () => {
    expect(readFileSync("src/lib/server/metadata.ts", "utf8")).toContain('key: "status", label: "Status", type: "LEAD_STATUS"');
    expect(field).toContain("case 'LEAD_STATUS':");
  });
});
