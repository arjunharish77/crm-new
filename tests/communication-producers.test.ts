import { beforeEach, describe, expect, it, vi } from "vitest";

// B16/B17 unit coverage; the native PG16 check (scripts/lib/communication-producer-check.ts)
// exercises the real SQL, RLS modes, cross-tenant rows, rollback and the case/worker paths.
const db = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  calls: [] as Array<{ sql: string; params: unknown[] }>,
}));
const answer = (sql: string) => {
  for (const [needle, row] of Object.entries(db.rows)) if (sql.includes(needle)) return row;
  return null;
};
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => { db.calls.push({ sql, params }); const row = answer(sql); return Array.isArray(row) ? row : []; }),
  queryOne: vi.fn(async (sql: string, params: unknown[] = []) => { db.calls.push({ sql, params }); const row = answer(sql); return Array.isArray(row) ? row[0] ?? null : row; }),
  queryAsSystem: vi.fn(async () => []),
  queryOneAsSystem: vi.fn(async () => null),
  execute: vi.fn(async (sql: string, params: unknown[] = []) => { db.calls.push({ sql, params }); return 1; }),
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (client: unknown) => unknown) => work({ query: async () => ({ rows: [] }) }) }));
vi.mock("@/lib/server/user-management-context", () => ({ withUserManagementContext: (tenantId: string, _actor: unknown, work: (context: unknown) => unknown) => work({ id: "", tenantId }) }));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => "audit-id") }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForEntity: vi.fn(async () => undefined) }));

import { actorUserId, isSystemActor, systemActor, SYSTEM_ACTOR_ID } from "@/lib/server/system-actor";

const user = { id: "admin-a", tenantId: "tenant-a" };
const inserts = (table: string) => db.calls.filter(call => call.sql.includes(`insert into "${table}"`));

beforeEach(() => {
  db.rows = {};
  db.calls = [];
});

describe("system actor (B17)", () => {
  it("is a label that never reaches a User column", () => {
    expect(systemActor("t1")).toEqual({ id: SYSTEM_ACTOR_ID, tenantId: "t1" });
    expect(isSystemActor({ id: "system" })).toBe(true);
    expect(isSystemActor({ id: "" })).toBe(true);
    expect(isSystemActor(null)).toBe(true);
    expect(isSystemActor({ id: "user-1" })).toBe(false);
    expect(actorUserId(systemActor("t1"))).toBeNull();
    expect(actorUserId({ id: "user-1" })).toBe("user-1");
  });
});

describe("campaign save (B16)", () => {
  it("refuses a campaign ID that is not this workspace's, without writing", async () => {
    const { upsertMarketingCampaignForTenant } = await import("@/lib/server/marketing-communications");
    await expect(upsertMarketingCampaignForTenant(user, { id: "foreign-campaign", name: "Forged", channel: "EMAIL", body: "x" } as never)).rejects.toThrow("MARKETING_CAMPAIGN_NOT_FOUND");
    expect(inserts("MarketingCampaign")).toHaveLength(0);
    expect(db.calls.some(call => call.sql.includes('delete from "MarketingCampaignStep"'))).toBe(false);
  });

  it.each([
    ["senderIdentityId", 'from "SenderIdentity"', "SENDER_IDENTITY_NOT_FOUND"],
    ["providerConfigId", 'from "CommunicationProviderConfig"', "COMMUNICATION_PROVIDER_NOT_FOUND"],
    ["templateId", 'from "CommunicationTemplate"', "COMMUNICATION_TEMPLATE_NOT_FOUND"],
  ])("refuses a %s that is not this workspace's on this channel", async (field, lookup, error) => {
    const { upsertMarketingCampaignForTenant } = await import("@/lib/server/marketing-communications");
    await expect(upsertMarketingCampaignForTenant(user, { name: "New", channel: "EMAIL", body: "x", [field]: "other-id" } as never)).rejects.toThrow(error);
    const check = db.calls.find(call => call.sql.includes(lookup));
    expect(check?.params).toEqual(["tenant-a", "other-id", "EMAIL"]);
    expect(inserts("MarketingCampaign")).toHaveLength(0);
  });

  it("guards the upsert by tenant and gives steps new IDs", async () => {
    db.rows = {
      'from "SenderIdentity"': { id: "sender-a" },
      'insert into "MarketingCampaign"': { id: "new-campaign", tenantId: "tenant-a", status: "DRAFT" },
      'insert into "MarketingCampaignStep"': { stepOrder: 1 },
    };
    const { upsertMarketingCampaignForTenant } = await import("@/lib/server/marketing-communications");
    await upsertMarketingCampaignForTenant(user, { name: "New", channel: "EMAIL", body: "x", campaignType: "DRIP", senderIdentityId: "sender-a", steps: [{ id: "client-step", stepOrder: 1, body: "One" }] } as never);
    expect(inserts("MarketingCampaign")[0].sql).toContain('where "MarketingCampaign"."tenantId" = excluded."tenantId"');
    expect(inserts("MarketingCampaignStep")[0].params[0]).not.toBe("client-step");
  });
});

