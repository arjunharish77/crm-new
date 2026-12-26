import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Hidden phone numbers (owner decision, 16 Dec 2026): a user whose Leads field permission hides
// `phone` can still click-to-call (the server dials the stored number by record or call id), and
// no number reaches them: not in the click-to-call reply, call logs, the call center, the
// incoming-call popup or call activity notes. Every click-to-call asks Yes/No first.

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leadsRepoMocks = vi.hoisted(() => ({
  getLeadForTenant: vi.fn(),
  getLeadDialNumberForTenant: vi.fn(),
  createAuditLog: vi.fn().mockResolvedValue(undefined),
}));
const opportunitiesRepoMocks = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const telephonyWebhookMocks = vi.hoisted(() => ({ recordTelephonyCallEvent: vi.fn(), checkTelephonyComplianceForCall: vi.fn() }));
const callLogAccessMocks = vi.hoisted(() => ({ getCallDialTargetForUser: vi.fn() }));

vi.mock("@/lib/server/phone", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/phone")>()), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunitiesRepoMocks);
vi.mock("@/lib/server/telephony-webhook", () => telephonyWebhookMocks);
vi.mock("@/lib/server/call-log-access", () => callLogAccessMocks);
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));

import { buildClickToCallPayloadForTenant } from "@/lib/server/crm";
import { hidePhoneColumnsFor, isLeadPhoneHiddenFor, stripCallNumberLines } from "@/lib/server/field-permissions";

const hiddenRole = { permissions: { fieldPermissions: { leads: { phone: "hidden" } } } };
const visibleUser = { id: "user-1", tenantId: "tenant-a", role: null };
const hiddenUser = { id: "user-2", tenantId: "tenant-a", role: hiddenRole };

function dialledNumber() {
  return telephonyWebhookMocks.checkTelephonyComplianceForCall.mock.calls.at(-1)?.[1];
}

describe("hidden phone numbers: field-permission helpers", () => {
  it("knows when the lead phone is hidden", () => {
    expect(isLeadPhoneHiddenFor(hiddenUser)).toBe(true);
    expect(isLeadPhoneHiddenFor(visibleUser)).toBe(false);
    expect(isLeadPhoneHiddenFor({ role: { permissions: { fieldPermissions: { leads: { phone: "readonly" } } } } })).toBe(false);
  });

  it("empties phone columns and flags the rows only for a hidden user", () => {
    const rows = [{ id: "c1", fromNumber: "+919876543210", toNumber: "+918045000000", leadId: "l1" }];
    expect(hidePhoneColumnsFor(hiddenUser, rows)).toEqual([{ id: "c1", fromNumber: null, toNumber: null, leadId: "l1", numbersHidden: true }]);
    expect(hidePhoneColumnsFor(visibleUser, rows)).toBe(rows);
    expect(hidePhoneColumnsFor(hiddenUser, [{ id: "x", leadPhone: "+919876543210" }], ["leadPhone"])).toEqual([{ id: "x", leadPhone: null, numbersHidden: true }]);
  });

  it("removes only the number lines from call activity notes", () => {
    const notes = ["Direction: INBOUND", "Provider call ID: MC-1", "From: +919876543210", "To: 8045000000", "Duration: 95s", "Customer asked for fees"].join("\n");
    expect(stripCallNumberLines(notes)).toBe(["Direction: INBOUND", "Provider call ID: MC-1", "Duration: 95s", "Customer asked for fees"].join("\n"));
    expect(stripCallNumberLines("To: the admissions team")).toBe("To: the admissions team");
  });
});

describe("hidden phone numbers: click-to-call by record", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset().mockResolvedValue(null);
    dbMocks.execute.mockReset();
    leadsRepoMocks.getLeadForTenant.mockReset().mockResolvedValue({ id: "lead-1", name: "Jane", phone: null, phoneHidden: true });
    leadsRepoMocks.getLeadDialNumberForTenant.mockReset().mockResolvedValue("+919876543210");
    opportunitiesRepoMocks.getOpportunityForTenant.mockReset();
    telephonyWebhookMocks.recordTelephonyCallEvent.mockReset().mockResolvedValue({ id: "log-1" });
    telephonyWebhookMocks.checkTelephonyComplianceForCall.mockReset().mockResolvedValue({ allowed: true });
    callLogAccessMocks.getCallDialTargetForUser.mockReset();
  });

  it("dials the lead's stored number when the browser sends only the lead, and never returns it", async () => {
    const result = await buildClickToCallPayloadForTenant(hiddenUser as any, { leadId: "lead-1", execute: false });
    expect(leadsRepoMocks.getLeadForTenant).toHaveBeenCalledWith(hiddenUser, "lead-1");
    expect(leadsRepoMocks.getLeadDialNumberForTenant).toHaveBeenCalledWith(hiddenUser, "lead-1");
    expect(dialledNumber()).toBe("+919876543210");
    expect(result.payload.phoneNumber).toBeNull();
    expect(JSON.stringify(result)).not.toContain("9876543210");
  });

  it("still returns the number to a user who may see it", async () => {
    leadsRepoMocks.getLeadForTenant.mockResolvedValue({ id: "lead-1", name: "Jane", phone: "+919876543210" });
    const result = await buildClickToCallPayloadForTenant(visibleUser as any, { phoneNumber: "+919876543210", leadId: "lead-1", execute: false });
    expect(result.payload.phoneNumber).toBe("+919876543210");
    expect(leadsRepoMocks.getLeadDialNumberForTenant).not.toHaveBeenCalled();
  });

  it("calls back the customer on a call by call id", async () => {
    callLogAccessMocks.getCallDialTargetForUser.mockResolvedValue({ number: "+919123456780", leadId: null, opportunityId: null });
    const result = await buildClickToCallPayloadForTenant(hiddenUser as any, { callLogId: "call-9", execute: false });
    expect(callLogAccessMocks.getCallDialTargetForUser).toHaveBeenCalledWith(hiddenUser, "call-9");
    expect(dialledNumber()).toBe("+919123456780");
    expect(JSON.stringify(result)).not.toContain("9123456780");
  });

  it("refuses when the record has no number to dial", async () => {
    leadsRepoMocks.getLeadDialNumberForTenant.mockResolvedValue(null);
    await expect(buildClickToCallPayloadForTenant(hiddenUser as any, { leadId: "lead-1", execute: false })).rejects.toThrow("PHONE_NUMBER_REQUIRED");
  });
});

