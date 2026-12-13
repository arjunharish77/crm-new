import { describe, expect, it } from "vitest";
import { phoneForStorage } from "@/lib/phone";
import { generateLeads, generateOpportunities, indianMobile, makeRng, SOURCES, UNIVERSITIES } from "../scripts/demo/data";

describe("demo data generator", () => {
  it("is deterministic", () => {
    expect(generateLeads(20, makeRng(42), 3)).toEqual(generateLeads(20, makeRng(42), 3));
  });
  it("makes valid +91 mobiles by the app's own phone check", () => {
    const rng = makeRng(7);
    for (let i = 0; i < 500; i++) {
      const phone = indianMobile(rng);
      expect(phone).toMatch(/^\+91[6-9]\d{9}$/);
      expect(phoneForStorage(phone, "IN")).toBe(phone);
    }
  });
  it("300 leads: unique reserved-domain emails, every source used, owners spread", () => {
    const leads = generateLeads(300, makeRng(2026), 3);
    expect(new Set(leads.map((lead) => lead.email)).size).toBe(300);
    expect(leads.every((lead) => lead.email.endsWith(".example"))).toBe(true);
    expect(new Set(leads.map((lead) => lead.source))).toEqual(new Set(SOURCES));
    expect(new Set(leads.map((lead) => lead.ownerSlot))).toEqual(new Set([0, 1, 2]));
    expect(leads.every((lead) => lead.createdDaysAgo >= 0 && lead.createdDaysAgo <= 90)).toBe(true);
    expect(leads.every((lead) => lead.twelfthPercent >= 45 && lead.twelfthPercent <= 98)).toBe(true);
  });
  it("120 opportunities named after University 1 … University 8, all eight used", () => {
    const leads = generateLeads(300, makeRng(2026), 3);
    const opportunities = generateOpportunities(leads, 120, makeRng(99));
    expect(opportunities).toHaveLength(120);
    expect(opportunities.every((opportunity) => /^University [1-8] – .+ 2026$/.test(opportunity.title))).toBe(true);
    expect(new Set(opportunities.map((opportunity) => opportunity.universityN))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(UNIVERSITIES.map((university) => university.name)).toEqual(["University 1", "University 2", "University 3", "University 4", "University 5", "University 6", "University 7", "University 8"]);
    expect(new Set(opportunities.map((opportunity) => opportunity.stageIndex)).size).toBe(7);
    expect(opportunities.every((opportunity) => opportunity.amountInr >= 100_000 && opportunity.amountInr <= 2_500_000)).toBe(true);
    expect(new Set(opportunities.map((opportunity) => opportunity.leadIndex)).size).toBeGreaterThan(100);
  });
});
