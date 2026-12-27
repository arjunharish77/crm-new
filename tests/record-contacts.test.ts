import { beforeEach, describe, expect, it, vi } from "vitest";

const leads = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));
const opportunities = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const settings = vi.hoisted(() => ({ getTenantPhoneCountry: vi.fn() }));
vi.mock("@/lib/repositories/leads-postgres", () => leads);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunities);
vi.mock("@/lib/server/phone", () => settings);

import { getRecordContactAddresses, recipientMatchesRecord } from "@/lib/server/record-contacts";

const user = { id: "user-1", tenantId: "tenant-1" };

describe("record contact addresses", () => {
  beforeEach(() => {
    leads.getLeadForTenant.mockReset();
    opportunities.getOpportunityForTenant.mockReset();
    settings.getTenantPhoneCountry.mockReset().mockResolvedValue("IN");
  });

  it("returns a visible lead's email and phone", async () => {
    leads.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", email: " Parent@Example.com ", phone: "+91 98765 43210" });
    await expect(getRecordContactAddresses(user, "lead", "lead-1")).resolves.toEqual({ emails: ["parent@example.com"], phones: ["+91 98765 43210"], phoneCountry: "IN" });
  });

  it("refuses a lead the user can't open (the scoped read returns nothing)", async () => {
    leads.getLeadForTenant.mockResolvedValueOnce(null);
    await expect(getRecordContactAddresses(user, "LEAD", "lead-9")).rejects.toThrow("RECORD_NOT_FOUND");
  });

  it("refuses a lead to a role without Leads, before anything is read", async () => {
    const dealsOnly = { ...user, role: { permissions: { modules: { leads: "none", opportunities: "full" } } } };
    await expect(getRecordContactAddresses(dealsOnly, "LEAD", "lead-1")).rejects.toThrow("RECORD_NOT_FOUND");
    expect(leads.getLeadForTenant).not.toHaveBeenCalled();
  });

  it("uses the opportunity's own phone and email, without opening the lead", async () => {
    opportunities.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1", leadId: "lead-1", email: "parent@example.com", phone: "9876543210" });
    await expect(getRecordContactAddresses(user, "OPPORTUNITY", "opp-1")).resolves.toEqual({ emails: ["parent@example.com"], phones: ["9876543210"], phoneCountry: "IN" });
    expect(leads.getLeadForTenant).not.toHaveBeenCalled();
  });

  it("works for a role that has opportunities and no leads", async () => {
    const dealsOnly = { ...user, role: { permissions: { modules: { leads: "none", opportunities: "full" } } } };
    opportunities.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1", leadId: "lead-1", email: "parent@example.com", phone: null });
    await expect(getRecordContactAddresses(dealsOnly, "OPPORTUNITY", "opp-1")).resolves.toEqual({ emails: ["parent@example.com"], phones: [] });
  });

  it("does not obtain contacts from a hidden field", async () => {
    opportunities.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1", leadId: "lead-1", email: null, phone: null, emailHidden: true, phoneHidden: true });
    await expect(getRecordContactAddresses(user, "OPPORTUNITY", "opp-1")).resolves.toEqual({ emails: [], phones: [] });
    expect(settings.getTenantPhoneCountry).not.toHaveBeenCalled();
  });

  it("refuses missing tenant context and an inaccessible opportunity", async () => {
    await expect(getRecordContactAddresses({ id: "admin", tenantId: null }, "LEAD", "lead-1")).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
    opportunities.getOpportunityForTenant.mockResolvedValue(null);
    await expect(getRecordContactAddresses(user, "OPPORTUNITY", "opp-1")).rejects.toThrow("RECORD_NOT_FOUND");
    expect(leads.getLeadForTenant).not.toHaveBeenCalled();
  });

  it("carries the workspace's phone country for national input without a process cache", async () => {
    leads.getLeadForTenant.mockResolvedValue({ phone: "+442079460018" });
    settings.getTenantPhoneCountry.mockResolvedValueOnce("GB");
    const contacts = await getRecordContactAddresses(user, "LEAD", "lead-1");
    expect(settings.getTenantPhoneCountry).toHaveBeenCalledWith("tenant-1");
    expect(recipientMatchesRecord("WHATSAPP", "020 7946 0018", contacts)).toBe(true);
    settings.getTenantPhoneCountry.mockResolvedValueOnce("IN");
    expect((await getRecordContactAddresses(user, "LEAD", "lead-1")).phoneCountry).toBe("IN");
  });

  it("refuses other record types", async () => {
    await expect(getRecordContactAddresses(user, "CASE", "case-1")).rejects.toThrow("RECORD_TYPE_NOT_SENDABLE");
  });

  it("retains email matching and normalizes phone punctuation, country separator and trunk prefix", () => {
    const contacts = { emails: ["parent@example.com"], phones: ["+91 98765 43210"] };
    expect(recipientMatchesRecord("EMAIL", "PARENT@example.com ", contacts)).toBe(true);
    expect(recipientMatchesRecord("EMAIL", "someone@else.com", contacts)).toBe(false);
    expect(recipientMatchesRecord("SMS", "09876543210", contacts)).toBe(true);
    expect(recipientMatchesRecord("WHATSAPP", "+919876543210", contacts)).toBe(true);
    expect(recipientMatchesRecord("SMS", "+919999999999", contacts)).toBe(false);
    expect(recipientMatchesRecord("SMS", "43210", contacts)).toBe(false);
    expect(recipientMatchesRecord("WHATSAPP", "+91-9876543210", contacts)).toBe(true);
    expect(recipientMatchesRecord("WHATSAPP", "00919876543210", contacts)).toBe(true);
  });

  it("rejects valid numbers with the same last ten digits in different countries", () => {
    const contacts = { emails: [], phones: ["+44 7911 123456"] };
    expect(recipientMatchesRecord("WHATSAPP", "+91 7911 123456", contacts)).toBe(false);
    expect(recipientMatchesRecord("WHATSAPP", "+44 7911 123456", contacts)).toBe(true);
  });

  it("supports valid shorter international numbers and rejects invalid values", () => {
    const contacts = { emails: [], phones: ["+65 8123 4567"] };
    expect(recipientMatchesRecord("SMS", "+65-81234567", contacts)).toBe(true);
    expect(recipientMatchesRecord("SMS", "123", { emails: [], phones: ["123"] })).toBe(false);
    expect(recipientMatchesRecord("SMS", "", { emails: [], phones: [""] })).toBe(false);
  });
});
