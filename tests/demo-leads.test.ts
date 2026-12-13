import { describe, expect, it } from "vitest";
import { createdAtFor, leadOwnerKey, leadPayload, OWNER_SLOTS } from "../scripts/demo/leads";
import { generateLeads, makeRng } from "../scripts/demo/data";

describe("demo leads", () => {
  const [spec] = generateLeads(1, makeRng(1), 3);
  it("maps the generator's slot to a counsellor, partner leads to the partner", () => {
    expect(OWNER_SLOTS).toEqual(["priya", "arjun", "senior"]);
    expect(leadOwnerKey({ ...spec, source: "Website", ownerSlot: 1 })).toBe("arjun");
    expect(leadOwnerKey({ ...spec, source: "Partner", ownerSlot: 1 })).toBe("partner");
  });
  it("sends the fields createLeadForTenant accepts, custom fields by key", () => {
    const payload = leadPayload(spec);
    expect(Object.keys(payload).sort()).toEqual(["customFields", "email", "name", "phone", "source", "status"]);
    expect(payload.customFields).toEqual({
      course_interest: spec.course, city: spec.city, state: spec.state, twelfth_percentage: spec.twelfthPercent,
      budget_inr: spec.budgetInr, preferred_intake: spec.intake, parent_phone: spec.parentPhone, entrance_exam: spec.entranceExam,
    });
  });
  it("creation times fall in office hours (IST)", () => {
    for (let i = 0; i < 50; i++) {
      const at = new Date(createdAtFor(i, 10));
      const istMinutes = (at.getUTCHours() * 60 + at.getUTCMinutes() + 330) % 1440;
      expect(istMinutes).toBeGreaterThanOrEqual(9 * 60);
      expect(istMinutes).toBeLessThan(20 * 60);
    }
  });
});
