import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Owner's answers 32 and 36 (25 Dec 2026):
//   32 -- an import, an API call or a bulk change that changes a parent dropdown without its dependent
//         dropdown is refused when the record's stored choice wouldn't belong any more; nothing is cleared;
//   36 -- the import preview counts the rows the run will refuse, by the same judgement the save makes.

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);

import { FieldRuleError, leftBehindChoices, type RuleField } from "@/lib/field-rules";
import { checkCustomFieldWrite, saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import { ImportFieldChecker, importFieldChecker } from "@/lib/server/import-field-check";
import { groupImportFailures, importRowFailureReason } from "@/lib/server/import-report";

const university: RuleField = { key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"] };
const course: RuleField = {
  key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call"],
  dependsOn: { parentId: "f-university", parentKey: "university", parentLabel: "University", optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"] } },
};
const specialisation: RuleField = { key: "specialisation", label: "Specialisation", type: "DROPDOWN", options: ["Finance", "Cloud"], dependsOn: { parentId: "f-course", parentKey: "course", parentLabel: "Course", optionParents: { Finance: ["MBA"], Cloud: ["BCA", "MCA"] } } };
const fields = [university, course, specialisation];
const stored = { university: "Manipal", course: "BCA", specialisation: "Cloud" };

describe("leftBehindChoices", () => {
  it("names the child a parent changed alone would leave with a choice that doesn't fit", () => {
    expect(leftBehindChoices({ fields, next: { university: "Jain" }, current: stored })).toEqual([{
      parentKey: "university", parentLabel: "University", childKey: "course", childLabel: "Course",
      message: "Course is “BCA”, which isn't a choice when University is “Jain”. Give a Course that fits in the same change, or empty it.",
    }]);
  });
  it("is quiet when the stored choice still fits, is always offered, or there is none", () => {
    expect(leftBehindChoices({ fields, next: { university: "Amity" }, current: { university: "Manipal", course: "MBA" } })).toEqual([]);
    expect(leftBehindChoices({ fields, next: { university: "Jain" }, current: { university: "Manipal", course: "Counselling call" } })).toEqual([]);
    expect(leftBehindChoices({ fields, next: { university: "Jain" }, current: { university: "Manipal" } })).toEqual([]);
    expect(leftBehindChoices({ fields, next: { university: "Jain" }, current: {} })).toEqual([]);
  });
  it("is quiet when the parent doesn't change, whatever the stored pair looks like", () => {
    const mismatched = { university: "Manipal", course: "MCA" }; // older than the dependency
    expect(leftBehindChoices({ fields, next: { university: "Manipal" }, current: mismatched })).toEqual([]);
    expect(leftBehindChoices({ fields, next: { roll: "1" }, current: mismatched })).toEqual([]);
  });
  it("leaves a write that sends the child too to the ordinary check", () => {
    expect(leftBehindChoices({ fields, next: { university: "Jain", course: "MCA" }, current: { university: "Manipal", course: "BCA" } })).toEqual([]);
    expect(leftBehindChoices({ fields, next: { university: "Jain", course: null }, current: { university: "Manipal", course: "BCA" } })).toEqual([]);
  });
  it("follows the chain: a child sent with its parent can leave its own child behind", () => {
    expect(leftBehindChoices({ fields, next: { university: "Amity", course: "MBA" }, current: stored }).map((item) => [item.parentKey, item.childKey])).toEqual([["course", "specialisation"]]);
    expect(leftBehindChoices({ fields, next: { university: "Jain", course: "MCA" }, current: stored })).toEqual([]);
    expect(leftBehindChoices({ fields, next: { university: "Jain", course: null }, current: stored })[0]?.message)
      .toBe("Specialisation is “Cloud”, which is only offered for some values of Course. Empty Specialisation in the same change, or keep Course.");
  });
  it("counts an emptied parent: the stored choice needs one", () => {
    expect(leftBehindChoices({ fields, next: { university: null }, current: { university: "Manipal", course: "BCA" } }).map((item) => item.childKey)).toEqual(["course"]);
  });
  it("says nothing about a pair in which one field is hidden from the writer", () => {
    expect(leftBehindChoices({ fields, next: { university: "Jain" }, current: stored, hiddenKeys: ["course"] })).toEqual([]);
    expect(leftBehindChoices({ fields, next: { university: "Jain" }, current: stored, hiddenKeys: ["university"] })).toEqual([]);
  });
});

describe("who is held to it", () => {
  it("imports, the API, connected apps and inbound webhooks", () => {
    for (const kind of ["IMPORT", "API_KEY", "APP", "INBOUND_WEBHOOK"] as const) expect(fieldRuleModeFor({ changeSource: { kind } }, "leads").refuseLeftBehindChoices, kind).toBe(true);
  });
  it("not a person's own edit, a form, an automation or a call outcome", () => {
    expect(fieldRuleModeFor({}, "leads").refuseLeftBehindChoices).toBe(false);
    for (const kind of ["USER", "WEB_FORM", "AUTOMATION", "SYSTEM", "TELEPHONY", "VOICE_BOT", "JOURNEY"] as const) expect(fieldRuleModeFor({ changeSource: { kind } }, "leads").refuseLeftBehindChoices, kind).toBe(false);
  });
  it("a bulk change of one field asks for it, and an automation can't be made to", () => {
    expect(fieldRuleModeFor({}, "leads", null, { holdPairs: true }).refuseLeftBehindChoices).toBe(true);
    expect(fieldRuleModeFor({ changeSource: { kind: "AUTOMATION" } }, "leads", null, { holdPairs: true })).toMatchObject({ enforce: false, refuseLeftBehindChoices: false });
  });
  it("the bulk change and the import's update pass it on; automations still save without rules", () => {
    const read = (path: string) => readFileSync(path, "utf8");
    expect(read("src/lib/server/bulk-field-update.ts")).toMatch(/holdPairs: true/);
    expect(read("src/lib/repositories/leads-postgres.ts")).toMatch(/fieldRuleModeFor\(user, "leads", null, \{ holdPairs: options\.holdPairs \}\)/);
    expect(read("src/lib/repositories/opportunities-postgres.ts")).toMatch(/holdPairs: options\.holdPairs/);
    expect(read("src/lib/repositories/automations-postgres.ts")).toMatch(/rules: \{ enforce: false \}/);
  });
});

const definitions = [
  { id: "f-university", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"], entityTypeId: null, isRequired: false, order: 1, ruleConfig: null, dependency: null },
  { id: "f-course", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call"], entityTypeId: null, isRequired: false, order: 2, ruleConfig: null, dependency: { parentId: "f-university", optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"] } } },
  { id: "f-roll", key: "roll", label: "Roll number", type: "TEXT", options: null, entityTypeId: null, isRequired: false, order: 3, ruleConfig: { minLength: 4, format: "DIGITS" }, dependency: null },
  { id: "f-marks", key: "marks", label: "Marks", type: "NUMBER", options: null, entityTypeId: null, isRequired: false, order: 4, ruleConfig: null, dependency: null },
];
const value = (recordId: string, key: string, text: string) => ({ recordId, key, label: key, valueString: text, valueNumber: null, valueBoolean: null, valueDate: null, valueJson: null });
const held = { enforce: true, refuseLeftBehindChoices: true };

describe("saveCustomFieldValues", () => {
  let storedRows: Array<Record<string, unknown>> = [];
  const writes = () => dbMocks.execute.mock.calls.filter(([sql]) => /insert into "CustomFieldValue"|delete from "CustomFieldValue"/.test(String(sql))).map(([, args]) => (args as unknown[])[3] ?? (args as unknown[])[2]);
  const valueReads = () => dbMocks.query.mock.calls.filter(([sql]) => /from "CustomFieldValue" v/.test(String(sql))).length;
  beforeEach(() => {
    vi.clearAllMocks();
    storedRows = [value("lead-1", "university", "Manipal"), value("lead-1", "course", "BCA")];
    dbMocks.query.mockImplementation(async (sql: string) => (/from "CustomFieldValue" v/.test(sql) ? storedRows : definitions));
    dbMocks.execute.mockResolvedValue(1);
  });

  it("refuses a parent changed alone for a writer held to it, with the reason on the parent, and writes nothing", async () => {
    const error: any = await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain", marks: 5 }, undefined, { rules: held }).catch((caught) => caught);
    expect(error).toBeInstanceOf(FieldRuleError);
    expect(error.fieldErrors).toEqual({ university: "Course is “BCA”, which isn't a choice when University is “Jain”. Give a Course that fits in the same change, or empty it." });
    expect(error.leftBehind).toEqual(["university"]);
    expect(error.message).toBe(error.fieldErrors.university);
    expect(writes()).toEqual([]);
  });
  it("lets the pair, an emptied child, or a parent whose child still fits go through", async () => {
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain", course: "MCA" }, undefined, { rules: held })).toEqual(["university", "course"]);
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain", course: "" }, undefined, { rules: held })).toEqual(["university", "course"]);
    storedRows = [value("lead-1", "university", "Manipal"), value("lead-1", "course", "MBA")];
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Amity" }, undefined, { rules: held })).toEqual(["university"]);
  });
  it("leaves the child as it is for a person, without reading anything, and for the CRM's own writers", async () => {
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain" }, undefined, { rules: { enforce: true, refuseLeftBehindChoices: false } })).toEqual(["university"]);
    expect(valueReads()).toBe(0);
    expect(await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain" }, undefined, { rules: { enforce: false, refuseLeftBehindChoices: true } })).toEqual(["university"]);
    expect(valueReads()).toBe(0);
  });
  it("reads the record only when the write touches a parent, a rule or a dependency", async () => {
    await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { marks: 7 }, undefined, { rules: held });
    expect(valueReads()).toBe(0);
    await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Manipal" }, undefined, { rules: held });
    expect(valueReads()).toBe(1);
  });
  it("keeps the ordinary refusal for a child sent with its parent, and says it is not a left-behind one", async () => {
    const error: any = await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, { university: "Jain", course: "BCA" }, undefined, { rules: held }).catch((caught) => caught);
    expect(error.fieldErrors).toEqual({ course: "“BCA” isn't a choice for Course when University is “Jain”." });
    expect(error.leftBehind).toEqual([]);
  });
});

