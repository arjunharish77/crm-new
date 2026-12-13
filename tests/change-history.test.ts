import { describe, expect, it } from "vitest";
import { groupChangeEntries, historyContextFrom, toChangeEntry, type AuditRowLike } from "@/lib/server/change-history";

const ctx = historyContextFrom({
  user: { id: "viewer", tenantId: "t1", isTenantAdmin: false, role: { permissions: { fieldPermissions: { leads: { secret_note: "hidden", email: "hidden" } } } } },
  phoneCountry: "IN",
  users: new Map([["u-priya", { name: "Priya Nair", email: "p@x.com" }], ["u-ravi", { name: "Ravi K", email: "r@x.com" }]]),
  leadStatuses: new Map([["NEW", "New"], ["CONTACTED", "Contacted"]]),
  stages: new Map([["s1", "Applied"], ["s2", "Enrolled"]]),
  opportunityTypes: new Map(),
  activityTypes: new Map([["call", "Call"]]),
  records: new Map([["lead-loser", "Asha (old)"]]),
  customFields: new Map([
    ["LEAD:course", { label: "Course", type: "DROPDOWN", options: [{ value: "mba", label: "MBA" }, { value: "bba", label: "BBA" }] }],
    ["LEAD:langs", { label: "Languages", type: "MULTI_SELECT", options: [{ value: "en", label: "English" }, { value: "hi", label: "Hindi" }] }],
    ["LEAD:hostel", { label: "Needs hostel", type: "BOOLEAN", options: [] }],
    ["LEAD:fee", { label: "Fee quoted", type: "CURRENCY", options: [] }],
    ["LEAD:visit", { label: "Campus visit", type: "DATE", options: [] }],
    ["LEAD:secret_note", { label: "Secret", type: "TEXT", options: [] }],
  ]),
  sourceLabels: new Map([["AUTOMATION:a1", "Welcome flow"]]),
});

const row = (over: Partial<AuditRowLike>): AuditRowLike => ({
  id: "r1", action: "UPDATE", entityType: "LEAD", entityId: "lead-1", before: null, after: null, diff: null,
  metadata: null, userId: "u-priya", createdAt: "2026-12-03T08:30:00.000Z", ...over,
});
const lead = { type: "LEAD" as const, typeId: null };

