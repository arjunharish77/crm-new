import { describe, expect, it } from "vitest";

import { sortContexts } from "@/lib/server/reporting-query";

// The order of a built report's rows (28 Dec 2026): names were sorted as if they were dates.
const sorted = (values: unknown[], direction: "asc" | "desc" = "asc") =>
  sortContexts(values.map((name) => ({ lead: { name } })) as any, { object: "lead", field: "name", direction }).map((context: any) => context.lead.name);

describe("the order of a report's rows", () => {
  it("sorts names as names, also those that look like a date", () => {
    expect(sorted(["Lead 3", "Asha 12", "Lead 1", "May 2"])).toEqual(["Asha 12", "Lead 1", "Lead 3", "May 2"]);
  });
  it("sorts numbers and dates by their value", () => {
    expect(sorted(["100", "20", "3"])).toEqual(["3", "20", "100"]);
    expect(sorted(["2026-12-28T06:00:00.000Z", "2026-02-01", "2026-12-28T05:00:00.000Z"])).toEqual(["2026-02-01", "2026-12-28T05:00:00.000Z", "2026-12-28T06:00:00.000Z"]);
  });
  it("compares a mixed column in one way, whatever order it arrives in", () => {
    const values = ["7", "Asha", "100", "2026-01-01"];
    expect(sorted([...values].reverse())).toEqual(sorted(values));
  });
  it("puts empty ones first, and last the other way round", () => {
    expect(sorted(["Ravi", null, "Asha", ""])).toEqual([null, "", "Asha", "Ravi"]);
    expect(sorted(["Ravi", null, "Asha"], "desc")).toEqual(["Ravi", "Asha", null]);
  });
});
