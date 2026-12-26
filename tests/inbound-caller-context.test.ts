import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ queryOne: vi.fn().mockResolvedValue(null), query: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);
const leadRead = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));
vi.mock("@/lib/repositories/leads-postgres", () => leadRead);

import { getInboundCallerContextForTenant } from "@/lib/server/inbound-caller-context";

// Telephony business logic under test; the TELEPHONY module gate itself is covered by
// tests/telephony-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));


const user = { id: "user-1", tenantId: "tenant-a" };

function sqlOf(call: any[]) {
  return String(call[0]);
}

describe("getInboundCallerContextForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
  });

  it("throws when the caller has no tenant context", async () => {
    await expect(getInboundCallerContextForTenant({ id: "user-1", tenantId: null }, "9999999999")).rejects.toThrow(
      "TENANT_CONTEXT_REQUIRED",
    );
  });

  it("returns an all-empty result and skips every query when the phone number doesn't normalize to enough digits", async () => {
    const result = await getInboundCallerContextForTenant(user, "12");
    expect(result).toEqual({ phoneNumber: "12", leadMatches: [], opportunityMatches: [], partnerMatches: [], recentActivities: [], recentCalls: [] });
    expect(dbMocks.query).not.toHaveBeenCalled();
  });

  it("normalizes a caller ID with a country-code prefix to the full international digits for the Lead lookup", async () => {
    await getInboundCallerContextForTenant(user, "+91 99999 99999");
    const leadCall = dbMocks.query.mock.calls.find((call) => sqlOf(call).includes('from "Lead"'));
    expect(leadCall![1]).toEqual(["tenant-a", "919999999999"]);
  });

  // Old parked minor (final-review messaging M-10): the lookup spelled "digits of the phone" differently
  // from the index, so every incoming call read all the workspace's leads.
  it("looks the caller up with the indexed expression of migration 0117, character for character", async () => {
    const { readFileSync } = await import("node:fs");
    const { LEAD_PHONE_DIGITS_SQL, findSingleLeadByPhone } = await import("@/lib/server/telephony-lead-match");
    const migration = readFileSync("migrations/0117_duplicate_rules_performance.sql", "utf8");
    const indexed = migration.match(/create index if not exists "Lead_dup_phone_idx" on "Lead" \("tenantId", (.+)\);/)?.[1];
    expect(indexed).toBeTruthy();
    expect(LEAD_PHONE_DIGITS_SQL).toBe(indexed);

    await getInboundCallerContextForTenant(user, "+91 99999 99999");
    const popupLookup = sqlOf(dbMocks.query.mock.calls.find((call) => sqlOf(call).includes('from "Lead"'))!);
    expect(popupLookup).toContain(`and ${indexed} = $2`);

    dbMocks.query.mockClear();
    await findSingleLeadByPhone("tenant-a", "+919999999999");
    const matchLookup = sqlOf(dbMocks.query.mock.calls[0]);
    expect(matchLookup).toContain(`and ${indexed} = $2`);
    for (const sql of [popupLookup, matchLookup]) expect(sql).not.toMatch(/coalesce\(phone|\\D/);
  });

  it("returns every matching Lead, not just the first, for duplicate match resolution", async () => {
    dbMocks.query.mockImplementation(async (sql: string) => {
      if (String(sql).includes('from "Lead"')) return [{ id: "lead-1", name: "Jane" }, { id: "lead-2", name: "Also Jane" }];
      return [];
    });

    const result = await getInboundCallerContextForTenant(user, "9999999999");

    expect(result.leadMatches).toHaveLength(2);
  });

  it("queries Opportunity by the matched lead ids when leads are found", async () => {
    dbMocks.query.mockImplementation(async (sql: string) => {
      if (String(sql).includes('from "Lead"')) return [{ id: "lead-1", name: "Jane" }];
      if (String(sql).includes('from "Opportunity"')) return [{ id: "opp-1", leadId: "lead-1" }];
      return [];
    });

    const result = await getInboundCallerContextForTenant(user, "9999999999");

    const opportunityCall = dbMocks.query.mock.calls.find((call) => sqlOf(call).includes('from "Opportunity"'));
    expect(opportunityCall![1][1]).toEqual(["lead-1"]);
    expect(result.opportunityMatches).toEqual([{ id: "opp-1", leadId: "lead-1" }]);
  });

  it("skips the Opportunity and Activity queries when no lead matches", async () => {
    await getInboundCallerContextForTenant(user, "9999999999");

    expect(dbMocks.query.mock.calls.some((call) => sqlOf(call).includes('from "Opportunity"'))).toBe(false);
    expect(dbMocks.query.mock.calls.some((call) => sqlOf(call).includes('from "Activity"'))).toBe(false);
  });

  it("always queries PartnerProfile joined to User, regardless of lead match", async () => {
    await getInboundCallerContextForTenant(user, "9999999999");
    const partnerCall = dbMocks.query.mock.calls.find((call) => sqlOf(call).includes('from "PartnerProfile"'));
    expect(partnerCall).toBeDefined();
    expect(partnerCall![1]).toEqual(["tenant-a", "919999999999"]);
  });

  it("matches recent calls against either fromNumber or toNumber", async () => {
    await getInboundCallerContextForTenant(user, "9999999999");
    const callLogQuery = dbMocks.query.mock.calls.find((call) => sqlOf(call).includes('from "TelephonyCallLog"'));
    expect(callLogQuery![0]).toContain('"fromNumber"');
    expect(callLogQuery![0]).toContain('"toNumber"');
  });
});

