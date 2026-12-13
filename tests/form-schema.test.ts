import { describe, expect, it } from "vitest";
import {
  checkFormSubmission,
  checkFormValues,
  describeFormErrors,
  formAnswersByFieldId,
  formFieldKind,
  formFieldOptions,
  formVisibility,
  FormValidationError,
  type FormLayout,
} from "@/lib/forms/form-schema";
import { PHONE_ERROR } from "@/lib/phone-formats";
import { strictPhoneCheck } from "@/lib/server/phone";

const server = { phone: strictPhoneCheck };

describe("formFieldKind (one meaning of a field's type, for the renderer and the server)", () => {
  it.each([
    [{ id: "a", type: "TEXT" }, "text"],
    [{ id: "a", type: "TEXTAREA" }, "textarea"],
    [{ id: "a", type: "NUMBER" }, "number"],
    [{ id: "a", type: "CURRENCY" }, "number"],
    [{ id: "a", type: "EMAIL" }, "email"],
    [{ id: "a", type: "PHONE" }, "phone"],
    [{ id: "a", type: "TEXT", mapping: "lead.phone" }, "phone"],
    [{ id: "a", type: "DATE" }, "date"],
    [{ id: "a", type: "DATETIME" }, "date"],
    [{ id: "a", type: "URL" }, "url"],
    [{ id: "a", type: "SELECT", options: ["A"] }, "select"],
    [{ id: "a", type: "DROPDOWN", options: ["A"] }, "select"],
    [{ id: "a", type: "RADIO", options: ["A"] }, "radio"],
    [{ id: "a", type: "CHECKBOX", options: ["A", "B"] }, "multi"],
    [{ id: "a", type: "MULTI_SELECT", options: ["A"] }, "multi"],
    [{ id: "a", type: "CHECKBOX" }, "boolean"],
    [{ id: "a", type: "BOOLEAN" }, "boolean"],
    [{ id: "a", type: "HIDDEN", mapping: "lead.phone" }, "hidden"],
    [{ id: "a", type: "FORMULA" }, "readonly"],
    [{ id: "a", type: "FILE" }, "file"],
    [{ id: "a" }, "text"],
  ])("%j is %s", (field, kind) => {
    expect(formFieldKind(field as any)).toBe(kind);
  });

  it("reads both option shapes", () => {
    expect(formFieldOptions({ id: "a", options: ["MBA", { value: "type-1", label: "PhD" }, ""] })).toEqual([
      { value: "MBA", label: "MBA" },
      { value: "type-1", label: "PhD" },
    ]);
  });
});