describe("checkCustomFieldWrite: the save's judgement without the save", () => {
  const current = { university: "Manipal", course: "BCA", roll: "ab" };
  it("answers what the save would throw", async () => {
    dbMocks.query.mockImplementation(async (sql: string) => (/from "CustomFieldValue" v/.test(sql) ? [value("lead-1", "university", "Manipal"), value("lead-1", "course", "BCA"), value("lead-1", "roll", "ab")] : definitions));
    dbMocks.execute.mockResolvedValue(1);
    for (const values of [{ university: "Jain" }, { roll: "12" }, { course: "MCA" }, { university: "Amity", course: "MCA", roll: "x" }, { university: "Jain", course: "MCA", roll: "1234" }, { roll: "ab" }]) {
      const thrown: any = await saveCustomFieldValues("tenant-1", "LEAD", "lead-1", null, values, undefined, { rules: held }).then(() => null, (caught) => caught);
      const { refusal } = checkCustomFieldWrite({ definitions, values, current, mode: held });
      expect(refusal?.errors ?? null, JSON.stringify(values)).toEqual(thrown?.fieldErrors ?? null);
      expect(refusal?.leftBehind.map((item) => item.parentKey) ?? [], JSON.stringify(values)).toEqual(thrown?.leftBehind ?? []);
    }
  });
  it("gives the record's values afterwards, in their stored form, and leaves them alone when refused", () => {
    expect(checkCustomFieldWrite({ definitions, values: { university: "jain", course: "mca", marks: "42", roll: "" }, current, mode: held }).after).toEqual({ university: "Jain", course: "MCA", marks: 42 });
    expect(checkCustomFieldWrite({ definitions, values: { university: "Jain" }, current, mode: held }).after).toBe(current);
  });
  it("throws for a value of the wrong kind, as the save does", () => {
    expect(() => checkCustomFieldWrite({ definitions, values: { marks: "lots" }, current: {}, mode: held })).toThrow("CUSTOM_FIELD_VALUE_INVALID");
    expect(importRowFailureReason("CUSTOM_FIELD_VALUE_INVALID")).toBe("A custom field has a value of the wrong kind (for example text in a number field).");
  });
  it("checks nothing for a writer that isn't held, or without rules", () => {
    expect(checkCustomFieldWrite({ definitions, values: { university: "Jain", roll: "x" }, current, mode: { enforce: false } }).refusal).toBeNull();
    expect(checkCustomFieldWrite({ definitions: definitions.map((definition) => ({ ...definition, ruleConfig: null, dependency: null })), values: { university: "Jain", roll: "x" }, current, mode: held }).refusal).toBeNull();
  });
});

