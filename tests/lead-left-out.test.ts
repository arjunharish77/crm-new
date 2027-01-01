import { describe, expect, it } from "vitest";
import { LEFT_OUT, leftOutLines, leftOutWarnings } from "@/lib/capture/left-out";
import { captureAnswer, leadBody } from "@/lib/server/capture/answer";
import { captureSettings } from "@/lib/capture/settings";
import { searchableText } from "@/lib/server/list-filters";
import { hideContactsInText, HIDDEN_EMAIL, HIDDEN_NAME, HIDDEN_NUMBER, restoreContactsInText } from "@/lib/server/record-privacy";

// What a lead was sent with and couldn't keep (owner, 1 Jan 2027): on its timeline, but not for people who may not see that field.
const without = (...fields: string[]) => ({ id: "u1", tenantId: "t1", permissionTemplates: [{ permissions: { fieldPermissions: { lead: Object.fromEntries(fields.map((field) => [field, "hidden"])) } } }] }) as any;
const everything = { id: "u2", tenantId: "t1" } as any;
const left = [{ field: "email" as const, sent: "asha at example.com, 9876543210" }, { field: "name" as const, sent: "Asha Rao and everybody else" }];
const notes = ["Came in through the API key “Website”. This lead was created.", ...leftOutLines(left), "Second line."].join("\n");

describe("the timeline of a lead with a wrong email", () => {
  it("keeps exactly what was sent", () => {
    expect(hideContactsInText(everything, notes)).toBe(notes);
    expect(notes).toContain("\nThe email that was sent isn't a valid address: asha at example.com, 9876543210\n");
  });
  it("hides the whole of it from people who may not see emails, and nothing else", () => {
    expect(hideContactsInText(without("email"), notes)).toBe(notes.replace("asha at example.com, 9876543210", HIDDEN_EMAIL));
    expect(hideContactsInText(without("email", "phone"), notes)).toBe(notes.replace("asha at example.com, 9876543210", HIDDEN_EMAIL));
    expect(hideContactsInText(without("phone"), notes)).toBe(notes.replace("9876543210", HIDDEN_NUMBER));
  });
  it("hides a name that was shortened where names are hidden", () => {
    const seen = hideContactsInText(without("name"), notes);
    expect(seen).toContain(`${LEFT_OUT.name}${HIDDEN_NAME}\n`);
    expect(seen).not.toContain("Asha Rao");
    expect(seen).toContain("asha at example.com");
  });
  it.each([["email"], ["name"], ["email", "name", "phone"]])("comes back when somebody who doesn't see it saves the text (%s %s %s)", (...fields) => {
    const user = without(...fields.filter((field) => typeof field === "string")), seen = hideContactsInText(user, notes);
    expect(restoreContactsInText(user, notes, seen)).toBe(notes);
    expect(restoreContactsInText(user, notes, `${seen}\nCalled back.`)).toBe(`${notes}\nCalled back.`);
  });
  it("isn't found by a search either", () => {
    expect(searchableText(without("email"), "notes")).toContain("isn''t a valid address: [^\\n]*");
    expect(searchableText(without("company"), "notes")).toContain(LEFT_OUT.company);
    expect(searchableText(everything, "notes")).toBe("notes");
  });
  it("is cut when it is very long", () => {
    expect([...leftOutLines([{ field: "name", sent: "😀".repeat(5000) }])[0]].length).toBe(LEFT_OUT.name.length + 2001);
  });
});

describe("the answer to who sent it", () => {
  const settings = captureSettings.parse({}), lead = (more: object) => ({ result: "CREATED", leadId: "l1", fields: [], matchedBy: null, ownerId: null, lead: { id: "l1", email: null }, ...more }) as any;
  const body = (more: object) => captureAnswer(leadBody(lead(more), settings, { connection: null, mayRead: false }));
  it("says what was left out, without repeating it", () => {
    expect(body({ left }).warnings).toEqual(leftOutWarnings(left));
    expect(JSON.stringify(body({ left }).warnings)).not.toMatch(/asha|9876/i);
    expect(leftOutWarnings(left)[0]).toEqual({ field: "email", message: "The email isn't a valid address, so it was left out. What was sent is on the lead's timeline." });
  });
  it("says it also for a lead that was there, and for one that isn't theirs to open", () => {
    expect(body({ left, result: "UNCHANGED" }).warnings).toHaveLength(2);
    expect(Object.keys(body({ left, result: "UNCHANGED", lead: null })).sort()).toEqual(["capture", "warnings"]);
  });
  it("has no warnings when everything was right", () => {
    expect("warnings" in body({ left: [] }) || "warnings" in body({})).toBe(false);
  });
});
