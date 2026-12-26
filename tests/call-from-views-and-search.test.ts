import { describe, expect, it } from "vitest";
import { leadToCall } from "@/components/search/global-search";
import { viewRowCallTarget } from "@/components/views/view-row-actions";

const lead = { id: "l1", name: "Asha", phone: "+919800000001" };

describe("Call in a view's row menu", () => {
  it("rings the lead, or the lead behind an opportunity or activity", () => {
    expect(viewRowCallTarget("LEADS", lead)).toEqual({ phone: lead.phone, leadId: "l1", opportunityId: null, label: "Asha" });
    expect(viewRowCallTarget("OPPORTUNITIES", { id: "o1", title: "MBA", leadId: "l1", lead })).toMatchObject({ leadId: "l1", opportunityId: "o1", label: "Asha" });
    expect(viewRowCallTarget("ACTIVITIES", { id: "a1", leadId: "l1", opportunityId: "o2", lead })).toMatchObject({ leadId: "l1", opportunityId: "o2" });
  });
  it("rings the lead of an activity or task, whose list only says that there is a number", () => {
    const linked = { id: "l1", name: "Asha", email: null, company: null };
    expect(viewRowCallTarget("ACTIVITIES", { id: "a1", leadId: "l1", lead: { ...linked, canBeCalled: true } })).toEqual({ phone: null, leadId: "l1", opportunityId: null, label: "Asha" });
    expect(viewRowCallTarget("TASKS", { id: "t1", leadId: "l1", lead: { ...linked, canBeCalled: false } })).toBeNull();
  });
  it("dials a hidden number by record", () => {
    expect(viewRowCallTarget("LEADS", { id: "l1", name: "Asha", phone: null, phoneHidden: true })).toMatchObject({ phone: null, leadId: "l1" });
  });
  it("isn't offered without a number, for one that needs review, or without a lead", () => {
    expect(viewRowCallTarget("LEADS", { ...lead, phone: null })).toBeNull();
    expect(viewRowCallTarget("LEADS", { ...lead, phoneReviewReason: "NO_COUNTRY" })).toBeNull();
    expect(viewRowCallTarget("CASES", { id: "c1" })).toBeNull();
  });
});

describe("Call in the search", () => {
  it("is offered only when one lead matches and it can be called", () => {
    expect(leadToCall([lead])).toBe(lead);
    expect(leadToCall([lead, { ...lead, id: "l2" }])).toBeNull();
    expect(leadToCall([{ ...lead, phoneReviewReason: "NO_COUNTRY" }])).toBeNull();
    expect(leadToCall([])).toBeNull();
  });
});
