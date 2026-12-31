import { beforeEach, describe, expect, it, vi } from "vitest";

// What a push says on the timeline. The values that were passed are in "CaptureEvent", never in the activity's words.
vi.mock("@/lib/repositories/activities-postgres", () => ({ ensureSystemActivityType: vi.fn(async (_user: unknown, key: string) => `type-${key}`), getObjectId: vi.fn(async () => "object-activity") }));

const tx = { query: vi.fn() };
const actor = { id: "owner-1", tenantId: "tenant-1", changeSource: { kind: "WEB_FORM", id: "form-1", label: "Admissions enquiry" } } as const;
const fields = [{ key: "email", label: "Email", value: "asha@example.com", outcome: "KEPT" as const }];
const inserts = (table: string) => tx.query.mock.calls.filter((call) => String(call[0]).includes(`insert into "${table}"`)).map((call) => call[1] as unknown[]);

beforeEach(() => { tx.query.mockReset().mockResolvedValue({ rows: [] }); });

describe("a form's submission on the timeline of its lead", () => {
  it("a repeat: a completed 'Lead capture' by the form's actor, without the answers", async () => {
    const { recordCapture } = await import("@/lib/server/capture/capture");
    await recordCapture(tx as never, { actor, tenantId: "tenant-1", origin: { way: "FORM" }, lead: { result: "UNCHANGED", leadId: "lead-7", fields, matchedBy: "email" }, note: "This form keeps existing leads as they are." });
    const [activity] = inserts("Activity");
    expect(activity).toEqual(expect.arrayContaining(["tenant-1", "type-LEAD_CAPTURE", "lead-7", "owner-1", "CAPTURE_REPEAT"]));
    expect(activity).toContain("Came in through the form “Admissions enquiry”. Already a lead, recognised by email. Nothing on it was changed.\nThis form keeps existing leads as they are.");
    expect(JSON.stringify(activity)).not.toContain("asha@example.com");
    expect(JSON.stringify(inserts("CaptureEvent")[0])).toContain("asha@example.com");
  });

  it("the first one, and its opportunity, each have their own", async () => {
    const { recordCapture } = await import("@/lib/server/capture/capture");
    await recordCapture(tx as never, { actor, tenantId: "tenant-1", origin: { way: "FORM" }, lead: { result: "CREATED", leadId: "lead-7", fields: [], matchedBy: null }, opportunity: { result: "CREATED", opportunityId: "opp-1", typeId: "type-1", fields: [] } });
    expect(inserts("Activity").map((row) => [row[3], row[5], row[6]])).toEqual([["type-LEAD_CAPTURE", null, "CAPTURE_NEW"], ["type-OPPORTUNITY_CAPTURE", "opp-1", "CAPTURE_NEW"]]);
  });

  it("with nobody to write it under there is no activity, and the capture is kept", async () => {
    const { recordCapture } = await import("@/lib/server/capture/capture");
    await recordCapture(tx as never, { actor: null, tenantId: "tenant-1", origin: { way: "FORM" }, lead: { result: "CREATED", leadId: "lead-7", fields, matchedBy: null } });
    expect(inserts("Activity")).toHaveLength(0);
    expect(inserts("CaptureEvent")).toHaveLength(1);
  });
});
