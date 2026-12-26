import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkFormValues, formVisibility, type FormFieldLike } from "@/lib/forms/form-schema";
import { answersNotStored, describeFailure, formLinkedModules, formOnRecord, sendRecordPlan, withAnswer, type AlsoCreate, type FormPlacement, type FormRecordContext, type LinkedRecord, type LinkedRecords, type RecordFieldDefinition } from "@/lib/forms/record-answers";
import { conditionSources, inWords, newRecordsAsked } from "@/lib/forms/record-questions";

// A form filled in on a record's page (the Forms panel): what each placement sends, what the form opens with.

const UNIVERSITY: RecordFieldDefinition = { key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"] };
const COURSE: RecordFieldDefinition = {
  key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call"],
  dependsOn: { parentId: "u", parentKey: "university", parentLabel: "University", optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"] } },
};
const LEAD_FIELDS: RecordFieldDefinition[] = [
  UNIVERSITY, COURSE,
  { key: "city", label: "City", type: "TEXT", isRequired: true },
  { key: "roll", label: "Roll number", type: "TEXT", rules: { minLength: 4, format: "DIGITS" } },
  { key: "visit", label: "Visit", type: "DATE" },
  { key: "hostel", label: "Hostel", type: "BOOLEAN" },
  { key: "interests", label: "Interests", type: "MULTI_SELECT", options: ["Sports", "Music", "Art"] },
  { key: "marks", label: "Marks", type: "NUMBER" },
  { key: "old", label: "Old", type: "TEXT", isActive: false },
];
const lead = (customFields: Record<string, unknown> = {}, extra: Partial<LinkedRecord> = {}): LinkedRecord => ({
  id: "lead-1", fields: LEAD_FIELDS, access: {}, ...extra,
  values: { id: "lead-1", name: "Asha", email: "asha@example.com", phone: "+919876543210", company: null, source: "Walk-in", status: "NEW", customFields, ...(extra.values ?? {}) },
});
const opportunity = (customFields: Record<string, unknown> = {}, extra: Partial<LinkedRecord> = {}): LinkedRecord => ({
  id: "opp-1", access: {}, values: { id: "opp-1", title: "MBA 2027", amount: "50000.00", priority: "HIGH", opportunityTypeId: "type-1", expectedCloseDate: "2027-01-30T18:30:00.000Z", customFields },
  fields: [{ key: "campus", label: "Campus", type: "DROPDOWN", options: ["North", "South"] }, { key: "bed", label: "Bed", type: "TEXT", entityTypeId: "type-2" }], ...extra,
});

const question = (id: string, mapping: string, more: Partial<FormFieldLike> = {}): FormFieldLike => ({ id, label: id, type: "TEXT", mapping, sourceModule: mapping.split(".")[0], ...more });
const universityQ = question("q-university", "lead.university", { label: "Which university?", type: "SELECT", options: ["Manipal", "Amity", "Jain"] });
const courseQ = question("q-course", "lead.course", { label: "Which course?", type: "SELECT", options: ["MBA", "BCA", "MCA", "Counselling call"] });
const cityQ = question("q-city", "lead.city", { label: "Your city" });
const nameQ = question("q-name", "lead.name", { label: "Name", required: true });
const amountQ = question("q-amount", "opportunity.amount", { label: "Amount", type: "NUMBER" });
const campusQ = question("q-campus", "opportunity.campus", { label: "Which campus?", type: "SELECT", options: ["North", "South"] });

function open(fields: FormFieldLike[], records: LinkedRecords, placement: FormPlacement = "LEAD_DETAIL", context: FormRecordContext = { leadId: "lead-1" }, alsoCreate?: AlsoCreate) {
  const layout = { fields };
  const form = formOnRecord({ layout, placement, context, records, alsoCreate });
  const shownFor = (values: Record<string, unknown>) => formVisibility(layout, values).fieldIds;
  return {
    form, shownFor, start: form.opening(),
    /** The answers typed over the opening ones, as the panel's changes do. */
    typed(answers: Record<string, unknown>) {
      let values = form.opening();
      for (const [id, value] of Object.entries(answers)) values = form.settle({ ...values, [id]: value }).values;
      return values;
    },
    plan(values: Record<string, unknown>) {
      const shown = shownFor(values);
      const notNeeded = new Set([...Object.keys(form.notNeeded(values, shown)), ...form.locked]);
      return form.plan(values, shown, checkFormValues(layout, values, { notNeeded }));
    },
  };
}

describe("what the panel sends", () => {
  it("a lead's page: custom answers go under customFields, standard ones at the top, only what changed", () => {
    const panel = open([nameQ, question("q-company", "lead.company"), cityQ, universityQ], { lead: lead({ city: "Pune" }) });
    const plan = panel.plan(panel.typed({ "q-company": "Acme", "q-city": "Delhi", "q-university": "Jain" }));
    expect(plan).toMatchObject({ errors: {}, fill: null, notSaved: [] });
    expect(plan.edits.map(({ module, id, body }) => ({ module, id, body }))).toEqual([{ module: "lead", id: "lead-1", body: { company: "Acme", customFields: { city: "Delhi", university: "Jain" } } }]);
  });

  it("an opportunity's page with questions about both: one edit for each record", () => {
    const panel = open([cityQ, amountQ, campusQ], { lead: lead({ city: "Pune" }), opportunity: opportunity() }, "OPPORTUNITY_DETAIL", { leadId: "lead-1", opportunityId: "opp-1" });
    const plan = panel.plan(panel.typed({ "q-city": "Delhi", "q-amount": "60000", "q-campus": "North" }));
    expect(plan.edits.map(({ module, id, body }) => ({ module, id, body }))).toEqual([
      { module: "lead", id: "lead-1", body: { customFields: { city: "Delhi" } } },
      { module: "opportunity", id: "opp-1", body: { amount: 60000, customFields: { campus: "North" } } },
    ]);
  });

  it("an activity: its custom fields go under customFields too", () => {
    const activity: LinkedRecord = { id: "act-1", access: {}, values: { typeId: "t", notes: "Called", outcome: null, customFields: {} }, fields: [{ key: "call_note", label: "Call note", type: "TEXT" }] };
    const panel = open([question("q-note", "activity.call_note"), question("q-outcome", "activity.outcome")], { activity }, "ACTIVITY_DETAIL", { activityId: "act-1", leadId: "lead-1" });
    expect(panel.plan(panel.typed({ "q-note": "Wants a visit", "q-outcome": "Interested" })).edits[0]).toMatchObject({ module: "activity", id: "act-1", body: { outcome: "Interested", customFields: { call_note: "Wants a visit" } } });
  });

  it("a form only about records that don't exist yet makes them, with nothing about the page's record", () => {
    const panel = open([universityQ, amountQ], { lead: lead({ university: "Jain" }) });
    const plan = panel.plan(panel.typed({ "q-amount": "100" }));
    expect(plan).toMatchObject({ edits: [], notSaved: [], fill: { "opportunity.amount": "100", "q-amount": "100" } });
    expect(Object.keys(plan.fill!)).toEqual(["opportunity.amount", "q-amount"]);
    // No question about the page's record at all: nothing to load, the panel sends the fill as in a Create window.
    expect(formLinkedModules([amountQ, question("q-task", "task.title")], "LEAD_DETAIL", { leadId: "lead-1" })).toEqual([]);
  });

  it("a detail page's form about the lead and a new opportunity saves the lead and says what it doesn't save", () => {
    const panel = open([nameQ, cityQ, amountQ], { lead: lead() });
    const values = panel.typed({ "q-city": "Delhi", "q-amount": "100" });
    const reason = "Not saved here: this form updates the lead and doesn't add an opportunity.";
    expect(panel.form.notes(values, panel.shownFor(values))).toEqual({ "q-amount": reason });
    expect(panel.plan(values)).toMatchObject({ fill: null, notSaved: [{ fieldId: "q-amount", label: "Amount", reason }], edits: [{ body: { customFields: { city: "Delhi" } } }] });
  });

  it("Create opportunity opened from a lead updates the lead and makes the opportunity", () => {
    const panel = open([nameQ, cityQ, amountQ], { lead: lead() }, "OPPORTUNITY_CREATE", { leadId: "lead-1" });
    const plan = panel.plan(panel.typed({ "q-city": "Delhi", "q-amount": "100" }));
    expect(plan.edits.map((edit) => edit.body)).toEqual([{ customFields: { city: "Delhi" } }]);
    expect(plan.fill).toEqual({ "opportunity.amount": "100", "q-amount": "100" });
    expect(plan.notSaved).toEqual([]);
  });

  it("nothing changed: nothing is sent", () => {
    const panel = open([nameQ, cityQ, universityQ], { lead: lead({ city: "Pune", university: "Jain" }) });
    expect(panel.plan(panel.start)).toEqual({ errors: {}, edits: [], fill: null, notSaved: [] });
  });

  it("an emptied answer empties the field, except one that can't be empty", () => {
    const panel = open([nameQ, cityQ, universityQ, question("q-source", "lead.source")], { lead: lead({ city: "Pune", university: "Jain" }) });
    expect(panel.plan(panel.typed({ "q-university": "", "q-source": "" })).edits[0].body).toEqual({ source: null, customFields: { university: null } });
    expect(panel.plan(panel.typed({ "q-name": "", "q-city": "" })).errors).toEqual({ "q-name": "Enter Name.", "q-city": "Your city can't be empty." });
  });

  it("a deleted field, a question without a field and another type's field are told, not reported as saved", () => {
    const fields = [question("q-old", "lead.old"), { id: "q-loose", label: "Anything else?", type: "TEXT", sourceModule: "lead" }, question("q-bed", "opportunity.bed")];
    const panel = open(fields, { lead: lead(), opportunity: opportunity() }, "OPPORTUNITY_DETAIL", { leadId: "lead-1", opportunityId: "opp-1" });
    const plan = panel.plan(panel.typed({ "q-old": "x", "q-loose": "y", "q-bed": "z" }));
    expect(plan.edits).toEqual([]);
    expect(plan.notSaved.map((item) => [item.fieldId, item.reason])).toEqual([
      ["q-old", "Not saved: the field this question was connected to no longer exists."],
      ["q-loose", "Not saved: this question isn't connected to a field of the lead."],
      ["q-bed", "Not saved: this type of opportunity doesn't have this field."],
    ]);
  });
});

describe("the setting Also create the opportunity (off by default)", () => {
  const taskQ = question("q-task", "task.title", { label: "Next step" });
  const ticked = (fields: FormFieldLike[], alsoCreate: AlsoCreate = { opportunity: true, activity: true, task: true }) => open(fields, { lead: lead() }, "LEAD_DETAIL", { leadId: "lead-1" }, alsoCreate);

  it("one save updates the lead and makes what was answered, and says so beforehand", () => {
    const panel = ticked([nameQ, cityQ, amountQ, taskQ]);
    const values = panel.typed({ "q-city": "Delhi", "q-amount": "100", "q-task": "Call back" });
    const plan = panel.plan(values);
    expect(plan.edits.map((edit) => edit.body)).toEqual([{ customFields: { city: "Delhi" } }]);
    expect(plan.fill).toEqual({ "opportunity.amount": "100", "q-amount": "100", "task.title": "Call back", "q-task": "Call back" });
    expect([plan.errors, plan.notSaved, panel.form.notes(values, panel.shownFor(values))]).toEqual([{}, [], {}]);
    expect(panel.form.adds(values, panel.shownFor(values))).toBe("an opportunity and a task");
  });

  it("nothing answered about an opportunity: only the lead is saved, and nothing is announced", () => {
    const panel = ticked([nameQ, cityQ, amountQ]);
    const values = panel.typed({ "q-city": "Delhi" });
    expect(panel.plan(values)).toMatchObject({ errors: {}, fill: null, notSaved: [], edits: [{ body: { customFields: { city: "Delhi" } } }] });
    expect(panel.form.adds(values, panel.shownFor(values))).toBe("");
  });

  it("nothing changed on the lead: only the opportunity is made", () => {
    const panel = ticked([nameQ, cityQ, amountQ]);
    expect(panel.plan(panel.typed({ "q-amount": "100" }))).toMatchObject({ errors: {}, edits: [], notSaved: [], fill: { "q-amount": "100" } });
  });

  it("the form's compulsory questions about the opportunity are asked", () => {
    const panel = ticked([nameQ, cityQ, { ...amountQ, required: true }]);
    const values = panel.typed({ "q-city": "Delhi" });
    expect(Object.keys(panel.plan(values).errors)).toEqual(["q-amount"]);
    expect([...panel.form.notAsked(values, panel.shownFor(values))]).toEqual([]);
  });

  it("someone who can't add opportunities saves the lead and is told, and may still add the task", () => {
    const panel = ticked([nameQ, cityQ, { ...amountQ, required: true }, taskQ], { opportunity: false, activity: true, task: true });
    const plan = panel.plan(panel.typed({ "q-city": "Delhi", "q-amount": "100", "q-task": "Call back" }));
    expect(plan.notSaved).toEqual([{ fieldId: "q-amount", label: "Amount", reason: "Not saved: you don't have permission to add an opportunity." }]);
    expect(plan.fill).toEqual({ "task.title": "Call back", "q-task": "Call back" });
    expect(panel.plan(panel.typed({ "q-city": "Delhi" }))).toMatchObject({ errors: {}, fill: null, notSaved: [] });
  });

  it("the setting is offered only for what a lead's page has no record of", () => {
    expect(newRecordsAsked([nameQ, taskQ, amountQ, { id: "q-plain", label: "Notes", type: "TEXT" }])).toEqual(["opportunity", "task"]);
    expect(newRecordsAsked([nameQ, cityQ])).toEqual([]);
    expect([inWords([]), inWords(["a"]), inWords(["a", "b", "c"])]).toEqual(["", "a", "a, b and c"]);
    const editor = readFileSync(join(process.cwd(), "src/components/forms/crm-placement-editor.tsx"), "utf8");
    expect(editor).toContain("alsoCreate: existing?.alsoCreate === true");
    expect(editor).toContain('placement.value === "LEAD_DETAIL" && newRecords.length > 0');
  });
});

describe("what the form opens with", () => {
  it("the record's own values, in the shape of each box", () => {
    const fields = [cityQ, universityQ, question("q-visit", "lead.visit", { type: "DATE" }), question("q-hostel", "lead.hostel", { type: "CHECKBOX" }), question("q-int", "lead.interests", { type: "MULTI_SELECT", options: ["Sports", "Music"] }), question("q-marks", "lead.marks", { type: "NUMBER" }), amountQ, question("q-close", "opportunity.expectedCloseDate", { type: "DATE" })];
    const panel = open(fields, { lead: lead({ city: "Pune", university: " jain ", visit: "2027-01-30T18:30:00.000Z", hostel: true, interests: ["Sports", "Art"], marks: 0 }), opportunity: opportunity() }, "OPPORTUNITY_DETAIL", { leadId: "lead-1", opportunityId: "opp-1" });
    expect(panel.start).toEqual({ "q-city": "Pune", "q-university": "Jain", "q-visit": "2027-01-31", "q-hostel": true, "q-int": ["Sports", "Art"], "q-marks": "0", "q-amount": "50000.00", "q-close": "2027-01-31" });
    // Another choice ticked: the one this form doesn't list is kept. A date goes as the record window sends it.
    const plan = panel.plan(panel.typed({ "q-int": ["Sports", "Art", "Music"], "q-visit": "2027-02-01", "q-hostel": false }));
    expect([plan.errors, plan.edits.map((edit) => edit.body)]).toEqual([{}, [{ customFields: { visit: "2027-01-31T18:30:00.000Z", hostel: false, interests: ["Sports", "Art", "Music"] } }]]);
    expect(panel.form.unlisted("q-int", panel.start, panel.shownFor(panel.start))).toEqual([{ value: "Art", note: "(not in the list)" }]);
  });

  it("a hidden field stays empty and is never sent, whatever a draft holds; a read-only one is shown and never sent", () => {
    // The server leaves a hidden custom field out of the record.
    const panel = open([{ ...cityQ, required: true }, universityQ], { lead: lead({ university: "Jain" }, { access: { city: "hidden", university: "readonly" } }) });
    expect(panel.start).toEqual({ "q-university": "Jain" });
    expect([...panel.form.locked]).toEqual(["q-city", "q-university"]);
    const values = { ...panel.start, "q-city": "Delhi", "q-university": "Amity" };
    expect(panel.plan(values)).toEqual({ errors: {}, edits: [], fill: null, notSaved: [] });
    expect(panel.form.withDraft(JSON.stringify({ version: 2, answers: { "q-city": "Delhi", "q-university": "Amity" } })).values).toEqual({ "q-university": "Jain" });
    expect(panel.form.notes(panel.start, panel.shownFor(panel.start))).toEqual({ "q-city": "You don't have access to this field, so it can't be filled in here.", "q-university": "You can see this field but not change it." });
  });

  it("a record this person can't open, or not edit, is not filled in", () => {
    const closed = open([cityQ, amountQ], { lead: null, opportunity: opportunity() }, "OPPORTUNITY_DETAIL", { leadId: "lead-1", opportunityId: "opp-1" });
    expect([...closed.form.locked]).toEqual(["q-city"]);
    expect(closed.plan(closed.typed({ "q-amount": "7" })).edits).toHaveLength(1);
    const readOnly = open([cityQ], { lead: lead({ city: "Pune" }, { canEdit: false }) });
    expect([readOnly.start, readOnly.form.locked.has("q-city")]).toEqual([{ "q-city": "Pune" }, true]);
  });

  it("a preset is not suggested over an empty field, except by a question nobody sees", () => {
    const panel = open([{ ...cityQ, defaultValue: "Mumbai" }, question("q-uni", "lead.university", { type: "HIDDEN", defaultValue: "Jain" })], { lead: lead() });
    expect(panel.start).toEqual({ "q-uni": "Jain" });
    expect(panel.plan(panel.start).edits[0].body).toEqual({ customFields: { university: "Jain" } });
  });

  it("an older phone number rewritten by the phone box is not a change", () => {
    const panel = open([question("q-phone", "lead.phone", { type: "PHONE" })], { lead: lead({}, { values: { phone: "98765 43210" } }) });
    expect(panel.plan({ "q-phone": "+919876543210" }).edits).toEqual([]);
    expect(panel.plan({ "q-phone": "+919876543211" }).edits[0].body).toEqual({ phone: "+919876543211" });
  });
});

describe("dependent dropdowns on a record", () => {
  const optionsOf = (panel: ReturnType<typeof open>, values: Record<string, unknown>) => panel.form.offered("q-course", values, panel.shownFor(values));

  it("a form that asks the course only offers the choices of the stored university, and holds to them", () => {
    const panel = open([courseQ], { lead: lead({ university: "Jain" }) });
    expect(optionsOf(panel, panel.start)?.options.map((option) => option.value)).toEqual(["MCA", "Counselling call"]);
    expect(panel.plan(panel.typed({ "q-course": "MCA" })).edits[0].body).toEqual({ customFields: { course: "MCA" } });
    // Put there past the browser: refused with the question's own words.
    expect(panel.plan({ "q-course": "BCA" }).errors).toEqual({ "q-course": "“BCA” isn't a choice for Which course? when University is “Jain”." });
  });

  it("with no university on the lead only the choices that are always offered, with the reason", () => {
    const panel = open([courseQ], { lead: lead() });
    expect(optionsOf(panel, {})).toEqual({ options: [{ value: "Counselling call", label: "Counselling call" }], help: "University is empty on this lead, so only the choices that don't depend on it are offered." });
  });

  it("a university hidden from the person filters nothing, as in the record's edit window", () => {
    const panel = open([courseQ, universityQ], { lead: lead({}, { access: { university: "hidden" } }) });
    expect(optionsOf(panel, {})).toBeNull();
    expect(panel.plan(panel.typed({ "q-course": "BCA" }))).toMatchObject({ errors: {}, edits: [{ body: { customFields: { course: "BCA" } } }] });
  });

  it("a changed university empties the course that no longer fits, on the form and in the same edit", () => {
    const panel = open([universityQ, courseQ], { lead: lead({ university: "Manipal", course: "BCA" }) });
    expect(panel.form.settle({ ...panel.start, "q-university": "Jain" })).toEqual({ values: { "q-university": "Jain" }, cleared: [{ fieldId: "q-course", causeId: "q-university" }] });
    expect(panel.plan(panel.typed({ "q-university": "Jain" })).edits[0].body).toEqual({ customFields: { university: "Jain", course: null } });
    // Still fitting: the course isn't sent.
    const fits = open([universityQ, courseQ], { lead: lead({ university: "Manipal", course: "MBA" }) });
    expect(fits.plan(fits.typed({ "q-university": "Amity" })).edits[0].body).toEqual({ customFields: { university: "Amity" } });
  });

  it("a form that asks the university only says that the course goes, and sends the pair", () => {
    const panel = open([universityQ], { lead: lead({ university: "Manipal", course: "BCA" }) });
    const values = panel.typed({ "q-university": "Jain" });
    expect(panel.form.notes(values, panel.shownFor(values))).toEqual({ "q-university": "Saving this clears Course on the lead, which doesn't belong to this choice." });
    expect(panel.plan(values).edits[0].body).toEqual({ customFields: { university: "Jain", course: null } });
    // A course this person can't change is left as it is, as the record's page does.
    const locked = open([universityQ], { lead: lead({ university: "Manipal", course: "BCA" }, { access: { course: "readonly" } }) });
    expect(locked.plan(locked.typed({ "q-university": "Jain" })).edits[0].body).toEqual({ customFields: { university: "Jain" } });
  });

  it("a pair that already didn't fit is left alone until somebody changes it", () => {
    const panel = open([cityQ, universityQ, courseQ], { lead: lead({ university: "Manipal", course: "MCA" }) });
    const values = panel.typed({ "q-city": "Delhi" });
    expect(values["q-course"]).toBe("MCA");
    expect(panel.plan(values)).toMatchObject({ errors: {}, edits: [{ body: { customFields: { city: "Delhi" } } }] });
    expect(panel.form.unlisted("q-course", values, panel.shownFor(values))).toEqual([{ value: "MCA", note: "(not offered for this Which university?)" }]);
  });

  it("a compulsory course with nothing to choose isn't asked for", () => {
    const panel = open([{ ...courseQ, options: ["BCA", "MCA"], required: true }, cityQ], { lead: lead({ university: "Amity" }) });
    expect(panel.form.notNeeded(panel.start, panel.shownFor(panel.start))).toEqual({ "q-course": "Not needed: there are no choices for “Amity”." });
    expect(panel.plan(panel.typed({ "q-city": "Delhi" })).errors).toEqual({});
  });
});

describe("rules and limits", () => {
  it("a value that breaks the field's rule is refused beside its question, with nothing sent for it", () => {
    const panel = open([question("q-roll", "lead.roll", { label: "Your roll number" }), question("q-marks", "lead.marks")], { lead: lead() });
    expect(panel.plan(panel.typed({ "q-roll": "12", "q-marks": "many" })).errors).toEqual({ "q-roll": "Your roll number must be at least 4 characters.", "q-marks": "Enter a number." });
  });

  it("the record's own value isn't held to the form's limits until it is changed", () => {
    const choice = { ...universityQ, options: ["Manipal"] };
    const panel = open([choice, cityQ], { lead: lead({ university: "Jain", city: "Pune" }) });
    expect(panel.plan(panel.typed({ "q-city": "Delhi" }))).toMatchObject({ errors: {}, edits: [{ body: { customFields: { city: "Delhi" } } }] });
  });
});

describe("a kept draft", () => {
  const records = (custom: Record<string, unknown>) => ({ lead: lead(custom) });
  it("holds only what was changed and is laid over the record as it is now", () => {
    const before = open([nameQ, cityQ, universityQ], records({ city: "Pune", university: "Manipal" }));
    const draft = before.form.draftOf(before.typed({ "q-city": "Delhi" }));
    expect(JSON.parse(draft!)).toEqual({ version: 2, answers: { "q-city": "Delhi" }, was: { "q-city": "Pune" } });
    expect(before.form.draftOf(before.start)).toBeNull();
    const later = open([nameQ, cityQ, universityQ], records({ city: "Pune", university: "Jain" }));
    expect(later.form.withDraft(draft).values).toEqual({ "q-name": "Asha", "q-city": "Delhi", "q-university": "Jain" });
  });
  it("a drafted course that doesn't fit the lead's university any more goes back to the lead's own", () => {
    const before = open([courseQ], records({ university: "Manipal", course: "MBA" }));
    const draft = before.form.draftOf(before.typed({ "q-course": "BCA" }));
    expect(open([courseQ], records({ university: "Jain", course: "MCA" })).form.withDraft(draft).values).toEqual({ "q-course": "MCA" });
    expect(open([courseQ], records({ university: "Jain" })).form.withDraft(draft).values).toEqual({});
  });
  it("a drafted university takes the lead's present course with it when they don't fit", () => {
    const draft = JSON.stringify({ version: 2, answers: { "q-university": "Jain" }, was: { "q-university": "Manipal" } });
    expect(open([universityQ, courseQ], records({ university: "Manipal", course: "BCA" })).form.withDraft(draft).values).toEqual({ "q-university": "Jain" });
  });
  it("a drafted answer gives way when the record's value has changed since, and that is said", () => {
    const before = open([nameQ, cityQ, universityQ, amountQ], records({ city: "Pune", university: "Manipal" }), "OPPORTUNITY_CREATE");
    const draft = before.form.draftOf(before.typed({ "q-city": "Delhi", "q-university": "Amity", "q-amount": "7" }));
    const later = open([nameQ, cityQ, universityQ, amountQ], records({ city: "Goa", university: "Manipal" }), "OPPORTUNITY_CREATE").form.withDraft(draft);
    expect(later).toEqual({ values: { "q-name": "Asha", "q-city": "Goa", "q-university": "Amity", "q-amount": "7" }, note: "The record has changed since this draft was kept, so your answer to “Your city” was left out." });
    const both = open([nameQ, cityQ, universityQ, amountQ], records({ city: "Goa", university: "Jain" }), "OPPORTUNITY_CREATE").form.withDraft(draft);
    expect(both.note).toBe("The record has changed since this draft was kept, so your answers to “Your city” and “Which university?” were left out.");
    // The colleague entered the same thing, or nothing changed: nothing to say.
    expect(open([nameQ, cityQ, universityQ], records({ city: "Delhi", university: "Manipal" })).form.withDraft(draft)).toEqual({ values: { "q-name": "Asha", "q-city": "Delhi", "q-university": "Amity" }, note: null });
  });
  it("a drafted university that would empty a colleague's newer course is left out with it", () => {
    const before = open([universityQ, courseQ], records({ university: "Manipal", course: "BCA" }));
    const draft = before.form.draftOf(before.typed({ "q-university": "Jain" }));
    expect(open([universityQ, courseQ], records({ university: "Manipal", course: "MBA" })).form.withDraft(draft)).toEqual({ values: { "q-university": "Manipal", "q-course": "MBA" }, note: "The record has changed since this draft was kept, so your answers to “Which university?” and “Which course?” were left out." });
  });
  it("a choice of the record emptied by a drafted parent is said too", () => {
    const before = open([universityQ, courseQ], records({ university: "Manipal", course: "MBA" }));
    const draft = before.form.draftOf(before.typed({ "q-university": "Amity" }));
    expect(open([universityQ, courseQ], records({ university: "Manipal", course: "BCA" })).form.withDraft(draft)).toEqual({ values: { "q-university": "Amity" }, note: "“Which course?” was emptied: the present choice doesn't belong to your other answers." });
  });
  it("a draft from before this change never puts an old value over the record", () => {
    const panel = open([nameQ, cityQ, universityQ], records({ city: "Goa" }));
    expect(panel.form.withDraft(JSON.stringify({ "q-name": "Old name", "q-city": "Pune", "q-university": "Jain" })).values).toEqual({ "q-name": "Asha", "q-city": "Goa", "q-university": "Jain" });
    expect(panel.form.withDraft("not json").values).toEqual(panel.start);
  });
});

describe("sending and what is told", () => {
  const panel = () => open([cityQ, amountQ, campusQ], { lead: lead(), opportunity: opportunity() }, "OPPORTUNITY_DETAIL", { leadId: "lead-1", opportunityId: "opp-1" });
  const answers = { "q-city": "Delhi", "q-amount": "7", "q-campus": "North" };

  it("one record after another; a refusal stops the rest and says what was saved", async () => {
    const form = panel();
    const plan = form.plan(form.typed(answers));
    const refusal = Object.assign(new Error("Campus is closed."), { body: { fieldErrors: { campus: "Campus is closed." } } });
    const fill = vi.fn();
    const save = await sendRecordPlan(plan, { edit: async (edit) => { if (edit.module === "opportunity") throw refusal; return { customFields: { city: "Delhi" } }; }, fill });
    expect([save.done.map((item) => item.edit.module), save.savedSomething, fill.mock.calls.length]).toEqual([["lead"], true, 0]);
    expect(describeFailure(save)).toEqual({ fieldErrors: { "q-campus": "Campus is closed." }, message: "The lead's answers were saved. The rest wasn't: see the message beside each question." });
  });

  it("an answer the server left out is told, however the edit answered", async () => {
    const form = panel();
    const plan = form.plan(form.typed(answers));
    const save = await sendRecordPlan(plan, { edit: async (edit) => (edit.module === "lead" ? { name: "Asha", customFields: {} } : { amount: "7.00", customFields: { campus: "North" } }), fill: vi.fn() });
    expect(save.notSaved.map((item) => item.label)).toEqual(["Your city"]);
    expect([save.failure, save.savedSomething]).toEqual([null, true]);
  });

  it("the server's own spelling of an answer is not a missing one", () => {
    const sent = (value: unknown, was: unknown = null) => ({ module: "lead" as const, id: "l", body: {}, sent: [{ fieldId: "q", label: "Q", key: "k", custom: true, value, was }] });
    const stored = (value: unknown) => ({ customFields: { k: value } });
    for (const [value, kept] of [["mba", "MBA"], ["2027-01-30T18:30:00.000Z", "2027-01-30T18:30:00Z"], ["098765 43210", "+919876543210"], [["B", "A"], ["A", "B"]], [null, undefined], [false, null], [5, "5.0"]] as const) {
      expect(answersNotStored(sent(value, kept), stored(kept))).toEqual([]);
    }
    expect(answersNotStored(sent("Delhi", "Pune"), stored("Pune"))).toHaveLength(1);
    expect(answersNotStored(sent(null, "Pune"), stored("Pune"))).toHaveLength(1);
    expect(answersNotStored(sent("Delhi"), null)).toHaveLength(1);
  });
});

describe("after one record was saved and the rest was refused", () => {
  const fields = [nameQ, cityQ, universityQ, courseQ, amountQ];
  const start = { name: "Asha", company: null };
  const before = () => open(fields, { lead: lead({ city: "Pune", university: "Manipal", course: "BCA" }) }, "OPPORTUNITY_CREATE");
  // What the lead's edit answers: this person's city, and what a colleague changed since the form was opened.
  const answer = { ...start, name: "Asha R", customFields: { city: "Delhi", university: "Jain", course: "MCA" } };

  it("a colleague's newer values are shown and not written back by the next save or the draft", () => {
    const panel = before();
    const values = panel.typed({ "q-city": "Delhi", "q-amount": "7" });
    const [edit] = panel.plan(values).edits;
    const after = panel.form.afterEdit(values, edit, answer);
    expect(after).toEqual({ "q-name": "Asha R", "q-city": "Delhi", "q-university": "Jain", "q-course": "MCA", "q-amount": "7" });
    const next = open(fields, withAnswer({ lead: lead({ city: "Pune", university: "Manipal", course: "BCA" }) }, edit, answer), "OPPORTUNITY_CREATE");
    expect(next.plan(after)).toMatchObject({ errors: {}, edits: [], fill: { "opportunity.amount": "7" } });
    expect(JSON.parse(next.form.draftOf(after)!)).toEqual({ version: 2, answers: { "q-amount": "7" }, was: {} });
    // The boxes as they were would have sent the old values back: the fault.
    expect(next.plan(values).edits[0].body).toEqual({ name: "Asha", customFields: { university: "Manipal", course: "BCA" } });
  });

  it("an answer the server left out stays in its box and is told again", () => {
    const panel = before();
    const values = panel.typed({ "q-city": "Delhi" });
    const [edit] = panel.plan(values).edits;
    expect(panel.form.afterEdit(values, edit, { ...start, customFields: { city: "Pune" } })["q-city"]).toBe("Delhi");
  });
});

describe("questions about a record that isn't made here, or shown by one that exists", () => {
  it("a compulsory question about a new opportunity doesn't stop a save of the lead", () => {
    const required = { ...amountQ, required: true };
    const panel = open([nameQ, cityQ, required], { lead: lead() });
    const values = panel.typed({ "q-city": "Delhi" });
    expect([...panel.form.notAsked(values, panel.shownFor(values))]).toEqual(["q-amount"]);
    expect(panel.plan(values)).toMatchObject({ errors: {}, notSaved: [], edits: [{ body: { customFields: { city: "Delhi" } } }] });
    // Where the opportunity is made, it stays compulsory.
    const making = open([nameQ, cityQ, required], { lead: lead() }, "OPPORTUNITY_CREATE");
    expect(making.plan(making.typed({ "q-city": "Delhi" })).errors).toEqual({ "q-amount": "Enter Amount." });
    expect([...making.form.notAsked(values, making.shownFor(values))]).toEqual([]);
    const only = open([cityQ, required], { lead: lead() });
    expect(only.plan(only.start).errors).toEqual({ "q-amount": "Enter Amount." });
  });

  it("a question shown by an answer about the lead is sent; one shown by an answer no record keeps is told", () => {
    const loose = { id: "q-loose", label: "Coming back?", type: "TEXT", sourceModule: "lead" };
    const shownBy = (field: FormFieldLike, fieldId: string, value: string) => ({ ...field, logic: { action: "SHOW" as const, fieldId, operator: "equals" as const, value } });
    const panel = open([cityQ, loose, shownBy(amountQ, "q-city", "Delhi"), shownBy(campusQ, "q-loose", "Yes")], { lead: lead() }, "OPPORTUNITY_CREATE");
    const plan = panel.plan(panel.typed({ "q-city": "Delhi", "q-amount": "7", "q-loose": "Yes", "q-campus": "North" }));
    expect(plan.fill).toEqual({ "opportunity.amount": "7", "q-amount": "7" });
    expect(plan.notSaved.map((item) => [item.fieldId, item.reason])).toEqual([["q-loose", "Not saved: this question isn't connected to a field of the lead."], ["q-campus", "Not saved: this question depends on an answer that no record keeps."]]);
  });

  it("conditionSources follows a question's own condition, its section's, its tab's and theirs in turn", () => {
    const layout = {
      fields: [{ id: "a" }, { id: "b", logic: { action: "SHOW" as const, fieldId: "a", value: "1" } }, { id: "c", tabId: "t2", sectionId: "s2" }, { id: "d" }],
      tabs: [{ id: "t1" }, { id: "t2", logic: { action: "SHOW" as const, fieldId: "d", value: "1" } }],
      sections: [{ id: "s1", tabId: "t1" }, { id: "s2", tabId: "t2", logic: { action: "HIDE" as const, fieldId: "b", value: "1" } }],
    };
    expect([...conditionSources(layout, "c")].sort()).toEqual(["a", "b", "d"]);
    expect([...conditionSources(layout, "a")]).toEqual([]);
  });
});

describe("the panel", () => {
  const source = readFileSync(join(process.cwd(), "src/components/forms/contextual-forms-panel.tsx"), "utf8");
  it("sends what the plan says and nothing of its own", () => {
    expect(source).toContain("record.plan(formData, shown, checked)");
    expect(source).toContain("body: JSON.stringify(edit.body)");
    expect(source.match(/method: "PATCH"/g)).toHaveLength(1);
    expect(source).not.toMatch(/leadPayload|oppPayload|entityKey/);
  });
  it("follows the record after an edit, takes no typing meanwhile, and shows what a draft lost", () => {
    expect(source).toContain("record.afterEdit(current, edit, answer)");
    expect(source).toContain("<fieldset disabled={submitting}");
    expect(source).toMatch(/draftNote && <p role="status"/);
  });
  it("says it saved only when nothing was left out", () => {
    expect(source).toMatch(/else if \(!save\.notSaved\.length\) \{\s*finish\(/);
    expect(source.match(/Updated successfully!/g)).toHaveLength(1);
  });
  it("shows each message by its question, for a screen reader too", () => {
    expect(source).toContain('id={`ctx-field-${field.id}-error`}');
    expect(source).toContain('"aria-describedby": describedBy(field)');
  });
});
