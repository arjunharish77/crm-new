import { describe, expect, it } from "vitest";
import { applicationLinks } from "@/lib/application-links";

describe("applicationLinks", () => {
  it("links the lead and the opportunity by name", () => {
    expect(applicationLinks({ leadId: "l1", applicantName: "Aarav", opportunityId: "o1", opportunityTitle: "University 3 – MBA 2026" })).toEqual([
      { label: "Lead", text: "Aarav", href: "/dashboard/leads/l1" },
      { label: "Opportunity", text: "University 3 – MBA 2026", href: "/dashboard/opportunities/o1" },
    ]);
  });
  it("skips what isn't linked and never shows a bare id", () => {
    expect(applicationLinks({ leadId: "l1", applicantName: null, opportunityId: null })).toEqual([{ label: "Lead", text: "Applicant", href: "/dashboard/leads/l1" }]);
    expect(applicationLinks({})).toEqual([]);
  });
});
