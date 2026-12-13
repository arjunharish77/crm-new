import { describe, expect, it } from "vitest";
import { contextualRecord, contextualRecordDefaults, expandRecordDefaults, recordContextPath } from "@/lib/contextual-defaults";

// C1: the header Create menu and the command palette derive the current record the same way.
describe("contextualRecord", () => {
  it("knows lead, opportunity, case and application pages", () => {
    expect(contextualRecord("/dashboard/leads/lead-123")).toEqual({ kind: "lead", id: "lead-123" });
    expect(contextualRecord("/dashboard/opportunities/opp-456")).toEqual({ kind: "opportunity", id: "opp-456" });
    expect(contextualRecord("/dashboard/cases/case-7")).toEqual({ kind: "case", id: "case-7" });
    expect(contextualRecord("/dashboard/applications/app-9")).toEqual({ kind: "application", id: "app-9" });
  });
  it("ignores lists, sub-pages and static pages", () => {
    expect(contextualRecord("/dashboard/leads")).toBeNull();
    expect(contextualRecord("/dashboard/tasks")).toBeNull();
    expect(contextualRecord("/dashboard/leads/lead-123/history")).toBeNull();
    expect(contextualRecord("/dashboard/applications/numbering")).toBeNull();
    expect(contextualRecord(null)).toBeNull();
    expect(contextualRecord(undefined)).toBeNull();
  });
  it("keeps the old two-key shape for existing callers", () => {
    expect(contextualRecordDefaults("/dashboard/leads/lead-123")).toEqual({ leadId: "lead-123" });
    expect(contextualRecordDefaults("/dashboard/opportunities/opp-456")).toEqual({ opportunityId: "opp-456" });
    expect(contextualRecordDefaults("/dashboard/cases/case-7")).toEqual({});
  });
  it("loads each kind from its own API", () => {
    expect(recordContextPath({ kind: "lead", id: "a b" })).toBe("/leads/a%20b");
    expect(recordContextPath({ kind: "opportunity", id: "o1" })).toBe("/opportunities/o1");
    expect(recordContextPath({ kind: "case", id: "c1" })).toBe("/cases/c1");
    expect(recordContextPath({ kind: "application", id: "p1" })).toBe("/applications/p1");
  });
});

describe("expandRecordDefaults", () => {
  it("a lead gives itself, its owner and its contact details", () => {
    expect(expandRecordDefaults({ kind: "lead", id: "l1" }, { id: "l1", ownerId: "u1", name: "Aarav Sharma", email: "aarav@x.example", phone: "+919812345678" }))
      .toEqual({ leadId: "l1", ownerId: "u1", requesterName: "Aarav Sharma", requesterEmail: "aarav@x.example", requesterPhone: "+919812345678" });
  });
  it("leaves out a phone that needs review", () => {
    expect(expandRecordDefaults({ kind: "lead", id: "l1" }, { id: "l1", name: "Aarav", phone: "12345", phoneReviewReason: "INVALID" }))
      .toEqual({ leadId: "l1", requesterName: "Aarav" });
    expect(expandRecordDefaults({ kind: "opportunity", id: "o1" }, { id: "o1", leadId: "l1", lead: { name: "Diya", phone: "12345", phoneReviewReason: "INVALID" } }))
      .toEqual({ opportunityId: "o1", leadId: "l1", requesterName: "Diya" });
  });
  it("an opportunity gives itself AND its lead", () => {
    expect(expandRecordDefaults({ kind: "opportunity", id: "o1" }, { id: "o1", leadId: "l1", ownerId: "u2", lead: { name: "Diya Patel", email: null, phone: "+919898989898" } }))
      .toEqual({ opportunityId: "o1", leadId: "l1", ownerId: "u2", requesterName: "Diya Patel", requesterPhone: "+919898989898" });
  });
  it("a case gives its lead and opportunity", () => {
    expect(expandRecordDefaults({ kind: "case", id: "c1" }, { id: "c1", relatedLeadId: "l1", relatedOpportunityId: "o1", requesterName: "Kabir", requesterEmail: "k@x.example", requesterPhone: null }))
      .toEqual({ caseId: "c1", leadId: "l1", opportunityId: "o1", requesterName: "Kabir", requesterEmail: "k@x.example" });
  });
  it("an application gives its lead, opportunity and owner", () => {
    expect(expandRecordDefaults({ kind: "application", id: "a1" }, { id: "a1", leadId: "l1", opportunityId: null, ownerId: "u3" }))
      .toEqual({ applicationId: "a1", leadId: "l1", ownerId: "u3" });
  });
  it("before the record has loaded (or if it failed), only the id in the URL", () => {
    expect(expandRecordDefaults({ kind: "lead", id: "l1" }, null)).toEqual({ leadId: "l1" });
    expect(expandRecordDefaults({ kind: "case", id: "c1" }, undefined)).toEqual({ caseId: "c1" });
  });
});
