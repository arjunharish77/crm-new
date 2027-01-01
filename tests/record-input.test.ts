import { describe, expect, it } from "vitest";
import { activityCreate, activityUpdate, caseCreate, caseUpdate, checkLeadValues, leadCreate, leadUpdate, noteCreate, noteUpdate, opportunityCreate, opportunityUpdate, taskCreate, taskUpdate, tidySentLead } from "@/lib/record-input";
import { checkInput } from "@/lib/server/check-input";
import { UserError } from "@/lib/user-error";

const refusal = (work: () => unknown): UserError => { try { work(); } catch (error) { if (error instanceof UserError) return error; throw error; } throw new Error("nothing was refused"); };
const fields = (work: () => unknown) => Object.keys(refusal(work).fieldErrors ?? {});

describe("a lead's own values (INT-14)", () => {
  it("trims spaces and takes out control and direction characters", () => {
    expect(checkLeadValues({ name: "  Asha\u202e Rao\t\n ", email: " asha@example.com ", company: "\u0000Blue\u200b Sky ", source: "  " })).toEqual({ name: "Asha Rao", email: "asha@example.com", company: "Blue Sky", source: null });
  });
  it("keeps names of other scripts whole", () => {
    for (const name of ["आशा राव", "ക്ഷ\u200dമ", "شيماء", "李小龙", "👩\u200d👩\u200d👧 Family", "नेहा क\u094d\u200cष", "José Ñúñez", "O'Brien-Smith, Jr."]) expect(checkLeadValues({ name }).name).toBe(name);
  });
  it("wants a name of 1 to 200 characters that can be seen", () => {
    for (const name of ["", "   ", "\u200b\u202e", "\u200d", null]) expect(fields(() => checkLeadValues({ name }))).toEqual(["name"]);
    expect(checkLeadValues({ name: "a".repeat(200) }).name).toHaveLength(200);
    expect(refusal(() => checkLeadValues({ name: "a".repeat(201) }))).toMatchObject({ status: 400, fieldErrors: { name: "The name can have at most 200 characters." } });
    // Signs under and over a letter aren't characters of their own.
    expect(checkLeadValues({ name: "नि".repeat(150) }).name).toHaveLength(300);
    // But nobody fills the index with them either.
    expect(fields(() => checkLeadValues({ name: `a${"\u0301".repeat(2000)}` }))).toEqual(["name"]);
  });
  it("wants one valid email, or none", () => {
    expect(checkLeadValues({ email: "" }).email).toBeNull();
    expect(checkLeadValues({ email: null }).email).toBeNull();
    expect(fields(() => checkLeadValues({ email: "asha@example" }))).toEqual(["email"]);
    expect(fields(() => checkLeadValues({ email: "a@example.com, b@example.com" }))).toEqual(["email"]);
  });
  it("limits company and source, and says every field that is wrong", () => {
    expect(fields(() => checkLeadValues({ name: "Asha", email: "x", company: "c".repeat(501), source: "s".repeat(501) }))).toEqual(["email", "company", "source"]);
  });
  it("turns a number into text and refuses a list or a group", () => {
    expect(checkLeadValues({ name: 42 as never, source: 7 as never })).toEqual({ name: "42", source: "7" });
    expect(fields(() => checkLeadValues({ name: { first: "Asha" } as never }))).toEqual(["name"]);
  });
  it("leaves every other key alone and adds none", () => {
    const sent = { status: "NEW", customFields: { a: 1 }, anything: true };
    expect(checkLeadValues(sent)).toEqual(sent);
  });
  it("on a lead that is there, refuses only what changes", () => {
    const old = { name: "x".repeat(300), email: "asha@gmail", company: null, source: "  Fair " };
    // A screen that sends everything back.
    expect(checkLeadValues({ ...old, status: "OPEN" }, old)).toEqual({ ...old, status: "OPEN" });
    expect(checkLeadValues({ email: " asha@gmail " }, old).email).toBe("asha@gmail");
    expect(fields(() => checkLeadValues({ email: "asha@yahoo" }, old))).toEqual(["email"]);
    expect(checkLeadValues({ email: "" }, old).email).toBeNull();
    expect(fields(() => checkLeadValues({ name: "x".repeat(299) }, old))).toEqual(["name"]);
  });
});

describe("what arrives by itself", () => {
  it("leaves out a wrong email and keeps what was sent", () => {
    expect(tidySentLead({ name: "Asha", email: "asha@gmail", phone: "1" })).toEqual({ values: { name: "Asha", email: null }, left: [{ field: "email", sent: "asha@gmail" }] });
  });
  it("shortens what is too long and keeps all of it", () => {
    const name = `${"Asha ".repeat(60)}end`, { values, left } = tidySentLead({ name, source: "s".repeat(600) });
    expect([...values.name!].length).toBeLessThanOrEqual(200);
    expect(name.startsWith(values.name!)).toBe(true);
    expect(values.source).toHaveLength(500);
    expect(left).toEqual([{ field: "name", sent: name }, { field: "source", sent: "s".repeat(600) }]);
  });
  it("doesn't cut a letter in two", () => {
    const { values } = tidySentLead({ name: "नि".repeat(300) });
    expect(values.name).toBe("नि".repeat(200));
    expect(tidySentLead({ name: "😀".repeat(300) }).values.name).toBe("😀".repeat(200));
  });
  it("has nothing to say about right or missing values", () => {
    expect(tidySentLead({ name: " Asha ", email: "", company: null })).toEqual({ values: { name: "Asha", email: null, company: null }, left: [] });
    expect(tidySentLead({ phone: "1" })).toEqual({ values: {}, left: [] });
  });
});

