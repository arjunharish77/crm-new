import { describe, expect, it } from "vitest";
import { importLines } from "@/lib/import-lines";
import { parseCsv } from "@/app/dashboard/settings/integrations/integrations-shared";

describe("the row numbers an import names", () => {
  it("are those of the spreadsheet: empty rows count, and lines inside quotes don't", () => {
    const file = parseCsv('email,note\na@example.com,"two\nlines"\n\n,,\nb@example.com,x\r\n\r\nc@example.com,y');
    expect(file.rows.map((row) => row.email)).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
    expect(file.lines).toEqual([2, 5, 7]);
    expect(importLines(file.lines, 3)).toEqual([2, 5, 7]);
  });
  it("are counted from below the heading when what the browser sent doesn't fit", () => {
    for (const wrong of [undefined, "x", [2], [2, 2, 3], [1, 2, 3], [4, 3, 5], [2, 3.5, 4], [2, "3", 4]]) expect(importLines(wrong, 3)).toEqual([2, 3, 4]);
  });
});
