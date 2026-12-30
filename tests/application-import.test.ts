import { describe, expect, it } from "vitest";
import { applicationRowsOfFile, readImportDay, readImportField } from "@/lib/application-import";
import { applicationRuleSchema, formatApplicationNumber, sequenceOf } from "@/lib/application-numbering";

describe("an applications file", () => {
    it("finds the columns by their usual names, whatever their capitals", () => {
        const read = applicationRowsOfFile(["Mobile Number", "Programme", "Application_No", "Fee"], [{ "Mobile Number": "9876543210", Programme: "MBA", Application_No: "OLD-1", Fee: "10" }]);
        expect(read).toEqual({ rows: [{ phone: "9876543210", email: "", program: "MBA", university: "", stage: "", course: "", intake: "", owner: "", number: "OLD-1", created: "", fields: {} }], ignored: ["Fee"], filled: [] });
    });
    it("fills the workspace's own fields by their name or key; a fixed column comes first", () => {
        const fields = [{ key: "score", label: "Test score" }, { key: "own_stage", label: "Stage" }, { key: "city", label: "City" }];
        const read = applicationRowsOfFile(["email", "program", "TEST_SCORE", "Stage", "own_stage", "Fee"], [{ email: "a@example.com", program: "MBA", TEST_SCORE: "61", Stage: "New", own_stage: "Second" }], fields);
        expect(read).toMatchObject({ rows: [{ stage: "New", fields: { score: "61", own_stage: "Second" } }], ignored: ["Fee"] });
        expect((read as { filled: string[] }).filled).toHaveLength(2);
    });
    it("reads a cell as its field's kind, or says what is wrong", () => {
        const read = (type: string, cell: string, options?: unknown) => readImportField({ label: "Field", type, options }, cell);
        expect([read("NUMBER", "1,200.5"), read("PERCENT", "61 %"), read("BOOLEAN", "Yes"), read("BOOLEAN", "n"), read("DATE", "30/06/2026"), read("DATETIME", "30/06/2026 9:05"), read("TEXT", " a "), read("NUMBER", " ")]).toEqual([1200.5, 61, true, false, "2026-06-30", "2026-06-30T09:05", "a", null].map((value) => ({ value })));
        expect(read("DROPDOWN", "online", ["Online", "Campus"])).toEqual({ value: "Online" });
        expect(read("MULTI_SELECT", "campus; Online, campus", ["Online", "Campus"])).toEqual({ value: ["Campus", "Online"] });
        for (const [type, cell] of [["NUMBER", "many"], ["BOOLEAN", "perhaps"], ["DATE", "31/02/2026"], ["DATETIME", "2026-06-30 25:00"], ["DROPDOWN", "Evening"]]) expect(read(type, cell, ["Online"]), type).toHaveProperty("problem");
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
