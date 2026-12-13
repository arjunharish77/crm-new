import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({
  query: db.query, queryOne: db.queryOne, execute: db.execute,
  queryAsSystem: db.query, queryOneAsSystem: db.queryOne, executeAsSystem: db.execute,
  jsonbParam: (v: unknown) => v,
}));

beforeEach(() => {
  db.query.mockReset().mockResolvedValue([]);
  db.queryOne.mockReset();
  db.execute.mockReset().mockResolvedValue(1);
});

describe("API key writes", () => {
  it("name the key", async () => {
    db.queryOne.mockResolvedValueOnce({ id: "creator-1" });
    const { buildApiKeyWriteActor } = await import("@/lib/server/api-keys");
    const actor = await buildApiKeyWriteActor({ id: "key-1", createdBy: "creator-1", name: "Zapier" }, "t1");
    expect(actor).toEqual({ id: "creator-1", tenantId: "t1", apiKeyId: "key-1", changeSource: { kind: "API_KEY", id: "key-1", label: "Zapier" } });
  });
});

describe("marketplace app writes", () => {
  it("name the app", async () => {
    db.queryOne.mockImplementation(async (sql: string) => (String(sql).includes('from "MarketplaceApp"') ? { name: "Meritto sync" } : null));
    const { buildAppScopedActor } = await import("@/lib/server/marketplace-inbound");
    const actor = await buildAppScopedActor({ appId: "app-1", tenantId: "t1", recordAccess: "ALL", ownerUserId: null, fieldPermissions: null });
    expect(actor.changeSource).toEqual({ kind: "APP", id: "app-1", label: "Meritto sync" });
  });
});