describe("queue-time ownership and system attribution (B16/B17)", () => {
  it.each([
    ["senderIdentityId", "SENDER_IDENTITY_NOT_FOUND"],
    ["providerConfigId", "COMMUNICATION_PROVIDER_NOT_FOUND"],
  ])("refuses a %s that is not this workspace's on this channel", async (field, error) => {
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    await expect(queueCommunicationForTenant(user, { channel: "EMAIL", recipient: "a@example.com", body: "Hi", [field]: "other-id" } as never)).rejects.toThrow(error);
    expect(inserts("CommunicationOutbox")).toHaveLength(0);
  });

  it("stores no fake creator for system work", async () => {
    db.rows = { 'insert into "CommunicationOutbox"': { id: "outbox-1", tenantId: "tenant-a", channel: "EMAIL", status: "QUEUED", entityType: "CASE", entityId: "case-1" } };
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    await queueCommunicationForTenant(systemActor("tenant-a"), { channel: "EMAIL", recipient: "a@example.com", body: "Hi", sourceType: "CASE_SURVEY", entityType: "CASE", entityId: "case-1" });
    const insert = inserts("CommunicationOutbox")[0];
    expect(insert.params[16]).toBeNull(); // "createdBy"
  });
});

describe("campaign create route and error mapping (B16)", () => {
  it("POST never forwards a client-chosen campaign ID", async () => {
    vi.resetModules();
    const upsert = vi.fn(async () => ({ id: "server-id" }));
    vi.doMock("@/lib/server/auth", () => ({ requireTenantAdmin: vi.fn(async () => user) }));
    vi.doMock("@/lib/server/marketing-communications", () => ({ upsertMarketingCampaignForTenant: upsert, listMarketingCampaignsForTenant: vi.fn() }));
    const { POST } = await import("@/app/api/marketing/campaigns/route");
    await POST(new Request("http://localhost/api/marketing/campaigns", { method: "POST", body: JSON.stringify({ id: "foreign-campaign", name: "New" }) }));
    expect(upsert).toHaveBeenCalledWith(user, { name: "New" });
    vi.doUnmock("@/lib/server/auth");
    vi.doUnmock("@/lib/server/marketing-communications");
  });

  it.each([
    ["MARKETING_CAMPAIGN_NOT_FOUND", 404],
    ["SENDER_IDENTITY_NOT_FOUND", 400],
    ["COMMUNICATION_PROVIDER_NOT_FOUND", 400],
    ["COMMUNICATION_TEMPLATE_NOT_FOUND", 400],
  ])("maps %s to %i", async (code, status) => {
    const { serverError } = await import("@/lib/server/http");
    const response = serverError("fallback", new Error(code));
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  });
});
