import { describe, expect, it } from "vitest";
import { applicationLinks } from "@/lib/application-links";

describe("applicationLinks", () => {
  it("links the lead and the opportunity by name", () => {
    expect(applicationLinks({ leadId: "l1", applicantName: "Aarav", opportunityId: "o1", opportunityTitle: "University 3 – MBA 2026" })).toEqual([
      { label: "Lead", text: "Aarav", href: "/dashboard/leads/l1" },
      { label: "Opportunity", text: "University 3 – MBA 2026", href: "/dashboard/opportunities/o1" },
    ]);
  });
  it("links what was sent in on a portal", () => {
    expect(applicationLinks({ portalSubmission: { number: 1001, portalName: "Admissions 2027", href: "/dashboard/portals?tab=submissions&submission=s1" } })).toEqual([{ label: "Portal", text: "Admissions 2027, no. 1001", href: "/dashboard/portals?tab=submissions&submission=s1" }]);
  });
  it("skips what isn't linked and never shows a bare id", () => {
    expect(applicationLinks({ leadId: "l1", applicantName: null, opportunityId: null })).toEqual([{ label: "Lead", text: "Applicant", href: "/dashboard/leads/l1" }]);
    expect(applicationLinks({})).toEqual([]);
  });
  it("a lead or opportunity this person can't open is said so, without a link", () => {
    expect(applicationLinks({ leadId: "l1", applicantName: null, leadClosed: true, opportunityId: "o1", opportunityTitle: null, opportunityClosed: true })).toEqual([
      { label: "Lead", text: "A lead you can't open", href: null },
      { label: "Opportunity", text: "An opportunity you can't open", href: null },
    ]);
  });
});
