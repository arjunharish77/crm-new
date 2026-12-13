import { describe, expect, it } from "vitest";
import { FORM_HONEYPOT_FIELD, formAnswersOnly, formModulesAnswered, splitFormPayloadByModule } from "@/lib/forms/form-answers";

const form = {
  config: {
    fields: [
      { id: "f1", label: "Email", mapping: "lead.email" },
      { id: "f2", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
      { id: "f3", label: "City" },
      { id: "f4", label: "Notes", mapping: "activity.notes", sourceModule: "activity", activityTypeId: "type-visit" },
    ],
  },
};

describe("form answers", () => {
  it("groups answers to the form's fields by record type", () => {
    const data = splitFormPayloadByModule(form, { "lead.email": "a@b.in", "opportunity.title": "MBA", City: "Pune", "activity.notes": "hi" });
    expect(data).toEqual({ lead: { email: "a@b.in", City: "Pune" }, opportunity: { title: "MBA" }, activity: { notes: "hi", typeId: "type-visit" }, task: {} });
    expect(formModulesAnswered(data)).toEqual(["lead", "opportunity", "activity"]);
  });

  it("ignores every key that isn't a field on the form", () => {
    const data = splitFormPayloadByModule(form, {
      "lead.email": "a@b.in",
      status: "WON",
      source: "Hacked",
      "lead.status": "WON",
      "opportunity.stageId": "stage-x",
      "task.title": "Injected",
      _context: { leadId: "victim" },
    });
    expect(data).toEqual({ lead: { email: "a@b.in" }, opportunity: {}, activity: {}, task: {} });
  });

  it("keeps only answers to form fields for the stored submission, keyed by mapping or label", () => {
    expect(formAnswersOnly(form, { "lead.email": "a@b.in", City: "Pune", status: "WON", _context: { leadId: "victim" }, empty: "" })).toEqual({ "lead.email": "a@b.in", City: "Pune" });
  });

  it("reads own properties only", () => {
    const tricky = { config: { fields: [{ id: "x", label: "constructor" }] } };
    expect(formAnswersOnly(tricky, {})).toEqual({});
  });

  it("exposes the honeypot field name", () => {
    expect(FORM_HONEYPOT_FIELD).toBe("hp_website_url");
  });
});
