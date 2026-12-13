import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: db.execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) }));

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  db.queryOne.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('"systemKey" = $2')) return { id: "type-form-submission" };
    if (text.includes('from "ObjectDefinition"')) return { id: "object-activity" };
    if (text.includes('insert into "Activity"')) return { id: "activity-log-1" };
    return null;
  });
});

describe("logFormSubmissionOnLead (U05: a repeat submission on the existing lead's timeline)", () => {
  it("adds a completed 'Form submission' activity to the lead, by the form's actor", async () => {
    const { logFormSubmissionOnLead } = await import("@/lib/repositories/activities-postgres");
    const id = await logFormSubmissionOnLead({ tenantId: "tenant-1", leadId: "lead-7", actorId: "owner-1", formName: "Admissions enquiry", action: "SKIP", matchedBy: "email" });
    expect(id).toBe("activity-log-1");
    const lookup = db.queryOne.mock.calls.find((call) => String(call[0]).includes('"systemKey" = $2'))!;
    expect(lookup[1]).toEqual(["tenant-1", "FORM_SUBMISSION"]);
    const insert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(insert[1]).toEqual(expect.arrayContaining(["tenant-1", "type-form-submission", "lead-7", "owner-1"]));
    expect(insert[1].find((value: unknown) => typeof value === "string" && value.startsWith("Submitted"))).toBe(
      'Submitted the form "Admissions enquiry" again (matched by email). The lead wasn\'t changed: this form keeps existing leads as they are.',
    );
  });

  it("says when a duplicate rule stopped a second lead (amended after owner A8 decision 2)", async () => {
    const { logFormSubmissionOnLead } = await import("@/lib/repositories/activities-postgres");
    await logFormSubmissionOnLead({ tenantId: "tenant-1", leadId: "lead-7", actorId: "owner-1", formName: "Admissions enquiry", action: "CREATE_BLOCKED", matchedBy: 'the duplicate rule "Same email"' });
    const insert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(insert[1].find((value: unknown) => typeof value === "string" && value.startsWith("Submitted"))).toBe(
      'Submitted the form "Admissions enquiry" again (matched by the duplicate rule "Same email"). No second lead was created, because that duplicate rule blocks duplicates; the submission was linked to this lead.',
    );
  });

  it("logs nothing when there is nobody to attribute it to", async () => {
    const { logFormSubmissionOnLead } = await import("@/lib/repositories/activities-postgres");
    await expect(logFormSubmissionOnLead({ tenantId: "tenant-1", leadId: "lead-7", actorId: null, formName: "F", action: "UPDATE", matchedBy: "phone" })).resolves.toBeNull();
    expect(db.queryOne).not.toHaveBeenCalled();
  });
});