describe("the shape of each record", () => {
  it("lead: what the screens send", () => {
    const sent = { name: "Asha", email: "", phone: "98765 43210", company: null, source: "Fair", status: "NEW", customFields: { budget: 5, courses: ["MBA"] }, doNotCall: true, somethingElse: { a: 1 } };
    expect(checkInput(leadCreate, sent)).toEqual(sent);
    expect(checkInput(leadUpdate, { status: "OPEN" })).toEqual({ status: "OPEN" });
    expect(refusal(() => checkInput(leadCreate, { email: "asha@example.com" })).message).toBe("Lead name is required.");
    expect(refusal(() => checkInput(leadUpdate, { name: " " })).message).toBe("Lead name is required.");
    expect(fields(() => checkInput(leadCreate, { name: "Asha", email: "asha@gmail" }))).toEqual(["email"]);
    // An update is judged where the lead's own values are known.
    expect(checkInput(leadUpdate, { email: "asha@gmail" })).toEqual({ email: "asha@gmail" });
    expect(fields(() => checkInput(leadUpdate, { company: ["a"], customFields: "x", ownerId: 5 }))).toEqual(["company", "ownerId", "customFields"]);
    expect(fields(() => checkInput(leadUpdate, []))).toEqual([""]);
  });
  it("opportunity: an amount as a number or as text, a date as it is typed", () => {
    const sent = { title: "MBA 2027", leadId: "l1", opportunityTypeId: "t1", stageId: "", amount: "50000", expectedCloseDate: "2027-05-01", priority: "HIGH", customFields: {}, extra: 1 };
    expect(checkInput(opportunityCreate, sent)).toEqual(sent);
    expect(checkInput(opportunityUpdate, { amount: "", expectedCloseDate: "", stageChangeNote: "paid" })).toEqual({ amount: null, expectedCloseDate: null, stageChangeNote: "paid" });
    expect(checkInput(opportunityUpdate, { amount: 12.5 })).toEqual({ amount: 12.5 });
    for (const amount of ["five", "1,00,000x", -1, 1e13, true, {}]) expect(fields(() => checkInput(opportunityCreate, { ...sent, amount })), String(amount)).toEqual(["amount"]);
    expect(fields(() => checkInput(opportunityCreate, { ...sent, expectedCloseDate: "March 2027" }))).toEqual(["expectedCloseDate"]);
    expect(fields(() => checkInput(opportunityCreate, { ...sent, title: "t".repeat(251) }))).toEqual(["title"]);
    expect(refusal(() => checkInput(opportunityCreate, { title: "MBA" })).message).toBe("Title, lead, and opportunity type are required.");
  });
  it("activity", () => {
    const sent = { typeId: "t1", leadId: "l1", opportunityId: null, outcome: "", notes: "Called\nagain", dueAt: "2027-01-05T10:00", customFields: { a: 1 }, objectId: "o" };
    expect(checkInput(activityCreate, sent)).toEqual(sent);
    expect(refusal(() => checkInput(activityCreate, { notes: "x" })).message).toBe("Activity type is required.");
    expect(checkInput(activityUpdate, { completedAt: null })).toEqual({ completedAt: null });
    expect(fields(() => checkInput(activityUpdate, { notes: { a: 1 }, dueAt: "soon" }))).toEqual(["notes", "dueAt"]);
  });
  it("task", () => {
    const sent = { title: "Call back", description: "", status: "OPEN", priority: "HIGH", ownerId: null, dueAt: "2027-01-05T10:00:00.000Z", reminderAt: null, requireCompletionNote: false, escalateAfterMinutes: "30", metadata: { a: 1 } };
    expect(checkInput(taskCreate, sent)).toEqual(sent);
    expect(refusal(() => checkInput(taskCreate, {})).message).toBe("Task title is required.");
    expect(checkInput(taskUpdate, { status: "COMPLETED" })).toEqual({ status: "COMPLETED" });
    expect(fields(() => checkInput(taskUpdate, { title: "", dueAt: "whenever" }))).toEqual(["title", "dueAt"]);
    expect(fields(() => checkInput(taskCreate, { title: "t".repeat(501) }))).toEqual(["title"]);
  });
  it("case", () => {
    const sent = { subject: "Fee", description: "Paid twice", requesterName: "", requesterEmail: "asha@example.com", requesterPhone: null, relatedLeadId: "", queueId: "q" };
    expect(checkInput(caseCreate, sent)).toEqual(sent);
    expect(refusal(() => checkInput(caseCreate, {})).message).toBe("Case subject is required.");
    expect(fields(() => checkInput(caseUpdate, { subject: "  " }))).toEqual(["subject"]);
    expect(fields(() => checkInput(caseCreate, { subject: "Fee", requesterEmail: "asha@gmail" }))).toEqual(["requesterEmail"]);
    expect(checkInput(caseUpdate, { statusKey: "OPEN" })).toEqual({ statusKey: "OPEN" });
  });
  it("note", () => {
    expect(checkInput(noteCreate, { entityType: "LEAD", entityId: "l1", content: " hello ", mentions: ["u1"] })).toEqual({ entityType: "LEAD", entityId: "l1", content: "hello", mentions: ["u1"] });
    expect(refusal(() => checkInput(noteCreate, { entityType: "LEAD", entityId: "l1", content: " " })).message).toBe("Write something first.");
    expect(fields(() => checkInput(noteUpdate, { content: 5 }))).toEqual(["content"]);
  });
});