describe("toChangeEntry", () => {
  it("labels fields and resolves names, statuses and option labels", () => {
    const entry = toChangeEntry(row({ diff: {
      status: { before: "NEW", after: "CONTACTED" },
      ownerId: { before: "u-priya", after: "u-ravi" },
      "customFields.course": { before: "bba", after: "mba" },
      "customFields.langs": { before: ["en"], after: ["en", "hi"] },
      "customFields.hostel": { before: null, after: true },
      "customFields.fee": { before: 100000, after: 120000 },
      "customFields.visit": { before: null, after: "2026-12-10T00:00:00.000Z" },
      updatedAt: { before: "a", after: "b" },
      predictiveScore: { before: 1, after: 2 },
    } }), ctx, lead)!;
    expect(entry.by).toEqual({ text: "Priya Nair", href: null, kind: "USER", isPerson: true });
    expect(entry.changes).toEqual([
      { field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" },
      { field: "ownerId", label: "Owner", type: "TEXT", before: "Priya Nair", after: "Ravi K" },
      { field: "customFields.course", label: "Course", type: "TEXT", before: "BBA", after: "MBA" },
      { field: "customFields.langs", label: "Languages", type: "LIST", before: ["English"], after: ["English", "Hindi"] },
      { field: "customFields.hostel", label: "Needs hostel", type: "BOOLEAN", before: null, after: true },
      { field: "customFields.fee", label: "Fee quoted", type: "MONEY", before: 100000, after: 120000 },
      { field: "customFields.visit", label: "Campus visit", type: "DATE", before: null, after: "2026-12-10T00:00:00.000Z" },
    ]);
  });

  it("never shows hidden fields, core or custom, and drops an update that only touched them", () => {
    const entry = toChangeEntry(row({ diff: { email: { before: "a@x", after: "b@x" }, "customFields.secret_note": { before: "x", after: "y" }, name: { before: "A", after: "B" } } }), ctx, lead)!;
    expect(entry.changes.map((change) => change.field)).toEqual(["name"]);
    expect(toChangeEntry(row({ diff: { email: { before: "a", after: "b" }, updatedAt: { before: 1, after: 2 } } }), ctx, lead)).toBeNull();
  });

  it("formats phone numbers with the workspace country", () => {
    const entry = toChangeEntry(row({ diff: { phone: { before: null, after: "9876543210" } } }), ctx, lead)!;
    expect(entry.changes[0]).toMatchObject({ label: "Phone", type: "TEXT", after: "+91-9876543210" });
  });

  it("reads legacy import diffs that hold only the new value", () => {
    const entry = toChangeEntry(row({ diff: { company: "Globex", customFields: { course: "mba" } } }), ctx, lead)!;
    expect(entry.changes).toEqual([
      { field: "company", label: "Company", type: "TEXT", beforeUnknown: true, after: "Globex" },
      { field: "customFields.course", label: "Course", type: "TEXT", beforeUnknown: true, after: "MBA" },
    ]);
  });

  it("reads A3-3 AUTOMATION_UPDATE rows and fills the automation's name", () => {
    const entry = toChangeEntry(row({ action: "AUTOMATION_UPDATE", diff: { source: "AUTOMATION", automationId: "a1", fields: { status: "CONTACTED" } } }), ctx, lead)!;
    expect(entry.action).toBe("UPDATE");
    expect(entry.by.text).toBe("Automation: Welcome flow");
    expect(entry.changes).toEqual([{ field: "status", label: "Status", type: "TEXT", beforeUnknown: true, after: "Contacted" }]);
  });

  it("shows an assignment by rule with the previous owner", () => {
    const entry = toChangeEntry(row({ action: "ASSIGN", userId: "u-ravi", before: { ownerId: "u-priya" }, after: { ownerId: "u-ravi" }, diff: { reason: "Round robin" }, metadata: { source: { kind: "ASSIGNMENT_RULE", id: "r9", label: "Delhi leads" } } }), ctx, lead)!;
    expect(entry.by.text).toBe("Assignment rule: Delhi leads");
    expect(entry.by.href).toBeNull(); // admin-only link, viewer is not an admin
    expect(entry.reason).toBe("Round robin");
    expect(entry.changes).toEqual([{ field: "ownerId", label: "Owner", type: "TEXT", before: "Priya Nair", after: "Ravi K" }]);
  });

  it("lists a created record's starting values and names a merge", () => {
    const created = toChangeEntry(row({ action: "CREATE", after: { id: "lead-1", tenantId: "t1", name: "Asha", status: "NEW", email: null, customFields: { course: "mba" } }, metadata: { source: { kind: "WEB_FORM", id: "f1", label: "Admissions" } } }), ctx, lead)!;
    expect(created.action).toBe("CREATE");
    expect(created.by.text).toBe("Web form: Admissions");
    expect(created.changes.map((change) => `${change.label}=${change.after}`)).toEqual(["Name=Asha", "Status=New", "Course=MBA"]);
    const merged = toChangeEntry(row({ action: "MERGE", before: { name: "Asha" }, after: { name: "Asha Rao" }, diff: { loserId: "lead-loser", mergeAuditId: "m1" } }), ctx, lead)!;
    expect(merged.reason).toBe("Merged with Asha (old)");
    expect(merged.changes).toEqual([{ field: "name", label: "Name", type: "TEXT", before: "Asha", after: "Asha Rao" }]);
  });

  it("ignores actions that aren't record changes", () => {
    expect(toChangeEntry(row({ action: "PRIVILEGED_ACTION_REQUESTED", diff: { x: 1 } }), ctx, lead)).toBeNull();
  });
});

describe("groupChangeEntries", () => {
  const make = (id: string, at: string, by: string, changes: any[], action: any = "UPDATE") => ({ id, at, action, reason: null, by: { text: by, href: null, kind: "USER" as const, isPerson: true }, changes });

  it("joins one save's rows by the same actor and keeps the oldest before and newest after", () => {
    const groups = groupChangeEntries([
      make("b", "2026-12-03T08:30:01.000Z", "Priya", [{ field: "status", label: "Status", type: "TEXT", before: "Contacted", after: "Qualified" }]),
      make("a", "2026-12-03T08:30:00.000Z", "Priya", [{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }, { field: "name", label: "Name", type: "TEXT", before: "A", after: "B" }]),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].changes).toEqual([
      { field: "status", label: "Status", type: "TEXT", before: "New", after: "Qualified" },
      { field: "name", label: "Name", type: "TEXT", before: "A", after: "B" },
    ]);
  });

  it("lets a CREATE absorb the update right after it, but not other actors or later saves", () => {
    const groups = groupChangeEntries([
      make("u2", "2026-12-03T09:00:00.000Z", "Priya", [{ field: "name", label: "Name", type: "TEXT", before: "B", after: "C" }]),
      make("u1", "2026-12-03T08:30:01.000Z", "Automation: Welcome flow", [{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }]),
      make("u0", "2026-12-03T08:30:00.500Z", "Priya", [{ field: "ownerId", label: "Owner", type: "TEXT", before: null, after: "Ravi" }]),
      make("c", "2026-12-03T08:30:00.000Z", "Priya", [{ field: "name", label: "Name", type: "TEXT", beforeUnknown: true, after: "B" }], "CREATE"),
    ]);
    expect(groups.map((group) => [group.id, group.action, group.changes.length])).toEqual([["u2", "UPDATE", 1], ["u1", "UPDATE", 1], ["u0", "CREATE", 2]]);
  });
});
