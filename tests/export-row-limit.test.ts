import { describe, expect, it } from "vitest";
import { EXPORT_ROW_LIMIT, exportCutInName, exportCutNote } from "@/lib/export-labels";
import { withinRowLimit } from "@/lib/server/table-exports";

describe("a file that stops at the row limit says so", () => {
  it("keeps the first 25,000 rows and reports the cut only when there were more", () => {
    const rows = Array.from({ length: EXPORT_ROW_LIMIT + 1 }, (_, index) => index);
    expect(withinRowLimit(rows.slice(1)).cut).toBeNull();
    expect(withinRowLimit(rows)).toEqual({ rows: rows.slice(0, -1), cut: { kind: "rows", most: 25_000 } });
  });
  it("in words and in the file's name", () => {
    expect(exportCutNote({ kind: "rows", most: 25_000 })).toBe("Only the first 25,000 rows. Narrow the filters to get the rest.");
    expect(exportCutNote({ kind: "records", most: 20_000 })).toContain("newest 20,000 records only");
    expect(exportCutInName({ kind: "rows", most: 25_000 })).toBe("-first-25000-rows");
    for (const nothing of [null, undefined, {}, "x", { kind: "rows", most: 0 }, { kind: "other", most: 5 }]) expect(exportCutNote(nothing)).toBeNull();
    expect(exportCutInName(null)).toBe("");
  });
});
