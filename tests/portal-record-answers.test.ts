import { describe, expect, it } from "vitest";
import type { PortalForm } from "@/lib/portals/forms";
import { answersByTarget, educationLevelOf, newAnswers, recordTargets, typesForField } from "@/lib/portals/record-answers";

const form = (fields: Array<Record<string, unknown>>) => ({ id: "f", name: "Application", purpose: "SUBMISSION", steps: [{ id: "s", title: "One", fields: fields.map((field, index) => ({ id: `q${index}`, label: "Question", required: false, width: "full", ...field })) }] }) as unknown as PortalForm;
const print = (value: unknown) => JSON.stringify(value);

describe("answers that go to the record's own fields", () => {
  it("reads the levels of education people write, and guesses at nothing else", () => {
    for (const [word, level] of [["CLASS_10", "CLASS_10"], ["12", "CLASS_12"], ["12th", "CLASS_12"], ["Class 12", "CLASS_12"], ["Bachelor's degree", "BACHELORS"], ["Bachelor’s degree", "BACHELORS"], ["Graduate", "BACHELORS"], ["master", "MASTERS"], ["Ph.D.", "DOCTORATE"]]) expect(educationLevelOf(word), word).toBe(level);
    for (const word of ["Diploma", "", null, 12, "Twelve years of work", "xi"]) expect(educationLevelOf(word), String(word)).toBeNull();
    expect(educationLevelOf("b1", "Bachelor's degree")).toBe("BACHELORS");
  });
  it("collects only what belongs to this kind of record", () => {
    const asked = form([
      { key: "hostel", type: "yesno", mapTo: "application.custom.hostel" }, { key: "city", type: "text", mapTo: "lead.custom.city" }, { key: "deal", type: "text", mapTo: "opportunity.custom.deal" },
      { key: "level", type: "select", mapTo: "application.educationLevel", options: [{ value: "a", label: "Class 12" }] }, { key: "marks", type: "number", mapTo: "application.percentage" },
      { key: "exams", type: "multiselect", mapTo: "application.entranceExams", options: [{ value: "c", label: "CAT" }, { value: "m", label: "MAT" }] }, { key: "home", type: "address", mapTo: "application.custom.home" },
    ]);
    const answers = { hostel: false, city: "Pune", deal: "x", level: "a", marks: 71.5, exams: ["c", "m"], home: { line1: "1 Road", city: "Pune" } };
    expect(answersByTarget("education", asked, answers)).toEqual({ "application.custom.hostel": false, "application.educationLevel": "CLASS_12", "application.percentage": 71.5, "application.entranceExams": ["CAT", "MAT"], "application.custom.home": "1 Road, Pune" });
    expect(answersByTarget("request", asked, answers)).toEqual({ "opportunity.custom.deal": "x" });
  });
  it("leaves out marks that can't be a percentage and takes the answered one of two questions", () => {
    expect(answersByTarget("education", form([{ key: "marks", type: "number", mapTo: "application.percentage" }]), { marks: 540 })).toEqual({});
    expect(answersByTarget("education", form([{ key: "a", type: "text", mapTo: "application.custom.x" }, { key: "b", type: "text", mapTo: "application.custom.x" }]), { a: "first" })).toEqual({ "application.custom.x": "first" });
  });
  it("sends an answer again only when the person changed it, and empties one they took away", () => {
    const first = newAnswers({ "application.custom.x": "1", "application.custom.y": "2", "application.percentage": 60, "application.custom.z": null }, {}, print);
    expect(first.values).toEqual({ custom: { x: "1", y: "2" }, facts: { percentage: 60 } });
    expect(newAnswers({ "application.custom.x": "1", "application.custom.y": "2", "application.percentage": 60 }, first.sent, print).any).toBe(false);
    const second = newAnswers({ "application.custom.x": "1", "application.custom.y": "3", "application.percentage": null }, first.sent, print);
    expect(second.values).toEqual({ custom: { y: "3" }, facts: { percentage: null } });
    expect(Object.keys(second.sent).sort()).toEqual(["application.custom.x", "application.custom.y"]);
  });
  it("offers a field only to questions that fit it", () => {
    expect(typesForField("BOOLEAN")).toEqual(["yesno"]);
    expect(typesForField("TEXT")).not.toContain("yesno");
    expect(recordTargets("education", [{ key: "score", label: "Score", type: "NUMBER", program: "MBA" }])).toEqual([{ key: "application.custom.score", label: "Score (MBA)", group: "Application", types: ["number"] }]);
    expect(recordTargets("request", [{ key: "size", label: "Size" }])[0]).toMatchObject({ key: "opportunity.custom.size", group: "Opportunity" });
  });
});
