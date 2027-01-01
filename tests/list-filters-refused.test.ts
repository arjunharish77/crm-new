import { describe, expect, it } from "vitest";
import { assertFilterGroupsSupported, unsupportedFilterMessage, type FilterColumnEntry } from "@/lib/query-filters";
import { addMoney } from "@/lib/money-sum";
import { OPERATORS_BY_TYPE } from "@/types/filters";

const columns = new Map<string, FilterColumnEntry>([
  ["name", { column: "name", kind: "text" }],
  ["score", { column: "score", kind: "number" }],
  ["createdAt", { column: "createdAt", kind: "date" }],
  ["tags", { column: "tags", kind: "tags" }],
  ["status", { column: "status", kind: "select" }],
  ["customFields.paid", { column: "paid", kind: "boolean", expression: "paid" }],
]);
const check = (field: string, operator: string, value: unknown) => () => assertFilterGroupsSupported([{ logic: "AND", conditions: [{ field, operator, value }] }], columns, false);

describe("a list refuses a filter it can't apply", () => {
  it("an unknown field, operator or value is never left out", () => {
    for (const [field, operator, value] of [["nope", "equals", "x"], ["nope", "equals", ""], ["createdAt", "on", "@today"], ["createdAt", "on", ""], ["createdAt", "equals", "@someday"], ["score", "equals", "abc"], ["name", "in", "x"]] as const)
      expect(check(field, operator, value), `${field} ${operator} ${value}`).toThrow("FILTER_UNSUPPORTED");
  });

  it("a row of the filter window without a value yet is no filter", () => {
    for (const [field, operator, value] of [["score", "equals", ""], ["createdAt", "before", ""], ["createdAt", "between", ["@today", ""]], ["createdAt", "in_last_days", null], ["tags", "includes", []], ["status", "in", ""], ["customFields.paid", "equals", ""], ["", "equals", ""]] as const)
      expect(check(field, operator, value), `${field} ${operator}`).not.toThrow();
  });

  it("everything the filter window offers can be applied", () => {
    const samples: Record<string, unknown> = { in: ["a"], not_in: ["a"], between: ["2026-12-01", "@today"], in_last_days: 7, not_in_last_days: 7 };
    for (const [field, { kind }] of columns) {
      const plain = { text: "a", number: "5", date: "@today", tags: ["a"], select: ["A"], boolean: true }[kind as "text"];
      for (const { value: operator } of OPERATORS_BY_TYPE[kind as "text"]) expect(check(field, operator, samples[operator] ?? plain), `${field} ${operator}`).not.toThrow();
    }
  });

  it("says which filter it is", () => {
    expect(unsupportedFilterMessage({ field: "customFields.feePlan", operator: "sounds_like" })).toBe('Nothing is shown because one filter can\'t be used: "fee plan" (sounds like). Change or remove it.');
  });
});

it("money adds up without a tail", () => {
  expect([1000.1, 0.21].reduce((a, b) => a + b, 0)).not.toBe(1000.31);
  expect([1000.1, 0.21].reduce(addMoney, 0)).toBe(1000.31);
  expect(addMoney(addMoney(addMoney(0, 100 / 3), 100 / 3), 100 / 3)).toBeCloseTo(100, 4);
});