describe("hidden phone numbers: wiring", () => {
  const read = (path: string) => readFileSync(path, "utf8");

  it("the click-to-call route accepts a record or a call instead of a number", () => {
    const route = read("src/app/api/integrations/telephony/click-to-call/route.ts");
    expect(route).toContain("!body?.leadId && !body?.opportunityId && !body?.callLogId");
  });

  it("call logs, call center, call queues, the popup and activities hide the numbers", () => {
    expect(read("src/lib/server/call-log-access.ts")).toContain("viewFor(user, await loadAuthorizedCall(user, callLogId))");
    expect(read("src/lib/server/call-center.ts")).toContain("names(hidePhoneColumnsFor(user as any, rows))");
    expect(read("src/lib/server/call-center.ts")).toContain('myOpenLeads: hidePhoneColumnsFor(user as any, myOpenLeads, ["phone"])');
    expect(read("src/lib/server/call-queues.ts")).toContain("hidePhoneColumnsFor(user as any, shown)");
    expect(read("src/lib/server/call-queues.ts")).not.toContain("returning *");
    expect(read("src/lib/server/inbound-caller-context.ts")).toContain('phoneNumber: numberHidden ? "" : context.phoneNumber');
    expect(read("src/lib/server/telephony-webhook.ts")).toContain('visible.numberHidden ? "Hidden number" : phoneNumber');
    expect(read("src/lib/repositories/activities-postgres.ts")).toContain("stripCallNumberLines(masked.notes)");
    expect(read("src/lib/repositories/opportunities-postgres.ts")).toContain('maskFieldsForUser(user, "leads", lead)');
  });

  it("every click-to-call asks Yes/No first", () => {
    const hook = read("src/hooks/use-click-to-call.ts");
    expect(hook).toContain("Do you want to initiate a call with ${who}?");
    expect(hook).toContain('confirmLabel: "Yes", cancelLabel: "No"');
    expect(hook.indexOf("if (!confirmed) return;")).toBeLessThan(hook.indexOf('"/integrations/telephony/click-to-call"'));
  });

  it("lead and opportunity pages: no WhatsApp icon, no tel: or mailto: links; email opens Send email", () => {
    for (const path of ["src/app/dashboard/leads/[id]/page.tsx", "src/app/dashboard/opportunities/[id]/page.tsx", "src/app/dashboard/leads/columns.tsx", "src/app/dashboard/leads/page.tsx", "src/components/leads/lead-contact-card.tsx"]) {
      const source = read(path);
      expect(source, path).not.toMatch(/whatsAppHref|telHref|mailto:|MessageCircle/);
    }
    expect(read("src/app/dashboard/leads/[id]/page.tsx")).toContain("onClick={openEmailComposer}");
    expect(read("src/app/dashboard/opportunities/[id]/page.tsx")).toContain("onClick={openEmailComposer}");
    expect(read("src/app/dashboard/leads/page.tsx")).toContain("onEmail: (lead) => setEmailTarget({ lead, at: Date.now() })");
    expect(read("src/app/dashboard/call-center/page.tsx")).toContain("callLogId: row.id");
  });
});

describe("hidden phone numbers: editing call notes (review, 21 Dec 2026)", () => {
  it("puts the stored From/To lines back where they were", async () => {
    const { restoreCallNumberLines, stripCallNumberLines } = await import("@/lib/server/field-permissions");
    const stored = ["Direction: INBOUND", "Provider call ID: MC-1", "From: +919876543210", "To: +918045000000", "Duration: 95s"].join("\n");
    const seen = String(stripCallNumberLines(stored));
    const edited = `${seen}\nCustomer asked for a brochure`;
    expect(restoreCallNumberLines(stored, edited)).toBe([...stored.split("\n"), "Customer asked for a brochure"].join("\n"));
    expect(restoreCallNumberLines(null, "x")).toBe("x");
    expect(readFileSync("src/lib/repositories/activities-postgres.ts", "utf8")).toContain("sanitized.notes = phoneHidden ? restoreCallNumberLines(existing.notes, restored) : restored");
  });
});
