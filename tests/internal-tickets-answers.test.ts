import { describe, expect, it } from "vitest";
import { questionSchema, type TicketQuestion } from "@/lib/internal-tickets/category";
import { checkAnswers, fileIdsOf } from "@/lib/server/internal-tickets/answers";
import { TicketError } from "@/lib/server/internal-tickets/errors";

const question = (id: string, type: TicketQuestion["type"], more: object = {}) => questionSchema.parse({ id, label: id, type, ...more });
const refused = (questions: TicketQuestion[], given: unknown) => {
  try { checkAnswers(questions, given); } catch (error) { if (error instanceof TicketError) return { message: error.message, status: error.status, fields: error.fields }; throw error; }
  return null;
};
const EVERY = [question("text", "TEXT"), question("number", "NUMBER"), question("date", "DATE"), question("choice", "CHOICE", { options: ["Bonafide", "Transfer"] }), question("yes", "YES_NO"), question("file", "FILE")];

describe("the answers to a category's questions", () => {
  it("keeps each kind in its own form", () => {
    expect(checkAnswers(EVERY, { text: "  A101 ", number: "1,250.50", date: "2027-01-26", choice: "Transfer", yes: false, file: ["f1", "f1", 5, "f2"] })).toEqual({
      answers: { text: "A101", number: 1250.5, date: "2027-01-26", choice: "Transfer", yes: false }, files: [{ questionId: "file", fileIds: ["f1", "f2"] }],
    });
  });
  it("leaves out empty answers and ones to questions it doesn't have", () => {
    expect(checkAnswers(EVERY, { text: " ", number: "", date: null, file: [], other: "x" })).toEqual({ answers: {}, files: [] });
    for (const nothing of [null, undefined, "x", ["x"]]) expect(checkAnswers(EVERY, nothing)).toEqual({ answers: {}, files: [] });
  });
  it("marks every wrong answer at once, beside its question", () => {
    expect(refused(EVERY, { text: "a".repeat(2001), number: "ten", date: "2027-02-30", choice: "Other", yes: "yes", file: Array.from({ length: 11 }, (_, index) => `f${index}`) })).toEqual({
      message: "Answer the marked questions.", status: 400,
      fields: { "answers.text": "Keep it under 2,000 characters.", "answers.number": "Enter a number.", "answers.date": "Choose a date.", "answers.choice": "Choose one of the options.", "answers.yes": "Choose yes or no.", "answers.file": "Attach up to 10 files." },
    });
  });
  it("asks for the ones that are needed; no and zero are answers", () => {
    const needed = EVERY.map((entry) => ({ ...entry, required: true }));
    expect(refused(needed, {})?.fields).toEqual({ "answers.text": "This is needed.", "answers.number": "This is needed.", "answers.date": "This is needed.", "answers.choice": "This is needed.", "answers.yes": "This is needed.", "answers.file": "Attach a file." });
    expect(refused([needed[1], needed[4]], { number: 0, yes: false })).toBeNull();
  });
});

describe("the files of one message", () => {
  it("takes up to ten, each once", () => {
    expect(fileIdsOf(["a", "a", "", null, "b"])).toEqual(["a", "b"]);
    expect(fileIdsOf("a")).toEqual([]);
    expect(() => fileIdsOf(Array.from({ length: 11 }, (_, index) => `f${index}`))).toThrow("Attach up to 10 files to one message.");
  });
});