describe("the import preview's checker", () => {
  const importer = { id: "u1", tenantId: "tenant-1", role: { permissions: {} } };
  let storedRows: Array<Record<string, unknown>> = [];
  const valueReads = () => dbMocks.query.mock.calls.filter(([sql]) => /from "CustomFieldValue" v/.test(String(sql)));
  beforeEach(() => {
    vi.clearAllMocks();
    storedRows = [value("lead-1", "university", "Manipal"), value("lead-1", "course", "BCA"), value("lead-2", "university", "Jain"), value("lead-2", "course", "MCA")];
    dbMocks.query.mockImplementation(async (sql: string, args: unknown[]) => (/from "CustomFieldValue" v/.test(sql) ? storedRows.filter((row) => (args[2] as string[]).includes(String(row.recordId))) : definitions));
  });

  it("is made for leads and opportunities, not for activities or without a workspace", () => {
    expect(importFieldChecker(importer, "LEAD")).toBeInstanceOf(ImportFieldChecker);
    expect(importFieldChecker(importer, "OPPORTUNITY")).toBeInstanceOf(ImportFieldChecker);
    expect(importFieldChecker(importer, "ACTIVITY")).toBeNull();
    expect(importFieldChecker({ ...importer, tenantId: null }, "LEAD")).toBeNull();
  });
  it("judges a new row against nothing and an update against the record, with the run's message and a plain reason", async () => {
    const checker = importFieldChecker(importer, "LEAD")!;
    await checker.load(["lead-1", "lead-2"]);
    expect(await checker.check({ name: "New", customFields: { university: "Jain", course: "MCA", roll: "1234" } }, null)).toBeNull();
    expect(await checker.check({ name: "New", customFields: { roll: "12" } }, null)).toEqual({ message: "Roll number must be at least 4 characters.", reason: "Roll number must be at least 4 characters." });
    expect(await checker.check({ customFields: { university: "Jain" } }, "lead-1")).toEqual({
      message: "Course is “BCA”, which isn't a choice when University is “Jain”. Give a Course that fits in the same change, or empty it.",
      reason: "University would change, but the lead's Course doesn't belong to the new University",
    });
    expect(await checker.check({ customFields: { course: "BCA" } }, "lead-2")).toEqual({ message: "“BCA” isn't a choice for Course when University is “Jain”.", reason: "Course isn't a choice for its University" });
    expect(await checker.check({ customFields: { university: "Jain" } }, null)).toBeNull();
    expect(await checker.check({ name: "No custom columns" }, "lead-1")).toBeNull();
  });
  it("reads the stored values once for a batch, and judges a later row of the file against what an earlier one left", async () => {
    const checker = importFieldChecker(importer, "LEAD")!;
    await checker.load(["lead-1", "lead-2", "lead-1"]);
    expect(valueReads()).toHaveLength(1);
    expect(valueReads()[0][1]).toEqual(["tenant-1", "LEAD", ["lead-1", "lead-2"]]);
    // Row 1 moves lead-1 to Jain with a course that fits; row 2 then changes the course alone.
    expect(await checker.check({ customFields: { university: "Jain", course: "MCA" } }, "lead-1")).toBeNull();
    await checker.load(["lead-1"]);
    expect(valueReads()).toHaveLength(1);
    expect((await checker.check({ customFields: { course: "BCA" } }, "lead-1"))?.message).toBe("“BCA” isn't a choice for Course when University is “Jain”.");
    // A refused row leaves nothing behind.
    await checker.load(["lead-2"]);
    expect(await checker.check({ customFields: { university: "Manipal" } }, "lead-2")).not.toBeNull();
    expect(await checker.check({ customFields: { course: "MCA" } }, "lead-2")).toBeNull();
  });
  it("reads no stored values in a workspace without rules, and still stops a value of the wrong kind", async () => {
    dbMocks.query.mockImplementation(async (sql: string) => (/from "CustomFieldValue" v/.test(sql) ? storedRows : definitions.map((definition) => ({ ...definition, ruleConfig: null, dependency: null }))));
    const checker = importFieldChecker(importer, "LEAD")!;
    await checker.load(["lead-1"]);
    expect(valueReads()).toHaveLength(0);
    expect(await checker.check({ customFields: { university: "Jain", roll: "x" } }, "lead-1")).toBeNull();
    await expect(checker.check({ customFields: { marks: "lots" } }, "lead-1")).rejects.toThrow("CUSTOM_FIELD_VALUE_INVALID");
  });
  it("drops what the importer can't change before judging, as the run does", async () => {
    const limited = { ...importer, role: { permissions: { fieldPermissions: { leads: { university: "readonly" } } } } };
    const checker = importFieldChecker(limited, "LEAD")!;
    await checker.load(["lead-1"]);
    expect(await checker.check({ customFields: { university: "Jain" } }, "lead-1")).toBeNull();
  });
});

