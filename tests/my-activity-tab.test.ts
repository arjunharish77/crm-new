import { describe, expect, it } from "vitest";
import { auditActionLabel, auditFieldChanges, auditHref, auditNoun, auditSentenceText, auditTypeKey, auditTypeLabel, fieldLabel } from "@/lib/display/audit";

const row = (over: Partial<Parameters<typeof auditSentenceText>[1]> = {}) => ({ action: "CREATE", entityType: "BADGE", entityId: "b1", recordName: "Star caller", ...over });

describe("audit entries in words", () => {
  it("says who did what to which record", () => {
    expect(auditSentenceText("Ananya", row())).toBe("Ananya created badge Star caller");
    expect(auditSentenceText("Ananya", row({ action: "UPDATE", entityType: "LEAD", recordName: "Rohan Mehta" }))).toBe("Ananya changed lead Rohan Mehta");
  });

  it("names the lead when the record has no name of its own", () => {
    expect(auditSentenceText("Ananya", row({ entityType: "NOTE", recordName: null, leadId: "l1", leadName: "Rohan" }))).toBe("Ananya created note for Rohan");
    expect(auditSentenceText("Ananya", row({ entityType: "NOTE", recordName: null }))).toBe("Ananya created note");
  });

  it("treats camelCase and upper-case record types as one", () => {
    expect(auditTypeKey("CommunicationDomain")).toBe("COMMUNICATION_DOMAIN");
    expect(auditTypeLabel("CommunicationDomain")).toBe("Email domain");
    expect(auditNoun("API_KEY")).toBe("API key");
  });

  it("drops the record type repeated in an action", () => {
    expect(auditSentenceText("Ananya", row({ action: "COMMUNICATION_TEMPLATE_RENAMED", entityType: "COMMUNICATION_TEMPLATE", recordName: "Welcome" }))).toBe("Ananya renamed message template Welcome");
  });

  it("says who joined or left a team, and opens Teams", () => {
    const member = row({ action: "TEAM_MEMBER_ADDED", entityType: "TEAM_MEMBER", entityId: "u1", recordName: "Rahul Verma" });
    expect(auditSentenceText("Ananya", member)).toBe("Ananya added team member Rahul Verma");
    expect(auditSentenceText("Ananya", { ...member, action: "TEAM_MEMBER_REMOVED" })).toBe("Ananya removed team member Rahul Verma");
    expect(auditHref(member, { isAdmin: true })).toBe("/dashboard/settings/access/teams");
  });

  it("says whose main team was changed, and opens Users", () => {
    const moved = row({ action: "MAIN_TEAM_CHANGED", entityType: "USER", entityId: "u1", recordName: "Rahul Verma" });
    expect(auditSentenceText("Ananya", moved)).toBe("Ananya changed the main team for Rahul Verma");
    expect(auditHref(moved, { isAdmin: true })).toBe("/dashboard/settings/access/users");
  });

  it("uses whole phrases for events, and never shows a raw value for an unknown one", () => {
    expect(auditSentenceText("Ananya", row({ action: "USER_INVITATION_CREATED", entityType: "USER", recordName: "Dev" }))).toBe("Ananya sent an invitation for Dev");
    expect(auditSentenceText("Ananya", row({ action: "SOME_NEW_THING", entityType: "ODD_RECORD", recordName: null }))).toBe("Ananya did “Some new thing” on odd record");
    expect(auditActionLabel("UPDATE")).toBe("Changed");
    expect(auditActionLabel("MFA_ADMIN_RESET")).toBe("Reset two-factor sign-in");
  });

  it("links to the record, its lead, or an admin's Settings page", () => {
    const admin = { isAdmin: true };
    expect(auditHref(row({ entityType: "LEAD", entityId: "l1" }), admin)).toBe("/dashboard/leads/l1");
    expect(auditHref(row({ entityType: "LEAD", entityId: "l1", action: "DELETE" }), admin)).toBeNull();
    expect(auditHref(row({ entityType: "NOTE", leadId: "l2" }), { isAdmin: false })).toBe("/dashboard/leads/l2");
    expect(auditHref(row(), admin)).toBe("/dashboard/settings/rewards/gamification");
    expect(auditHref(row(), { isAdmin: false })).toBeNull();
  });

  it("lists field changes with labels and plain values", () => {
    expect(auditFieldChanges({ diff: { isActive: { before: true, after: false } }, before: {}, after: {} })).toEqual([{ field: "isActive", label: "Is active", before: "Yes", after: "No" }]);
    expect(auditFieldChanges({ before: null, after: { id: "x", tenantId: "t", name: "Star", tags: ["a", "b"] }, diff: null })).toEqual([
      { field: "name", label: "Name", before: "—", after: "Star" },
      { field: "tags", label: "Tags", before: "—", after: "a, b" },
    ]);
    expect(auditFieldChanges(null)).toEqual([]);
    expect(fieldLabel("ownerId")).toBe("Owner");
  });

  // Owner, 27 Dec 2026: no raw data in an entry. The stored data stays under Technical details.
  it("shows no stored data: names for IDs, words for codes, parts of a setting, workspace dates", () => {
    const [owner, lost] = ["0d3c1f8e-5a1b-4c39-9d7e-1a2b3c4d5e6f", "1d3c1f8e-5a1b-4c39-9d7e-1a2b3c4d5e6f"];
    const rows = (changes: object, names = {}) => auditFieldChanges(changes, names).map(({ label, before, after }) => [label, before, after]);
    expect(rows({ before: { ownerId: owner }, after: { ownerId: lost } }, { [owner]: "Demo Counsellor" })).toEqual([["Owner", "Demo Counsellor", "An item without a name"]]);
    expect(rows({ before: { status: "OPEN", trigger: "LEAD_CREATED", company: "MBA" }, after: { status: "CLOSED", trigger: "TASK_CREATED", company: "BBA" } }))
      .toEqual([["Status", "Open", "Closed"], ["Trigger", "Lead created", "Task created"], ["Company", "MBA", "BBA"]]);
    expect(rows({ before: { hours: { start: "09:00", end: "18:00" } }, after: { hours: { start: "10:00", end: "18:00" } } })).toEqual([["Hours › Start", "09:00", "10:00"]]);
    expect(rows({ before: null, after: { filters: { field: "source", value: "Website" }, steps: [{ a: 1 }, { a: 2 }] } })).toEqual([["Filters", "—", "Field: source; Value: Website"], ["Steps", "—", "2 items"]]);
    expect(rows({ before: null, after: { dueAt: "2026-12-27T04:30:00.000Z" } })[0][2]).toMatch(/^27\/12\/2026, /);
    expect(rows({ diff: { addedLeadIds: [owner, lost], source: "AUTOMATION" } })).toEqual([["Added lead", "—", "2 items"]]);
    expect(JSON.stringify(rows({ before: { a: { b: { c: { d: { e: 1 } } } } }, after: { a: null } }))).not.toContain("{\\\"");
  });
});
