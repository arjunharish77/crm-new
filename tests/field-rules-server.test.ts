import { beforeEach, describe, expect, it, vi } from "vitest";

// MH-18 (25 Dec 2026): who is held to the field rules, what an admin's save of a field does to
// them, and the check a form submission gets before anything is written.

const dbMocks = vi.hoisted(() => ({
  query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryOneAsSystem: vi.fn(), queryAsSystem: vi.fn(), executeAsSystem: vi.fn(),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));
vi.mock("@/lib/db/query", () => dbMocks);
const audit = vi.hoisted(() => ({ writeAuditRow: vi.fn() }));
vi.mock("@/lib/server/audit-write", () => audit);

import { FieldRuleSettingsError } from "@/lib/field-rules";
import { fieldRuleModeFor, formAnswerRuleErrors, syncFieldRuleSettings, touchesFieldRules } from "@/lib/server/field-rules";

describe("fieldRuleModeFor", () => {
  const person = { role: { permissions: { fieldPermissions: { leads: { university: "hidden", course: "readonly" } } } } };
  it("holds people and outside systems to the rules", () => {
    // A person's own edit is not held to answer 32 (a parent dropdown changed alone): the screens clear the child.
    expect(fieldRuleModeFor(person, "leads")).toEqual({ enforce: true, hiddenKeys: ["university"], refuseLeftBehindChoices: false });
    for (const kind of ["USER", "API_KEY", "APP", "INBOUND_WEBHOOK", "IMPORT", "WEB_FORM"] as const) {
      expect(fieldRuleModeFor({ changeSource: { kind } }, "leads").enforce, kind).toBe(true);
    }
  });
  it("doesn't refuse the CRM's own writes", () => {
    for (const kind of ["AUTOMATION", "JOURNEY", "VOICE_BOT", "SYSTEM", "TELEPHONY", "DEMO_DATA", "ASSIGNMENT_RULE"] as const) {
      expect(fieldRuleModeFor({ changeSource: { kind } }, "opportunities", "type-1").enforce, kind).toBe(false);
    }
  });
  it("reads hidden fields per opportunity type", () => {
    const user = { permissionTemplates: [{ permissions: { fieldPermissions: { "opportunity:type-1": { campus: "hidden" } } } }] };
    expect(fieldRuleModeFor(user, "opportunities", "type-1").hiddenKeys).toEqual(["campus"]);
    expect(fieldRuleModeFor(user, "opportunities", "type-2").hiddenKeys).toEqual([]);
  });
});

describe("touchesFieldRules", () => {
  it("is true only for a save that can change rules, a dependency or option names", () => {
    expect(touchesFieldRules({ label: "Course", required: true, order: 3 })).toBe(false);
    expect(touchesFieldRules({ label: "Course", rules: undefined, dependsOn: undefined })).toBe(false);
    expect(touchesFieldRules({ options: ["a"] })).toBe(true);
    expect(touchesFieldRules({ type: "TEXT" })).toBe(true);
    expect(touchesFieldRules({ rules: null })).toBe(true);
    expect(touchesFieldRules({ dependsOn: null })).toBe(true);
  });
});

describe("syncFieldRuleSettings", () => {
  const admin = { id: "admin-1", tenantId: "tenant-1" };
  const tx = { query: vi.fn() } as any;
  const university = { id: "f-university", objectId: "obj-lead", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity"], entityTypeId: null };
  const course = { id: "f-course", objectId: "obj-lead", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA"], entityTypeId: null };
  const campus = { id: "f-campus", objectId: "obj-lead", key: "campus", label: "Campus", type: "DROPDOWN", options: ["North"], entityTypeId: null };
  const roll = { id: "f-roll", objectId: "obj-lead", key: "roll", label: "Roll number", type: "TEXT", options: null, entityTypeId: null };
  let fieldsById: Record<string, any> = {};
  let dependencies: any[] = [];
  let rules: Record<string, unknown> = {};
  let objectName = "lead";
  const statements = () => dbMocks.execute.mock.calls.map(([sql, args]) => [String(sql).replace(/\s+/g, " ").trim().split(" ").slice(0, 3).join(" "), args]);
  const run = (field: any, input: Record<string, unknown>, before: any = field) => syncFieldRuleSettings(admin, "tenant-1", before, field, input, tx);

  beforeEach(() => {
    vi.clearAllMocks();
    fieldsById = { [university.id]: university, [course.id]: course, [campus.id]: campus, [roll.id]: roll };
    dependencies = [];
    rules = {};
    objectName = "lead";
    dbMocks.queryOne.mockImplementation(async (sql: string, args: unknown[]) => {
      if (/from "ObjectDefinition"/.test(sql)) return { name: objectName };
      if (/from "FieldValidationRule"/.test(sql)) return rules[String(args[1])] ? { config: rules[String(args[1])] } : null;
      return fieldsById[String(args[1])] ?? null;
    });
    dbMocks.query.mockImplementation(async () => dependencies);
    dbMocks.execute.mockResolvedValue(1);
  });

  it("stores rules cleaned for the field's type, and writes an audit row", async () => {
    await run(roll, { rules: { minLength: "4", format: "DIGITS", max: 9 } });
    expect(statements()).toEqual([
      ['delete from "FieldValidationRule"', ["tenant-1", "f-roll"]],
      ['insert into "FieldValidationRule"', [expect.any(String), "tenant-1", "f-roll", JSON.stringify({ minLength: 4, format: "DIGITS" })]],
    ]);
    expect(audit.writeAuditRow).toHaveBeenCalledWith(admin, expect.objectContaining({ action: "UPDATE", entityType: "FIELD_RULES", entityId: "f-roll", before: { rules: null, dependsOn: null }, after: { rules: { minLength: 4, format: "DIGITS" }, dependsOn: null } }), tx);
  });
  it("writes nothing when the settings are the same, whatever order the keys come in", async () => {
    rules[roll.id] = { format: "DIGITS", minLength: 4 };
    await run(roll, { rules: { minLength: 4, format: "DIGITS" } });
    expect(statements()).toEqual([]);
    expect(audit.writeAuditRow).not.toHaveBeenCalled();
  });
  it("refuses rules that can't be saved, and rules on a type that has none", async () => {
    await expect(run(roll, { rules: { minLength: 9, maxLength: 2 } })).rejects.toBeInstanceOf(FieldRuleSettingsError);
    await expect(run(course, { rules: { minLength: 3 } })).rejects.toThrow(/can't have rules/);
    expect(statements()).toEqual([]);
  });
  it("stores a dependency with only the child's own options", async () => {
    await run(course, { dependsOn: { parentId: "f-university", optionParents: { MBA: ["Manipal", "Amity"], Gone: ["Manipal"] } } });
    expect(statements()).toEqual([
      ['delete from "FieldDependencyRule"', ["tenant-1", "f-course"]],
      ['insert into "FieldDependencyRule"', [expect.any(String), "tenant-1", "f-university", "f-course", JSON.stringify({ optionParents: { MBA: ["Manipal", "Amity"] } })]],
    ]);
  });
  it("refuses a parent that isn't a dropdown of the same record type, itself, or a loop", async () => {
    await expect(run(course, { dependsOn: { parentId: "f-roll" } })).rejects.toThrow(/only depend on a dropdown/);
    await expect(run(course, { dependsOn: { parentId: "f-course" } })).rejects.toThrow(/itself/);
    await expect(run(course, { dependsOn: { parentId: "missing" } })).rejects.toThrow(/doesn't exist/);
    fieldsById["f-other"] = { ...university, id: "f-other", objectId: "obj-opportunity" };
    await expect(run(course, { dependsOn: { parentId: "f-other" } })).rejects.toThrow(/same record type/);
    // university depends on campus, campus depends on course: course can't depend on university.
    dependencies = [
      { id: "d1", sourceFieldId: "f-campus", targetFieldId: "f-university", condition: { optionParents: {} } },
      { id: "d2", sourceFieldId: "f-course", targetFieldId: "f-campus", condition: { optionParents: {} } },
    ];
    await expect(run(course, { dependsOn: { parentId: "f-university" } })).rejects.toThrow(/can't depend on each other/);
    expect(statements().filter(([text]) => String(text).startsWith("insert"))).toEqual([]);
  });
  it("refuses rules and dependencies on activity fields", async () => {
    objectName = "activity";
    await expect(run(roll, { rules: { minLength: 2 } })).rejects.toThrow(/lead, opportunity and application fields only/);
    await expect(run(course, { dependsOn: { parentId: "f-university" } })).rejects.toThrow(/lead, opportunity and application fields only/);
  });
  it("carries a reworded parent option into the children's maps, and leaves a removed one tied", async () => {
    dependencies = [{ id: "d1", sourceFieldId: "f-university", targetFieldId: "f-course", condition: { optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"] } } }];
    const reworded = { ...university, options: ["Manipal University", "Amity"] };
    fieldsById[university.id] = reworded;
    await run(reworded, { options: reworded.options }, university);
    expect(statements()).toEqual([['update "FieldDependencyRule" set', ["tenant-1", "d1", JSON.stringify({ optionParents: { MBA: ["Manipal University", "Amity"], BCA: ["Manipal University"] } })]]]);
    vi.clearAllMocks();
    dbMocks.execute.mockResolvedValue(1);
    const shorter = { ...university, options: ["Amity"] };
    fieldsById[university.id] = shorter;
    await run(shorter, { options: shorter.options }, university);
    expect(statements()).toEqual([]);
  });
  it("moves a reworded child option's ties to its new name and drops a removed option's", async () => {
    dependencies = [{ id: "d1", sourceFieldId: "f-university", targetFieldId: "f-course", condition: { optionParents: { MBA: ["Manipal"], BCA: ["Amity"] } } }];
    const reworded = { ...course, options: ["MBA", "BCA (Hons)"] };
    fieldsById[course.id] = reworded;
    await run(reworded, { options: reworded.options }, course);
    expect(statements()[1]).toEqual(['insert into "FieldDependencyRule"', [expect.any(String), "tenant-1", "f-university", "f-course", JSON.stringify({ optionParents: { MBA: ["Manipal"], "BCA (Hons)": ["Amity"] } })]]);
    vi.clearAllMocks();
    dbMocks.execute.mockResolvedValue(1);
    const shorter = { ...course, options: ["MBA"] };
    fieldsById[course.id] = shorter;
    await run(shorter, { options: shorter.options }, course);
    expect(statements()[1]).toEqual(['insert into "FieldDependencyRule"', [expect.any(String), "tenant-1", "f-university", "f-course", JSON.stringify({ optionParents: { MBA: ["Manipal"] } })]]);
  });
  it("drops what a new type can't carry", async () => {
    dependencies = [
      { id: "d1", sourceFieldId: "f-university", targetFieldId: "f-course", condition: { optionParents: { MBA: ["Manipal"] } } },
      { id: "d2", sourceFieldId: "f-course", targetFieldId: "f-campus", condition: { optionParents: { North: ["MBA"] } } },
    ];
    rules[course.id] = { minLength: 3 };
    const asText = { ...course, type: "TEXT", options: null };
    fieldsById[course.id] = asText;
    await run(asText, { type: "TEXT" }, course);
    expect(statements()).toEqual([
      ['delete from "FieldDependencyRule"', ["tenant-1", "d2"]],
      ['delete from "FieldDependencyRule"', ["tenant-1", "f-course"]],
    ]);
  });
});

describe("formAnswerRuleErrors", () => {
  const definitions = [
    { id: "f-university", object: "lead", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Jain"], ruleConfig: null, dependency: null },
    { id: "f-course", object: "lead", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "MCA"], ruleConfig: null, dependency: { parentId: "f-university", optionParents: { MBA: ["Manipal"], MCA: ["Jain"] } } },
    { id: "f-roll", object: "lead", key: "roll", label: "Roll number", type: "TEXT", options: null, ruleConfig: { format: "DIGITS", message: "Digits only, please." }, dependency: null },
    // The same key on another record type is another field: its rule isn't the lead's.
    { id: "f-opp-roll", object: "opportunity", key: "roll", label: "Roll number", type: "TEXT", options: null, ruleConfig: { minLength: 50 }, dependency: null },
  ];
  const formFields = [
    { id: "q1", label: "University", mapping: "lead.university" },
    { id: "q2", label: "Course", mapping: "lead.course" },
    { id: "q3", label: "Roll", mapping: "roll", sourceModule: "lead" },
    { id: "q4", label: "Anything else", mapping: "task.title" },
  ];
  beforeEach(() => { vi.clearAllMocks(); dbMocks.query.mockResolvedValue(definitions); });

  it("names the question for each answer that breaks a rule", async () => {
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q1: "Jain", q2: "MBA", q3: "12a", q4: "x" })).toEqual({
      q2: "“MBA” isn't a choice for Course when University is “Jain”.",
      q3: "Digits only, please.",
    });
  });
  it("judges a dependent choice only against an answer on the same form", async () => {
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q2: "MBA", q3: "123" })).toEqual({});
  });
  // Owner, 26 Dec 2026: with the questions shown for these answers, a dependent choice whose parent
  // question is shown and left empty is refused beside the child question.
  it("refuses a dependent choice whose parent question is shown and unanswered", async () => {
    const shown = new Set(["q1", "q2", "q3", "q4"]);
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q2: "MBA", q3: "123" }, undefined, shown)).toEqual({
      q2: "Choose University first: “MBA” is only offered for some of its choices.",
    });
    // The parent hidden by a condition, or not a question of the form: judged as before.
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q2: "MBA" }, undefined, new Set(["q2", "q3"]))).toEqual({});
    expect(await formAnswerRuleErrors("tenant-1", formFields.filter((field) => field.id !== "q1"), { q2: "MBA" }, undefined, shown)).toEqual({});
    // A pair is still judged as a pair, with its own message.
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q1: "Jain", q2: "MBA" }, undefined, shown)).toEqual({ q2: "“MBA” isn't a choice for Course when University is “Jain”." });
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q1: "Manipal", q2: "MBA" }, undefined, shown)).toEqual({});
  });
  it("lets a choice that is always offered through without its parent", async () => {
    dbMocks.query.mockResolvedValue(definitions.map((definition) => (definition.id === "f-course" ? { ...definition, options: ["MBA", "MCA", "Counselling call"] } : definition)));
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q2: "Counselling call" }, undefined, new Set(["q1", "q2"]))).toEqual({});
  });
  it("reads nothing more for a workspace without rules", async () => {
    dbMocks.query.mockResolvedValue(definitions.map((definition) => ({ ...definition, ruleConfig: null, dependency: null })));
    expect(await formAnswerRuleErrors("tenant-1", formFields, { q1: "Jain", q2: "MBA", q3: "12a" })).toEqual({});
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
  });
});
