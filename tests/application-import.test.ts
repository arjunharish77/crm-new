import { describe, expect, it } from "vitest";
import { applicationRowsOfFile, readImportDay } from "@/lib/application-import";
import { applicationRuleSchema, formatApplicationNumber, sequenceOf } from "@/lib/application-numbering";

describe("an applications file", () => {
    it("finds the columns by their usual names, whatever their capitals", () => {
        const read = applicationRowsOfFile(["Mobile Number", "Programme", "Application_No", "Fee"], [{ "Mobile Number": "9876543210", Programme: "MBA", Application_No: "OLD-1", Fee: "10" }]);
        expect(read).toEqual({ rows: [{ phone: "9876543210", email: "", program: "MBA", university: "", stage: "", course: "", intake: "", owner: "", number: "OLD-1", created: "" }], ignored: ["Fee"] });
    });
    it("says which column is missing", () => {
        expect(applicationRowsOfFile(["name", "program"], [{}])).toContain('"phone" or an "email"');
        expect(applicationRowsOfFile(["email"], [{}])).toContain('"program"');
        expect(applicationRowsOfFile(["email", "program"], Array.from({ length: 2001 }, () => ({})))).toContain("2,000 rows");
    });
    it("reads a day in the two usual ways, and no other", () => {
        expect(["2026-06-30", "30/06/2026", "3-6-2026"].map(readImportDay)).toEqual(["2026-06-30", "2026-06-30", "2026-06-03"]);
        expect(["31/02/2026", "06/30/2026", "June 2026", "", "0202-01-01"].map(readImportDay)).toEqual([null, null, null, null, null]);
    });
});

describe("the counter's part of an application number", () => {
    const rule = applicationRuleSchema.parse({ prefix: "APP-{YYYY}-", suffix: "-{FY}", padding: 6 });
    it("is read back from any year's number", () => {
        expect(sequenceOf(rule, formatApplicationNumber(rule, "1042", new Date("2026-12-27T00:00:00Z")))).toBe(1042);
        expect(sequenceOf(rule, "app-2019-000007-2018-19")).toBe(7);
    });
    it("is 0 for a number of another form, or a number too long to be a count", () => {
        expect(sequenceOf(rule, "OLD-1042")).toBe(0);
        expect(sequenceOf(applicationRuleSchema.parse({ prefix: "" }), "20260630123456")).toBe(0);
        expect(sequenceOf(applicationRuleSchema.parse({ prefix: "A-" }), "AB-12")).toBe(0);
    });
});
