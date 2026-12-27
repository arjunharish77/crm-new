import { beforeEach, describe, expect, it, vi } from "vitest";

// MH-18 (25 Dec 2026): validation rules and dependent dropdowns for custom fields. The checks are
// pure (lib/field-rules.ts) and enforced in one place, saveCustomFieldValues.

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);

import {
  carryOptionRenames, checkRecordValues, childrenToClear, cleanFieldRules, cleanOptionParents, dependentOptions, describeFieldRuleErrors,
  fieldValueProblem, FieldRuleError, optionFitsParent, parentProblem, renameInOptionParents, ruleFieldsFromRows, type RuleField,
} from "@/lib/field-rules";
import { saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";

const university: RuleField = { key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"] };
const course: RuleField = {
  key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call"],
  dependsOn: { parentId: "f-university", parentKey: "university", parentLabel: "University", optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"] } },
};
const roll: RuleField = { key: "roll", label: "Roll number", type: "TEXT", rules: { minLength: 4, maxLength: 6, format: "DIGITS" } };
const fields = [university, course, roll];

describe("cleanFieldRules", () => {
  it("keeps only what the field's type can carry", () => {
    expect(cleanFieldRules("TEXT", { minLength: "2", maxLength: 40, format: "letters", min: 5, date: "NOT_PAST", message: "  Letters only please  " }))
      .toEqual({ rules: { minLength: 2, maxLength: 40, format: "LETTERS", message: "Letters only please" }, problem: null });
    expect(cleanFieldRules("NUMBER", { min: "0", max: 100, minLength: 3 })).toEqual({ rules: { min: 0, max: 100 }, problem: null });
    expect(cleanFieldRules("DATE", { date: "NOT_FUTURE" })).toEqual({ rules: { date: "NOT_FUTURE" }, problem: null });
    expect(cleanFieldRules("DROPDOWN", { minLength: 3 })).toEqual({ rules: null, problem: null });
    expect(cleanFieldRules("PHONE", { format: "DIGITS" }).rules).toBeNull();
  });
  it("answers no rules when nothing is set, a message alone included", () => {
    expect(cleanFieldRules("TEXT", { minLength: "", format: "", message: "Hello" })).toEqual({ rules: null, problem: null });
    expect(cleanFieldRules("TEXT", null).rules).toBeNull();
  });
  it("says what to change", () => {
    expect(cleanFieldRules("TEXT", { minLength: 9, maxLength: 3 }).problem).toMatch(/shortest length/);
    expect(cleanFieldRules("TEXT", { minLength: 1.5 }).problem).toMatch(/whole number/);
    expect(cleanFieldRules("TEXT", { format: "PATTERN" }).problem).toMatch(/Enter the pattern/);
    expect(cleanFieldRules("TEXT", { format: "PATTERN", pattern: "(a+)+" }).problem).toBeTruthy();
    expect(cleanFieldRules("TEXT", { format: "PATTERN", pattern: "(?=a)a" }).problem).toMatch(/Look-aheads/);
    expect(cleanFieldRules("TEXT", { format: "SHOUTING" }).problem).toBeTruthy();
    expect(cleanFieldRules("NUMBER", { min: 10, max: 1 }).problem).toMatch(/smallest value/);
    expect(cleanFieldRules("NUMBER", { min: "many" }).problem).toMatch(/number/);
    expect(cleanFieldRules("DATE", { date: "YESTERDAY" }).problem).toBeTruthy();
    expect(cleanFieldRules("TEXT", { minLength: 2, message: "x".repeat(151) }).problem).toMatch(/150/);
  });
});

describe("fieldValueProblem", () => {
  const text = (rules: RuleField["rules"]): RuleField => ({ key: "t", label: "Roll number", type: "TEXT", rules });
  it("never refuses an empty value, or a field without rules", () => {
    expect(fieldValueProblem(text({ minLength: 3 }), "")).toBeNull();
    expect(fieldValueProblem(text({ minLength: 3 }), null)).toBeNull();
    expect(fieldValueProblem(text(null), "x")).toBeNull();
  });
  it("checks length and format of text", () => {
    expect(fieldValueProblem(text({ minLength: 3 }), "ab")).toBe("Roll number must be at least 3 characters.");
    expect(fieldValueProblem(text({ maxLength: 3 }), "abcd")).toBe("Roll number can be at most 3 characters.");
    expect(fieldValueProblem(text({ maxLength: 3 }), "अआइ")).toBeNull();
    expect(fieldValueProblem(text({ format: "LETTERS" }), "Asha Rao")).toBeNull();
    expect(fieldValueProblem(text({ format: "LETTERS" }), "आशा राव")).toBeNull();
    expect(fieldValueProblem(text({ format: "LETTERS" }), "Asha2")).toBe("Roll number can only have letters.");
    expect(fieldValueProblem(text({ format: "DIGITS" }), "00123")).toBeNull();
    expect(fieldValueProblem(text({ format: "DIGITS" }), "12a")).toBe("Roll number can only have digits.");
    expect(fieldValueProblem(text({ format: "EMAIL" }), "asha@example.com")).toBeNull();
    expect(fieldValueProblem(text({ format: "EMAIL" }), "asha@")).toMatch(/email address/);
  });
  it("runs a pattern on the whole value, and ignores one that isn't safe to run", () => {
    const pan = text({ format: "PATTERN", pattern: "[A-Z]{5}[0-9]{4}[A-Z]" });
    expect(fieldValueProblem(pan, "ABCDE1234F")).toBeNull();
    expect(fieldValueProblem(pan, "xABCDE1234F")).toBe("Roll number isn't in the right format.");
    expect(fieldValueProblem(text({ format: "PATTERN", pattern: "[A-Z]+" }), "A".repeat(300))).toBe("Roll number isn't in the right format.");
    expect(fieldValueProblem(text({ format: "PATTERN", pattern: "(a+)+" }), "anything")).toBeNull();
  });
  it("uses the admin's message when there is one", () => {
    expect(fieldValueProblem(text({ format: "DIGITS", message: "Enter the 6-digit roll number." }), "abc")).toBe("Enter the 6-digit roll number.");
  });
  it("checks the range of a number, and leaves what isn't a number to the type check", () => {
    const marks: RuleField = { key: "marks", label: "Marks", type: "NUMBER", rules: { min: 0, max: 100 } };
    expect(fieldValueProblem(marks, "101")).toBe("Marks must be 100 or less.");
    expect(fieldValueProblem(marks, -1)).toBe("Marks must be 0 or more.");
    expect(fieldValueProblem(marks, 0)).toBeNull();
    expect(fieldValueProblem(marks, "abc")).toBeNull();
  });
  it("compares a date by the workspace's calendar day", () => {
    const now = new Date("2026-12-25T20:00:00.000Z"); // 26 Dec, 01:30 in India
    const visit: RuleField = { key: "visit", label: "Campus visit", type: "DATE", rules: { date: "NOT_PAST" } };
    const born: RuleField = { key: "born", label: "Date of birth", type: "DATE", rules: { date: "NOT_FUTURE" } };
    const context = { now, timeZone: "Asia/Kolkata" };
    expect(fieldValueProblem(visit, "2026-12-25", context)).toBe("Campus visit can't be in the past.");
    expect(fieldValueProblem(visit, "2026-12-26", context)).toBeNull();
    expect(fieldValueProblem(visit, "2026-12-25T18:30:00.000Z", context)).toBeNull(); // midnight of the 26th in India
    expect(fieldValueProblem(visit, "2026-12-25T18:29:00.000Z", context)).toBe("Campus visit can't be in the past.");
    expect(fieldValueProblem(born, "2026-12-26", context)).toBeNull();
    expect(fieldValueProblem(born, "2026-12-27", context)).toBe("Date of birth can't be in the future.");
    expect(fieldValueProblem(visit, "2026-12-25", { now, timeZone: "America/New_York" })).toBeNull(); // still the 25th there
    expect(fieldValueProblem(visit, "not a date", context)).toBeNull();
  });
  it("gives a date with a time five minutes of slack", () => {
    const now = new Date("2026-12-25T10:00:00.000Z");
    const callback: RuleField = { key: "callback", label: "Call back at", type: "DATETIME", rules: { date: "NOT_PAST" } };
    expect(fieldValueProblem(callback, "2026-12-25T09:57:00.000Z", { now })).toBeNull();
    expect(fieldValueProblem(callback, "2026-12-25T09:50:00.000Z", { now })).toBe("Call back at can't be in the past.");
    expect(fieldValueProblem({ ...callback, rules: { date: "NOT_FUTURE" } }, "2026-12-25T10:10:00.000Z", { now })).toBe("Call back at can't be in the future.");
  });
});

describe("dependent choices", () => {
  it("offers the options of the parent's value, and those tied to nothing always", () => {
    expect(dependentOptions(course.options as string[], course.dependsOn, "Manipal")).toEqual(["MBA", "BCA", "Counselling call"]);
    expect(dependentOptions(course.options as string[], course.dependsOn, "Jain")).toEqual(["MCA", "Counselling call"]);
    expect(dependentOptions(course.options as string[], course.dependsOn, "")).toEqual(["Counselling call"]);
    expect(dependentOptions(course.options as string[], null, "Jain")).toEqual(course.options);
  });
  it("matches ignoring capitals and extra spaces, as dropdown values do", () => {
    expect(optionFitsParent(course.dependsOn, "mba", " manipal ")).toBe(true);
    expect(optionFitsParent(course.dependsOn, "MBA", "Jain")).toBe(false);
    expect(optionFitsParent(course.dependsOn, "Not an option", "Jain")).toBe(true);
  });
  it("names the children to clear when the parent changes, and those hanging on them", () => {
    const specialisation: RuleField = { key: "specialisation", label: "Specialisation", type: "DROPDOWN", options: ["Finance"], dependsOn: { parentId: "f-course", parentKey: "course", parentLabel: "Course", optionParents: { Finance: ["MBA"] } } };
    const all = [university, course, specialisation];
    const values = { university: "Manipal", course: "MBA", specialisation: "Finance" };
    expect(childrenToClear(all, values, "university", "Amity")).toEqual([]);
    expect(childrenToClear(all, values, "university", "Jain").map((field) => field.key)).toEqual(["course", "specialisation"]);
    expect(childrenToClear(all, values, "university", "Jain", ["course"])).toEqual([]);
    expect(childrenToClear(all, { university: "Manipal", course: "Counselling call" }, "university", "Jain")).toEqual([]);
  });
});

describe("checkRecordValues", () => {
  const stored = { university: "Manipal", course: "MBA", roll: "ab" }; // "ab" is older than its rule
  it("checks only what this write changes", () => {
    expect(checkRecordValues({ fields, next: { roll: "ab" }, current: stored })).toEqual({});
    expect(checkRecordValues({ fields, next: { roll: "abc" }, current: stored })).toEqual({ roll: "Roll number must be at least 4 characters." });
    expect(checkRecordValues({ fields, next: { roll: "1234" }, current: stored })).toEqual({});
    expect(checkRecordValues({ fields, next: { roll: "" }, current: stored })).toEqual({});
  });
  it("checks everything given on a new record", () => {
    expect(checkRecordValues({ fields, next: { university: "Jain", course: "BCA", roll: "12" }, current: {} })).toEqual({
      course: "“BCA” isn't a choice for Course when University is “Jain”.",
      roll: "Roll number must be at least 4 characters.",
    });
  });
  it("judges a child against the parent sent with it, else the stored one", () => {
    expect(checkRecordValues({ fields, next: { course: "MCA" }, current: stored })).toEqual({ course: "“MCA” isn't a choice for Course when University is “Manipal”." });
    expect(checkRecordValues({ fields, next: { course: "MCA", university: "Jain" }, current: stored })).toEqual({});
    expect(checkRecordValues({ fields, next: { course: "MCA" }, current: {} })).toEqual({ course: "Choose University first: “MCA” is only offered for some of its values." });
    expect(checkRecordValues({ fields, next: { course: "Counselling call" }, current: {} })).toEqual({});
  });
  it("leaves the child alone when only the parent changes, and checks it when both are sent", () => {
    expect(checkRecordValues({ fields, next: { university: "Jain" }, current: stored })).toEqual({});
    expect(checkRecordValues({ fields, next: { university: "Jain", course: "MBA" }, current: stored })).toEqual({ course: "“MBA” isn't a choice for Course when University is “Jain”." });
    expect(checkRecordValues({ fields, next: { university: "Jain", course: null }, current: stored })).toEqual({});
  });
  it("never checks against a parent the writer can't see, or a stored one when told not to", () => {
    expect(checkRecordValues({ fields, next: { course: "MCA" }, current: stored, hiddenKeys: ["university"] })).toEqual({});
    expect(checkRecordValues({ fields, next: { course: "MCA" }, current: stored, parentsFromWriteOnly: true })).toEqual({});
    expect(checkRecordValues({ fields, next: { course: "MCA", university: "Amity" }, current: stored, parentsFromWriteOnly: true })).toHaveProperty("course");
  });
  it("judges a date-time as it is stored, and a date as it was typed", () => {
    const visit: RuleField = { key: "visit", label: "Visit", type: "DATETIME", rules: { date: "NOT_PAST" } };
    // 01:00 in India on 28 Dec is still 27 Dec in UTC: the stored moment decides.
    const seen = checkRecordValues({ fields: [visit], next: { visit: "2026-12-27T19:30:00.000Z" }, raw: { visit: "2020-01-01T01:00" }, current: {}, now: new Date("2026-12-27T10:00:00Z"), timeZone: "Asia/Kolkata" });
    expect(seen).toEqual({});
    expect(checkRecordValues({ fields: [{ ...visit, type: "DATE" }], next: { visit: "2026-12-28T00:00:00.000Z" }, raw: { visit: "2020-01-01" }, current: {}, now: new Date("2026-12-27T10:00:00Z"), timeZone: "Asia/Kolkata" })).toHaveProperty("visit");
  });
  it("does nothing without rules", () => {
    expect(checkRecordValues({ fields: [university, { ...course, dependsOn: null }, { ...roll, rules: null }], next: { course: "MCA", roll: "x" }, current: {} })).toEqual({});
  });
  it("puts each field's name in the one-line summary", () => {
    expect(describeFieldRuleErrors(fields, { roll: "Enter the 6-digit number.", course: "“MCA” isn't a choice for Course when University is “Manipal”." }))
      .toBe("Roll number: Enter the 6-digit number. “MCA” isn't a choice for Course when University is “Manipal”.");
  });
});

describe("settings", () => {
  it("reads a reworded option as a rename only when nothing else moved", () => {
    expect(carryOptionRenames(["Manipal", "Amity"], ["Manipal University", "Amity"])).toEqual({ Manipal: "Manipal University" });
    expect(carryOptionRenames(["Manipal", "Amity"], ["Amity", "Manipal"])).toEqual({});
    expect(carryOptionRenames(["Manipal", "Amity"], ["Manipal", "Amity", "Jain"])).toEqual({});
    expect(carryOptionRenames(["Manipal", "Amity"], ["Amity"])).toEqual({});
  });
  it("carries renames into the map", () => {
    expect(renameInOptionParents({ MBA: ["Manipal", "Amity"], BCA: ["Manipal"] }, { BCA: "BCA (Hons)" }, { Manipal: "Manipal University" }))
      .toEqual({ MBA: ["Manipal University", "Amity"], "BCA (Hons)": ["Manipal University"] });
  });
  it("keeps only the child's own options in the map, and a parent value that is gone stays tied", () => {
    expect(cleanOptionParents(["MBA", "BCA"], { MBA: ["Manipal", "Manipal", " Gone "], BCA: [], MCA: ["Jain"], x: "y" })).toEqual({ MBA: ["Manipal", "Gone"] });
    expect(cleanOptionParents(["MBA"], null)).toEqual({});
  });
  it("accepts as parent only another dropdown of the same record type that every record with the child has", () => {
    const child = { id: "c", type: "DROPDOWN", objectId: "lead", entityTypeId: null };
    expect(parentProblem(child, { id: "p", type: "SELECT", objectId: "lead", entityTypeId: null })).toBeNull();
    expect(parentProblem(child, null)).toMatch(/doesn't exist/);
    expect(parentProblem(child, child)).toMatch(/itself/);
    expect(parentProblem(child, { id: "p", type: "MULTI_SELECT", objectId: "lead", entityTypeId: null })).toMatch(/dropdown/);
    expect(parentProblem(child, { id: "p", type: "DROPDOWN", objectId: "opportunity", entityTypeId: null })).toMatch(/same record type/);
    expect(parentProblem(child, { id: "p", type: "DROPDOWN", objectId: "lead", entityTypeId: "type-1" })).toMatch(/only one type/);
    expect(parentProblem({ ...child, entityTypeId: "type-1" }, { id: "p", type: "DROPDOWN", objectId: "lead", entityTypeId: "type-1" })).toBeNull();
    expect(parentProblem({ ...child, type: "TEXT" }, { id: "p", type: "DROPDOWN", objectId: "lead", entityTypeId: null })).toMatch(/Only a dropdown/);
  });
  it("leaves out stored settings that no longer fit", () => {
    const rows = ruleFieldsFromRows([
      { id: "p", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal"] },
      { id: "c", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA"], dependency: { parentId: "p", optionParents: { MBA: ["Manipal"], Gone: ["Manipal"] } } },
      { id: "o", key: "orphan", label: "Orphan", type: "DROPDOWN", options: ["A"], dependency: { parentId: "deleted", optionParents: { A: ["x"] } } },
      { id: "n", key: "marks", label: "Marks", type: "NUMBER", ruleConfig: { minLength: 3, max: 100 } },
      { id: "t", key: "note", label: "Note", type: "BOOLEAN", ruleConfig: { minLength: 3 } },
    ]);
    expect(rows.map((row) => [row.key, row.rules, row.dependsOn])).toEqual([
      ["university", null, null],
      ["course", null, { parentId: "p", parentKey: "university", parentLabel: "University", optionParents: { MBA: ["Manipal"] } }],
      ["orphan", null, null],
      ["marks", { max: 100 }, null],
      ["note", null, null],
    ]);
  });
});

describe("saveCustomFieldValues holds every write to the rules", () => {
  const definitions = [
    { id: "f-university", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"], entityTypeId: null, isRequired: false, order: 1, ruleConfig: null, dependency: null },
    { id: "f-course", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA"], entityTypeId: null, isRequired: false, order: 2, ruleConfig: null, dependency: { parentId: "f-university", optionParents: { MBA: ["Manipal", "Amity"], MCA: ["Jain"] } } },
    { id: "f-roll", key: "roll", label: "Roll number", type: "TEXT", options: null, entityTypeId: null, isRequired: false, order: 3, ruleConfig: { minLength: 4, format: "DIGITS" }, dependency: null },
    { id: "f-city", key: "city", label: "City", type: "TEXT", options: null, entityTypeId: null, isRequired: false, order: 4, ruleConfig: null, dependency: null },
  ];
  let storedRows: Array<Record<string, unknown>> = [];
  const writes = () => dbMocks.execute.mock.calls.filter(([sql]) => /insert into "CustomFieldValue"/.test(String(sql))).map(([, args]) => (args as unknown[])[3]);
  const valueReads = () => dbMocks.query.mock.calls.filter(([sql]) => /from "CustomFieldValue" v/.test(String(sql))).length;

  beforeEach(() => {
    vi.clearAllMocks();
    storedRows = [];
    dbMocks.query.mockImplementation(async (sql: string) => (/from "CustomFieldValue" v/.test(sql) ? storedRows : definitions));
    dbMocks.execute.mockResolvedValue(1);
  });
  const value = (key: string, text: string) => ({ recordId: "lead-1", key, label: key, valueString: text, valueNumber: null, valueBoolean: null, valueDate: null, valueJson: null });

  it("refuses the whole write, before anything is written, with a message per field", async () => {
    const error: any = await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain", course: "MBA", roll: "12", city: "Pune" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(FieldRuleError);
    expect(error.fieldErrors).toEqual({ course: "“MBA” isn't a choice for Course when University is “Jain”.", roll: "Roll number must be at least 4 characters." });
    expect(error.message).toBe("“MBA” isn't a choice for Course when University is “Jain”. Roll number must be at least 4 characters.");
    expect(writes()).toEqual([]);
  });
  it("saves what fits, with the option's own spelling", async () => {
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "jain", course: "mca", roll: "1234" })).toEqual(["university", "course", "roll"]);
    expect(writes()).toEqual(["f-university", "f-course", "f-roll"]);
  });
  it("doesn't read the record's values when no field being written has a rule", async () => {
    await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { city: "Pune", university: "Jain" });
    expect(valueReads()).toBe(0);
    expect(writes()).toEqual(["f-university", "f-city"]);
  });
  it("lets an old value through when the write doesn't change it", async () => {
    storedRows = [value("roll", "ab"), value("university", "Jain"), value("course", "MBA")];
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { roll: "ab", course: "MBA", city: "Pune" })).toEqual(["course", "roll", "city"]);
    await expect(saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { roll: "abc" })).rejects.toBeInstanceOf(FieldRuleError);
  });
  it("leaves out only the refused value for a writer that skips invalid ones (public forms)", async () => {
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { roll: "12", city: "Pune" }, undefined, { skipInvalid: true })).toEqual(["city"]);
    expect(writes()).toEqual(["f-city"]);
  });
  it("checks nothing for the CRM's own writers", async () => {
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain", course: "MBA", roll: "12" }, undefined, { rules: { enforce: false } })).toEqual(["university", "course", "roll"]);
    expect(valueReads()).toBe(0);
  });
  it("doesn't check a dependency on a parent the writer can't see", async () => {
    storedRows = [value("university", "Jain")];
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { course: "MBA" }, undefined, { rules: { hiddenKeys: ["university"] } })).toEqual(["course"]);
    await expect(saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { course: "MBA" })).rejects.toBeInstanceOf(FieldRuleError);
  });
});