// TR-I2: each popup recipient gets only the records they could open.
describe("scopeInboundCallerContext (TR-I2)", () => {
  const context = {
    phoneNumber: "+919876543210",
    leadMatches: [{ id: "L1", name: "Visible" }, { id: "L2", name: "Hidden" }],
    opportunityMatches: [{ id: "O1", leadId: "L1", title: "Deal 1", amount: 100 }, { id: "O2", leadId: "L2", title: "Deal 2", amount: 900 }],
    partnerMatches: [{ id: "P1", legalBusinessName: "Partner Co" }],
    recentActivities: [{ id: "A1", leadId: "L1", notes: "ok" }, { id: "A2", leadId: "L2", notes: "secret" }, { id: "A3", opportunityId: "O2", notes: "secret deal" }],
    recentCalls: [{ id: "C0" }, { id: "C1", leadId: "L1" }, { id: "C2", leadId: "L2" }, { id: "C3", opportunityId: "O2" }],
  };
  beforeEach(() => {
    leadRead.getLeadForTenant.mockReset().mockImplementation(async (_user: unknown, id: string) => (id === "L1" ? { id: "L1", name: "Visible", email: "v@example.com", phone: "+919876543210", ownerId: "rep-1" } : null));
    dbMocks.query.mockReset().mockResolvedValue([{ id: "O1" }]);
  });

  it("keeps only the rep's own records, their activities and calls, and no partner data", async () => {
    const { scopeInboundCallerContext } = await import("@/lib/server/inbound-caller-context");
    const rep = { id: "rep-1", tenantId: "tenant-a", role: { permissions: { recordAccess: "OWN" } } };
    const visible = await scopeInboundCallerContext(rep, context);
    expect(visible.leadMatches.map((lead) => lead.id)).toEqual(["L1"]);
    expect(visible.opportunityMatches.map((opportunity) => opportunity.id)).toEqual(["O1"]);
    expect(visible.recentActivities.map((activity) => activity.id)).toEqual(["A1"]);
    expect(visible.recentCalls.map((call) => call.id)).toEqual(["C0", "C1"]);
    expect(visible.partnerMatches).toEqual([]);
    const [sql, values] = dbMocks.query.mock.calls[0];
    expect(String(sql)).toContain('"ownerId" = $3');
    expect(values).toEqual(["tenant-a", ["O1", "O2"], "rep-1"]);
  });

  it("shows partner profiles to workspace admins", async () => {
    const { scopeInboundCallerContext } = await import("@/lib/server/inbound-caller-context");
    const visible = await scopeInboundCallerContext({ id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true }, context);
    expect(visible.partnerMatches).toEqual(context.partnerMatches);
  });
});