describe("formVisibility (U04: the same answer in the browser and on the server)", () => {
  const chain: FormLayout = {
    fields: [
      { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"] },
      { id: "stream", label: "Stream", type: "SELECT", options: ["Science", "Arts"], logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
      { id: "lab", label: "Lab slot", type: "TEXT", logic: { action: "SHOW", fieldId: "stream", operator: "equals", value: "Science" } },
    ],
  };

  it("shows a field whose condition is met", () => {
    expect([...formVisibility(chain, { level: "UG", stream: "Science" }).fieldIds]).toEqual(["level", "stream", "lab"]);
  });

  it("ignores a hidden field's leftover answer: hiding Stream also hides Lab slot", () => {
    // The browser still holds stream = Science from before Level changed to PG.
    expect([...formVisibility(chain, { level: "PG", stream: "Science" }).fieldIds]).toEqual(["level"]);
  });

  it("ignores answers for ids that aren't fields on the form (old drafts)", () => {
    const layout: FormLayout = { fields: [{ id: "a", type: "TEXT", logic: { action: "SHOW", fieldId: "gone", operator: "equals", value: "x" } }] };
    expect(formVisibility(layout, { gone: "x" }).fieldIds.size).toBe(0);
  });

  it("hides fields in a hidden section or tab, and a tab with nothing to show", () => {
    const layout: FormLayout = {
      tabs: [{ id: "t1" }, { id: "t2", logic: { action: "SHOW", fieldId: "q1", operator: "equals", value: "yes" } }],
      sections: [{ id: "s1", tabId: "t1" }, { id: "s2", tabId: "t2" }, { id: "s3", tabId: "t1", logic: { action: "HIDE", fieldId: "q1", operator: "equals", value: "yes" } }],
      fields: [
        { id: "q1", tabId: "t1", sectionId: "s1", type: "TEXT" },
        { id: "q2", tabId: "t2", sectionId: "s2", type: "TEXT" },
        { id: "q3", tabId: "t1", sectionId: "s3", type: "TEXT" },
      ],
    };
    const no = formVisibility(layout, { q1: "no" });
    expect([...no.fieldIds]).toEqual(["q1", "q3"]);
    expect([...no.tabIds]).toEqual(["t1"]);
    const yes = formVisibility(layout, { q1: "yes" });
    expect([...yes.fieldIds]).toEqual(["q1", "q2"]);
    expect([...yes.sectionIds]).toEqual(["s1", "s2"]);
  });

  it("shows an opportunity field tagged with a type only when that type is chosen", () => {
    const layout: FormLayout = {
      fields: [
        { id: "type", mapping: "opportunity.opportunityTypeId", type: "SELECT", options: [{ value: "t-mba", label: "MBA" }, { value: "t-phd", label: "PhD" }] },
        { id: "gmat", sourceModule: "opportunity", opportunityTypeId: "t-mba", type: "NUMBER" },
      ],
    };
    expect(formVisibility(layout, { type: "t-phd" }).fieldIds.has("gmat")).toBe(false);
    expect(formVisibility(layout, { type: "t-mba" }).fieldIds.has("gmat")).toBe(true);
  });
});

describe("checkFormValues (U04)", () => {
  const layout: FormLayout = {
    fields: [
      { id: "name", label: "Name", type: "TEXT", mapping: "lead.name", required: true, validation: { max: 20 } },
      { id: "email", label: "Email", type: "EMAIL", mapping: "lead.email", required: true },
      { id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" },
      { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"], mapping: "lead.level" },
      { id: "college", label: "College", type: "TEXT", mapping: "lead.college", required: true, logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
      { id: "course", label: "Course", type: "SELECT", options: [{ value: "c-mba", label: "MBA" }], mapping: "opportunity.title", sourceModule: "opportunity" },
      { id: "subjects", label: "Subjects", type: "CHECKBOX", options: ["Maths", "Physics"], mapping: "lead.subjects" },
      { id: "marks", label: "Marks", type: "NUMBER", mapping: "lead.marks", validation: { min: 0, max: 100 } },
      { id: "dob", label: "Date of birth", type: "DATE", mapping: "lead.dob" },
      { id: "site", label: "Website", type: "URL", mapping: "lead.site" },
      { id: "consent", label: "I agree", type: "CHECKBOX", required: true, mapping: "lead.consent" },
      { id: "cv", label: "CV", type: "FILE", required: true, mapping: "lead.cv" },
    ],
  };
  const good = { name: "Asha", email: " asha@example.com ", phone: "+91 98765 43210", level: "PG", consent: true };

  it("accepts good answers and cleans them the way the server stores them", () => {
    const result = checkFormValues(layout, { ...good, course: "c-mba", subjects: ["Maths"], marks: "88", dob: "2008-04-01", site: "https://asha.example" }, server);
    expect(result.ok).toBe(true);
    expect(result.fieldErrors).toEqual({});
    expect(result.answers).toEqual({
      "lead.name": "Asha",
      "lead.email": "asha@example.com",
      "lead.phone": "+919876543210",
      "lead.level": "PG",
      "opportunity.title": "c-mba",
      "lead.subjects": ["Maths"],
      "lead.marks": 88,
      "lead.dob": "2008-04-01",
      "lead.site": "https://asha.example",
      "lead.consent": true,
    });
  });

  it("requires visible required questions (a FILE question is never required: hosted forms can't take files)", () => {
    const result = checkFormValues(layout, { level: "UG" }, server);
    expect(result.ok).toBe(false);
    expect(result.fieldErrors).toEqual({
      name: "Enter Name.",
      email: "Enter Email.",
      college: "Enter College.",
      consent: 'Tick "I agree" to continue.',
    });
  });

  it("a question hidden by a condition is not required and its answer is dropped", () => {
    const result = checkFormValues(layout, { ...good, college: "Left over" }, server);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.answers)).not.toContain("Left over");
  });

  it.each([
    [{ email: "asha@" }, "email", "Enter a valid email address, like name@example.com."],
    [{ phone: "12ab" }, "phone", PHONE_ERROR],
    [{ level: "Diploma" }, "level", "Choose one of the options."],
    [{ course: "MBA" }, "course", "Choose one of the options."],
    [{ subjects: ["Maths", "Chemistry"] }, "subjects", "Choose from the options shown."],
    [{ marks: "eighty" }, "marks", "Enter a number."],
    [{ marks: "101" }, "marks", "Enter 100 or less."],
    [{ dob: "next tuesday" }, "dob", "Enter a date."],
    [{ site: "javascript:alert(1)" }, "site", "Enter a full web address, like https://example.com."],
    [{ name: "A".repeat(21) }, "name", "Use 20 characters or fewer."],
    [{ name: { first: "A" } }, "name", "Enter text here."],
  ])("refuses %j", (change, fieldId, message) => {
    const result = checkFormValues(layout, { ...good, ...change }, server);
    expect(result.ok).toBe(false);
    expect(result.fieldErrors).toEqual({ [fieldId]: message });
  });

  it("drops answers to unknown keys and to FILE questions", () => {
    const result = checkFormValues(layout, { ...good, status: "WON", cv: "C:/fake.pdf" } as any, server);
    expect(result.ok).toBe(true);
    expect(Object.keys(result.answers)).not.toContain("status");
    expect(Object.keys(result.answers)).not.toContain("lead.cv");
  });

  it("the browser's default phone check is lenient and keeps what was typed", () => {
    const result = checkFormValues(layout, { ...good, phone: "+91 98765 43210" });
    expect(result.ok).toBe(true);
    expect(result.answers["lead.phone"]).toBe("+91 98765 43210");
    expect(checkFormValues(layout, { ...good, phone: "12" }).fieldErrors).toEqual({ phone: PHONE_ERROR });
  });

  it("caps text at the kind's limit even without a builder Max", () => {
    const result = checkFormValues({ fields: [{ id: "t", label: "Note", type: "TEXT" }] }, { t: "x".repeat(501) });
    expect(result.fieldErrors).toEqual({ t: "Use 500 characters or fewer." });
  });
});

describe("checkFormSubmission (payload keyed the way the browser sends it)", () => {
  it("reads answers by mapping, then label, then id", () => {
    const fields = [
      { id: "f1", label: "Email", mapping: "lead.email", type: "EMAIL" },
      { id: "f2", label: "City", type: "TEXT" },
      { id: "f3", type: "TEXT" },
    ];
    expect(formAnswersByFieldId(fields, { "lead.email": "a@b.in", City: "Pune", f3: "x", other: "y" })).toEqual({ f1: "a@b.in", f2: "Pune", f3: "x" });
    expect(checkFormSubmission({ fields }, { "lead.email": "a@b.in", City: "Pune" }).answers).toEqual({ "lead.email": "a@b.in", City: "Pune" });
  });

  it("FormValidationError carries the messages; describeFormErrors names the questions", () => {
    const error = new FormValidationError({ f1: "Enter Email." });
    expect(error.message).toBe("FORM_VALIDATION");
    expect(error.fieldErrors).toEqual({ f1: "Enter Email." });
    expect(describeFormErrors([{ id: "f1", label: "Email" }], error.fieldErrors)).toBe("Email: Enter Email.");
  });
});
