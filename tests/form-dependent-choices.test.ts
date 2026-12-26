import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RuleField } from "@/lib/field-rules";
import {
  formChoicesFor, formChoicesMissingParent, formClearedNotice, formDependentChoices, formNoChoicesWarning, formParentValuesWithoutChoices, formQuestionsNotNeeded,
  settleDependentAnswers,
} from "@/lib/forms/dependent-choices";
import { checkFormSubmission, checkFormValues, formVisibility, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";

// Dependent dropdowns on a published form (owner's answer 31): the browser filters the child's
// choices by the parent's answer and clears the child when the parent changes, with nothing in its
// data that the form doesn't already show.

const university: RuleField = { key: "university", label: "University (CRM name)", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain", "Secret Partner"] };
const course: RuleField = {
  key: "course", label: "Course (CRM name)", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call", "Partner only"],
  dependsOn: { parentId: "f-uni", parentKey: "university", parentLabel: "University (CRM name)", optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"], "Partner only": ["Secret Partner"], Hidden: ["Manipal"] } },
};
const specialisation: RuleField = {
  key: "specialisation", label: "Specialisation", type: "DROPDOWN", options: ["Finance", "Marketing", "Cloud"],
  dependsOn: { parentId: "f-course", parentKey: "course", parentLabel: "Course", optionParents: { Finance: ["MBA"], Marketing: ["MBA"], Cloud: ["BCA", "MCA"] } },
};
const definitions = { lead: [university, course, specialisation] };

const uniQuestion: FormFieldLike = { id: "q_uni", label: "Which university?", type: "SELECT", mapping: "lead.university", options: ["Manipal", "Amity", "Jain"] };
const courseQuestion: FormFieldLike = { id: "q_course", label: "Which course?", type: "SELECT", mapping: "lead.course", options: ["MBA", "BCA", "MCA", "Counselling call", "Partner only"], required: true };
const specQuestion: FormFieldLike = { id: "q_spec", label: "Specialisation", type: "RADIO", mapping: "lead.specialisation", options: ["Finance", "Marketing", "Cloud"] };
const nameQuestion: FormFieldLike = { id: "q_name", label: "Name", type: "TEXT", mapping: "lead.name" };
const fields = [nameQuestion, uniQuestion, courseQuestion, specQuestion];
const layout: FormLayout = { fields };
const everything = { has: () => true };
const names = (result: { options: Array<{ value: string }> }) => result.options.map((option) => option.value);

describe("what the browser is given", () => {
  const choices = formDependentChoices(fields, definitions);

  it("covers a child and a parent that are both on the form, by question id", () => {
    expect(Object.keys(choices).sort()).toEqual(["q_course", "q_spec"]);
    expect(choices.q_course.parentFieldIds).toEqual(["q_uni"]);
    expect(choices.q_spec.parentFieldIds).toEqual(["q_course"]);
  });

  it("holds only the options and parent values the form lists", () => {
    expect(choices.q_course.parentValues).toEqual(["Manipal", "Amity", "Jain"]);
    expect(choices.q_course.optionParents).toEqual({ MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"], "Partner only": [] });
    const sent = JSON.stringify(choices);
    // A parent value the form doesn't offer, an option the form doesn't offer, and the CRM's own
    // names for the fields never reach the browser.
    expect(sent).not.toContain("Secret Partner");
    expect(sent).not.toContain("Hidden");
    expect(sent).not.toContain("CRM name");
    expect(sent).not.toContain("university");
  });

  it("is empty when the parent isn't a question of the form, or nothing is tied", () => {
    expect(formDependentChoices([nameQuestion, courseQuestion], definitions)).toEqual({});
    expect(formDependentChoices(fields, { lead: [university, { ...course, dependsOn: null }] })).toEqual({});
    expect(formDependentChoices(fields, {})).toEqual({});
    // A question with several answers, or free text, is never filtered.
    expect(formDependentChoices([uniQuestion, { ...courseQuestion, type: "MULTI_SELECT" }], definitions)).toEqual({});
    expect(formDependentChoices([uniQuestion, { ...courseQuestion, type: "TEXT" }], definitions)).toEqual({});
  });

  it("does not pair a lead question with an opportunity question of the same key", () => {
    const other = { ...uniQuestion, id: "q_opp_uni", mapping: "opportunity.university", sourceModule: "opportunity" };
    expect(formDependentChoices([other, courseQuestion], definitions)).toEqual({});
  });

  it("pairs per opportunity type when the form asks the parent once per type", () => {
    const opportunity = { opportunity: [university, course] };
    const parentA = { ...uniQuestion, id: "p_a", mapping: "opportunity.university", sourceModule: "opportunity", opportunityTypeId: "type-a" };
    const parentB = { ...uniQuestion, id: "p_b", mapping: "opportunity.university", sourceModule: "opportunity", opportunityTypeId: "type-b", options: ["Jain"] };
    const child = { ...courseQuestion, mapping: "opportunity.course", sourceModule: "opportunity", opportunityTypeId: "type-a" };
    const built = formDependentChoices([parentA, parentB, child], opportunity);
    expect(built.q_course.parentFieldIds).toEqual(["p_a"]);
    const forAll = formDependentChoices([parentA, parentB, { ...child, opportunityTypeId: undefined }], opportunity);
    expect(forAll.q_course.parentFieldIds).toEqual(["p_a", "p_b"]);
  });

  it("counts a preset value of a hidden parent as shown", () => {
    const preset = { id: "q_uni", label: "University", type: "HIDDEN", mapping: "lead.university", defaultValue: "amity" };
    const built = formDependentChoices([preset, courseQuestion], definitions);
    expect(built.q_course.parentValues).toEqual(["amity"]);
    expect(built.q_course.optionParents.MBA).toEqual(["amity"]);
    expect(names(formChoicesFor(courseQuestion, built, [preset, courseQuestion], everything, { q_uni: "amity" }))).toEqual(["MBA", "Counselling call"]);
  });
});

describe("the choices offered", () => {
  const choices = formDependentChoices(fields, definitions);

  it("offers only what is always offered until the parent is chosen, and says so in the form's own words", () => {
    const offered = formChoicesFor(courseQuestion, choices, fields, everything, {});
    expect(names(offered)).toEqual(["Counselling call"]);
    expect(offered.help).toBe("Choose Which university? first to see its choices.");
  });

  it("follows the parent's answer, whatever its capitals", () => {
    expect(names(formChoicesFor(courseQuestion, choices, fields, everything, { q_uni: "Manipal" }))).toEqual(["MBA", "BCA", "Counselling call"]);
    expect(names(formChoicesFor(courseQuestion, choices, fields, everything, { q_uni: " jain " }))).toEqual(["MCA", "Counselling call"]);
    expect(formChoicesFor(courseQuestion, choices, fields, everything, { q_uni: "Jain" }).help).toBeUndefined();
  });

  it("never offers an option tied only to a parent value the form doesn't list", () => {
    for (const value of ["Manipal", "Amity", "Jain"]) expect(names(formChoicesFor(courseQuestion, choices, fields, everything, { q_uni: value }))).not.toContain("Partner only");
  });

  it("says when the parent's answer has no choices at all", () => {
    const offered = formChoicesFor(specQuestion, choices, fields, everything, { q_course: "Counselling call" });
    expect(offered.options).toEqual([]);
    expect(offered.help).toBe("There are no choices for this Which course?.");
  });

  it("offers everything when the parent question is not shown, can't be answered and is empty, or holds a value the form doesn't list", () => {
    const all = ["MBA", "BCA", "MCA", "Counselling call", "Partner only"];
    expect(names(formChoicesFor(courseQuestion, choices, fields, { has: (id: string) => id !== "q_uni" }, { q_uni: "Jain" }))).toEqual(all);
    const hiddenParent = [{ ...uniQuestion, type: "HIDDEN" }, courseQuestion];
    expect(names(formChoicesFor(courseQuestion, choices, hiddenParent, everything, {}))).toEqual(all);
    expect(names(formChoicesFor(courseQuestion, choices, fields, everything, { q_uni: "Some other university" }))).toEqual(all);
    expect(names(formChoicesFor(courseQuestion, choices, fields, everything, { q_uni: ["Manipal"] }))).toEqual(all);
  });

  it("leaves a question that depends on nothing as it is", () => {
    expect(names(formChoicesFor(uniQuestion, choices, fields, everything, {}))).toEqual(["Manipal", "Amity", "Jain"]);
    expect(names(formChoicesFor(courseQuestion, null, fields, everything, {}))).toHaveLength(5);
  });
});

describe("clearing a choice that no longer belongs", () => {
  const choices = formDependentChoices(fields, definitions);

  it("keeps a pair that fits", () => {
    const values = { q_uni: "Manipal", q_course: "BCA", q_spec: "Cloud" };
    const settled = settleDependentAnswers(layout, choices, values);
    expect(settled.values).toBe(values);
    expect(settled.cleared).toEqual([]);
  });

  it("clears the child, and what hangs on it, when the parent changes", () => {
    const settled = settleDependentAnswers(layout, choices, { q_name: "Asha", q_uni: "Jain", q_course: "BCA", q_spec: "Cloud" });
    // Cloud belongs to MCA as well, but Course is empty now and Cloud is not offered without one.
    expect(settled.values).toEqual({ q_name: "Asha", q_uni: "Jain" });
    expect(settled.cleared).toEqual([{ fieldId: "q_course", causeId: "q_uni" }, { fieldId: "q_spec", causeId: "q_course" }]);
  });

  it("clears the child when the parent is emptied, but keeps a choice that is always offered", () => {
    expect(settleDependentAnswers(layout, choices, { q_uni: "", q_course: "MBA" }).values).toEqual({ q_uni: "" });
    const kept = { q_course: "Counselling call" };
    expect(settleDependentAnswers(layout, choices, kept).values).toBe(kept);
  });

  it("leaves an answer that is no option at all to the form's own check", () => {
    const values = { q_uni: "Jain", q_course: "Not a course" };
    expect(settleDependentAnswers(layout, choices, values).values).toBe(values);
  });

  it("does nothing on a form without dependent dropdowns", () => {
    const values = { q_uni: "Jain", q_course: "BCA" };
    expect(settleDependentAnswers(layout, {}, values).values).toBe(values);
    expect(settleDependentAnswers(layout, undefined, values).values).toBe(values);
  });

  it("works for a child that is hidden until its parent is chosen", () => {
    const hiddenUntilChosen: FormFieldLike = { ...courseQuestion, logic: { action: "SHOW", fieldId: "q_uni", operator: "not_equals", value: "" } };
    const form: FormLayout = { fields: [uniQuestion, hiddenUntilChosen] };
    const built = formDependentChoices(form.fields, definitions);
    // Chosen, then the parent changes: the old course goes, the question stays with the new choices.
    const changed = settleDependentAnswers(form, built, { q_uni: "Jain", q_course: "BCA" });
    expect(changed.values).toEqual({ q_uni: "Jain" });
    const shown = formVisibility(form, changed.values).fieldIds;
    expect(shown.has("q_course")).toBe(true);
    expect(names(formChoicesFor(hiddenUntilChosen, built, form.fields, shown, changed.values))).toEqual(["MCA", "Counselling call"]);
    // The parent emptied: the course is hidden, and its old answer does not come back with it.
    const emptied = settleDependentAnswers(form, built, { q_uni: "", q_course: "BCA" });
    expect(emptied.values).toEqual({ q_uni: "" });
  });

  it("puts the notice in the form's own words", () => {
    expect(formClearedNotice("Which course?", "Which university?")).toBe("Which course? was cleared because Which university? changed.");
    expect(formClearedNotice("", undefined)).toBe("Your answer was cleared because an earlier answer changed.");
  });
});

// A submission sent past the browser with a dependent choice and no answer for its parent (owner,
// 26 Dec 2026): refused when the parent's question is on the form and shown.
describe("a dependent choice sent without its parent's answer", () => {
  const missing = (values: Record<string, unknown>, formFields = fields, shown: { has(id: string): boolean } = everything) => formChoicesMissingParent(formFields, definitions, shown, values);

  it("is refused beside the child question, in the form's own words", () => {
    expect(missing({ q_name: "Asha", q_course: "MCA" })).toEqual({ q_course: "Choose Which university? first: “MCA” is only offered for some of its choices." });
    // Capitals and spaces don't make it another choice.
    expect(Object.keys(missing({ q_course: " mca " }))).toEqual(["q_course"]);
    // The CRM's own name for the field is not in the message.
    expect(JSON.stringify(missing({ q_course: "MCA" }))).not.toContain("CRM name");
  });

  it("is refused for a question that is typed, not chosen, too", () => {
    const typed = [uniQuestion, { ...courseQuestion, type: "TEXT", options: undefined }];
    expect(Object.keys(missing({ q_course: "MCA" }, typed))).toEqual(["q_course"]);
  });

  it("is fine for a choice that is always offered", () => {
    expect(missing({ q_course: "Counselling call" })).toEqual({});
  });

  it("is judged as a pair, not here, once the parent is answered", () => {
    expect(missing({ q_uni: "Amity", q_course: "MCA" })).toEqual({});
    expect(missing({ q_uni: "Jain", q_course: "MCA" })).toEqual({});
  });

  it("is judged as before when the form doesn't ask the parent, or hides it", () => {
    expect(missing({ q_course: "MCA" }, [nameQuestion, courseQuestion])).toEqual({});
    expect(missing({ q_course: "MCA" }, fields, { has: (id) => id !== "q_uni" })).toEqual({});
    // A parent nobody can answer on the form (a hidden or read-only question) counts as not asked:
    // the browser offers every choice there too.
    expect(missing({ q_course: "MCA" }, [{ ...uniQuestion, type: "HIDDEN" }, courseQuestion])).toEqual({});
    expect(missing({ q_course: "MCA" }, [{ ...uniQuestion, type: "FORMULA" }, courseQuestion])).toEqual({});
  });

  it("reaches down a chain one step at a time", () => {
    // Specialisation depends on Course; Course is on the form, shown and empty.
    expect(missing({ q_uni: "Manipal", q_spec: "Finance" })).toEqual({ q_spec: "Choose Which course? first: “Finance” is only offered for some of its choices." });
    expect(missing({ q_uni: "Manipal", q_course: "MBA", q_spec: "Finance" })).toEqual({});
  });

  it("leaves alone what isn't a dependent dropdown, several answers, and an answer to another record", () => {
    expect(missing({ q_name: "MCA", q_uni: "" })).toEqual({});
    expect(missing({ q_course: ["MCA"] })).toEqual({});
    expect(missing({ q_course: "MCA" }, [{ ...uniQuestion, mapping: "opportunity.university" }, courseQuestion])).toEqual({});
    expect(formChoicesMissingParent(fields, {}, everything, { q_course: "MCA" })).toEqual({});
  });

  it("agrees with what the browser offers: a choice it offers with the parent empty is never refused", () => {
    const choices = formDependentChoices(fields, definitions);
    const shown = formVisibility(layout, {}).fieldIds;
    const offered = names(formChoicesFor(courseQuestion, choices, fields, shown, {}));
    for (const option of ["MBA", "BCA", "MCA", "Counselling call", "Partner only"]) {
      expect(Object.keys(missing({ q_course: option }, fields, shown)).length === 0).toBe(offered.includes(option));
    }
  });
});

// A compulsory dependent question with nothing to choose for the parent's answer (owner, 26 Dec 2026):
// skipped for that submission, by one function for the browser and the server.
describe("a dependent question with no choices for the parent's answer", () => {
  // Course without the choice that is always offered: Amity has nothing to choose on this form.
  const strictCourse: FormFieldLike = { ...courseQuestion, options: ["BCA", "MCA"], required: true };
  const strictSpec: FormFieldLike = { ...specQuestion, options: ["Cloud"], required: true };
  const strictFields = [nameQuestion, uniQuestion, strictCourse, strictSpec];
  const strictLayout: FormLayout = { fields: strictFields };
  const choices = formDependentChoices(strictFields, definitions);
  const notNeeded = (values: Record<string, unknown>, form = strictLayout, given = choices) => formQuestionsNotNeeded(form, given, values);

  it("is not needed, and says why in a line", () => {
    expect(notNeeded({ q_uni: "Amity" }).q_course).toBe("Not needed: there are no choices for “Amity”.");
    // The line names the answer as the form words it.
    const worded = { fields: [{ ...uniQuestion, options: [{ value: "Amity", label: "Amity University" }, "Manipal", "Jain"] }, strictCourse] };
    expect(notNeeded({ q_uni: "Amity" }, worded, formDependentChoices(worded.fields, definitions)).q_course).toBe("Not needed: there are no choices for “Amity University”.");
  });

  it("takes the question that depends on it along, when that one has nothing that is always offered", () => {
    expect(notNeeded({ q_uni: "Amity" })).toEqual({
      q_course: "Not needed: there are no choices for “Amity”.",
      q_spec: "Not needed: “Which course?” isn't needed either.",
    });
  });

  it("stays needed while it has at least one choice to offer", () => {
    expect(notNeeded({ q_uni: "Manipal" })).toEqual({});
    expect(notNeeded({ q_uni: "Jain", q_course: "MCA" })).toEqual({});
    // One choice that is always offered is a choice.
    const withCall = [uniQuestion, { ...strictCourse, options: ["BCA", "MCA", "Counselling call"] }];
    expect(formQuestionsNotNeeded({ fields: withCall }, formDependentChoices(withCall, definitions), { q_uni: "Amity" })).toEqual({});
  });

  it("stays needed before the parent is answered, when the parent is hidden, and for an answer the form doesn't list", () => {
    expect(notNeeded({})).toEqual({});
    expect(notNeeded({ q_name: "Asha" })).toEqual({});
    const hiddenParent: FormLayout = { fields: [nameQuestion, { ...uniQuestion, logic: { action: "SHOW", fieldId: "q_name", operator: "equals", value: "show" } }, strictCourse] };
    expect(formQuestionsNotNeeded(hiddenParent, formDependentChoices(hiddenParent.fields, definitions), { q_uni: "Amity" })).toEqual({});
    expect(notNeeded({ q_uni: "Typed in a link" })).toEqual({});
    expect(formQuestionsNotNeeded(strictLayout, null, { q_uni: "Amity" })).toEqual({});
    expect(formQuestionsNotNeeded(strictLayout, {}, { q_uni: "Amity" })).toEqual({});
  });

  it("is then not required by the form's check, in the browser and on the server, and still required otherwise", () => {
    const skipped = (values: Record<string, unknown>) => new Set(Object.keys(notNeeded(values)));
    // Without the rule the form couldn't be sent.
    expect(checkFormValues(strictLayout, { q_uni: "Amity" }).fieldErrors).toEqual({ q_course: "Choose Which course?.", q_spec: "Choose Specialisation." });
    const amity = checkFormValues(strictLayout, { q_uni: "Amity" }, { notNeeded: skipped({ q_uni: "Amity" }) });
    expect([amity.ok, amity.values]).toEqual([true, { q_uni: "Amity" }]);
    // The server's check of what the browser then sends, with its own judgement of the same answers.
    const sent = checkFormSubmission(strictLayout, amity.answers, { notNeeded: skipped({ q_uni: "Amity" }) });
    expect([sent.ok, sent.answers]).toEqual([true, { "lead.university": "Amity" }]);
    // A parent that has choices: the question is asked for as before.
    const manipal = checkFormValues(strictLayout, { q_uni: "Manipal" }, { notNeeded: skipped({ q_uni: "Manipal" }) });
    expect(manipal.fieldErrors).toEqual({ q_course: "Choose Which course?.", q_spec: "Choose Specialisation." });
    // Not needed is not "not allowed to be checked": an answer sent anyway is still an answer (the pair is judged elsewhere).
    expect(checkFormValues(strictLayout, { q_uni: "Amity", q_course: "BCA" }, { notNeeded: skipped({ q_uni: "Amity" }) }).values.q_course).toBe("BCA");
  });

  it("tells the form builder which parent answers leave nothing to choose", () => {
    expect(formParentValuesWithoutChoices(strictCourse, choices.q_course)).toEqual(["Amity"]);
    expect(formParentValuesWithoutChoices({ ...strictCourse, options: ["MCA"] }, formDependentChoices([uniQuestion, { ...strictCourse, options: ["MCA"] }], definitions).q_course)).toEqual(["Manipal", "Amity"]);
    // A choice that is always offered: every answer has something to choose.
    const full = formDependentChoices(fields, definitions);
    expect(formParentValuesWithoutChoices(courseQuestion, full.q_course)).toEqual([]);
    expect(formParentValuesWithoutChoices(nameQuestion, undefined)).toEqual([]);
    expect(formNoChoicesWarning(["Amity"])).toBe("Applicants who choose “Amity” won't be asked this question: none of its choices belongs to that answer.");
    expect(formNoChoicesWarning(["Manipal", "Amity", "Jain"])).toBe("Applicants who choose “Manipal”, “Amity” or “Jain” won't be asked this question: none of its choices belongs to those answers.");
    expect(formNoChoicesWarning([])).toBeNull();
  });

  it("agrees with what the form offers: a skipped question never has a choice on offer", () => {
    for (const value of ["Manipal", "Amity", "Jain"]) {
      const shown = formVisibility(strictLayout, { q_uni: value }).fieldIds;
      const offered = formChoicesFor(strictCourse, choices, strictFields, shown, { q_uni: value }).options.length;
      expect("q_course" in notNeeded({ q_uni: value })).toBe(offered === 0);
    }
  });
});

describe("the public form uses it", () => {
  const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

  it("the renderer filters, clears and tells a screen reader", () => {
    // Since 26 Dec 2026 through the hook it shares with the form filled in inside the CRM.
    expect(read("src/components/forms/public-form-renderer.tsx")).toMatch(/useDependentChoices\(/);
    const source = read("src/components/forms/use-dependent-choices.tsx");
    expect(source).toContain('from "@/lib/forms/dependent-choices"');
    expect(source).toMatch(/formChoicesFor\(/);
    expect(source).toMatch(/settleDependentAnswers\(/);
    expect(source).toContain('aria-live="polite"');
    // A question with nothing to choose is not needed: one judgement for the line, the mark and the form's check.
    expect(source).toMatch(/formQuestionsNotNeeded\(layout, dependent, values, shown\)/);
    for (const path of ["src/components/forms/public-form-renderer.tsx", "src/components/forms/contextual-forms-panel.tsx"]) {
      expect(read(path)).toMatch(/checkFormValues\(layout, formData, \{ phoneCountry: phoneCountry\([a-zA-Z.]+\), notNeeded: choices\.notNeeded \}\)/);
      expect(read(path)).toMatch(/!choices\.notNeeded\.has\(field\.id\)/);
    }
    // The embed codes are all frames of the public page, so they get the same renderer.
    const embed = read("src/components/forms/EmbedCodeDialog.tsx");
    expect(embed).toContain("${baseUrl}/f/${formId}");
    expect(embed).not.toMatch(/<script[^>]+src=/);
  });

  it("the public form answer carries the choices, and the submit still checks the pair on the server", () => {
    const repository = read("src/lib/repositories/forms-postgres.ts");
    expect(repository).toMatch(/publicFormDependentChoices\(form\.tenantId/);
    // With the questions shown for these answers: a dependent choice without its parent is refused too.
    expect(repository).toMatch(/formAnswerRuleErrors\(tenantId, layout\.fields, checked\.values, undefined, shown\)/);
    // And judges "not needed" with the function and the data the browser has.
    expect(repository).toMatch(/formQuestionsNotNeeded\(layout, await publicFormDependentChoices\(tenantId, fields\), values\)/);
    // `values` are the answers sent, unless a signed-in fill on a record brings that record's own.
    expect(repository).toMatch(/const values = onRecord \? \{.+\} : formAnswersByFieldId\(layout\.fields, payload \?\? \{\}\);/);
    const builder = read("src/components/forms/form-editor.tsx");
    expect(builder).toMatch(/formNoChoicesWarning\(formParentValuesWithoutChoices\(/);
  });
});