describe("groupImportFailures", () => {
  it("groups by reason, most rows first, with a few example rows and their own messages", () => {
    const groups = groupImportFailures([
      { row: 2, message: "Roll number must be at least 4 characters." },
      { row: 3, message: "Course is “BCA”, which isn't a choice when University is “Jain”.", reason: "University would change, but the lead's Course doesn't belong to the new University" },
      { row: 5, message: "Course is “MBA”, which isn't a choice when University is “Jain”.", reason: "University would change, but the lead's Course doesn't belong to the new University" },
      { row: 6, message: "Course is “BCA”, which isn't a choice when University is “Jain”.", reason: "University would change, but the lead's Course doesn't belong to the new University" },
      { row: 9, message: "Course is “BCA”, which isn't a choice when University is “Amity”.", reason: "University would change, but the lead's Course doesn't belong to the new University" },
    ]);
    expect(groups.map((group) => [group.reason, group.count, group.examples.map((item) => item.row)])).toEqual([
      ["University would change, but the lead's Course doesn't belong to the new University", 4, [3, 5, 6]],
      ["Roll number must be at least 4 characters.", 1, [2]],
    ]);
    expect(groups[0].examples[1].message).toBe("Course is “MBA”, which isn't a choice when University is “Jain”.");
    expect(groups.reduce((total, group) => total + group.count, 0)).toBe(5);
    expect(groupImportFailures([])).toEqual([]);
  });
});
