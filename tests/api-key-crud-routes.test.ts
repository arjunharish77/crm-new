import { beforeEach, describe, expect, it, vi } from "vitest";

// B15 route mapping for create/edit/revoke; the domain behaviour is covered by
// tests/api-keys.test.ts, tests/api-key-input.test.ts and the native PG16 check.
const mocks = vi.hoisted(() => ({
  actor: { id: "admin-a", tenantId: "tenant-a" },
  auth: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ requireTenantAdmin: mocks.auth }));
vi.mock("@/lib/server/api-keys", () => ({
  createApiKeyForTenant: mocks.create,
  listApiKeysForTenant: vi.fn(),
  updateApiKeyForTenant: mocks.update,
  revokeApiKeyForTenant: mocks.revoke,
}));
import { POST } from "@/app/api/settings/api-keys/route";
import { DELETE, PATCH } from "@/app/api/settings/api-keys/[id]/route";

const params = { params: Promise.resolve({ id: "key-a" }) };
const create = (body: unknown) => POST(new Request("http://localhost/api/settings/api-keys", { method: "POST", body: JSON.stringify(body) }));
const patch = (body: unknown) => PATCH(new Request("http://localhost/api/settings/api-keys/key-a", { method: "PATCH", body: JSON.stringify(body) }), params);
const revoke = () => DELETE(new Request("http://localhost/api/settings/api-keys/key-a", { method: "DELETE" }), params);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue(mocks.actor);
  mocks.create.mockResolvedValue({ id: "key-a", name: "Zapier", secret: "shown-once" });
  mocks.update.mockResolvedValue({ id: "key-a", name: "Renamed" });
  mocks.revoke.mockResolvedValue({ id: "key-a", isActive: false });
});

describe("API-key create/edit/revoke routes (B15)", () => {
  it("create returns the shown-once secret with no-store and the authenticated actor", async () => {
    const response = await create({ name: "Zapier", tenantId: "foreign", createdBy: "someone" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.create).toHaveBeenCalledWith(mocks.actor, expect.objectContaining({ name: "Zapier" }));
  });

  it.each([
    ["ipAllowlist", /single IPv4 or IPv6/],
    ["rateLimitPerMinute", /whole number from 1/],
    ["expiresAt", /in the future/],
    ["permissions", /module names/],
    ["name", /at most 200/],
  ])("create maps an invalid %s to a 400 with a field message", async (field, message) => {
    mocks.create.mockRejectedValueOnce(new Error(`API_KEY_INPUT_INVALID:${field}`));
    const response = await create({ name: "k" });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toMatch(message);
  });

  it("refuses non-admins before any domain call", async () => {
    mocks.auth.mockRejectedValue(new Error("FORBIDDEN"));
    expect((await create({ name: "k" })).status).toBe(403);
    expect((await patch({ name: "k" })).status).toBe(403);
    expect((await revoke()).status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it("edit maps a revoked key and invalid input to 400s", async () => {
    mocks.update.mockRejectedValueOnce(new Error("API_KEY_REVOKED"));
    const revoked = await patch({ name: "k" });
    expect(revoked.status).toBe(400);
    expect(JSON.stringify(await revoked.json())).toMatch(/revoked/);
    mocks.update.mockRejectedValueOnce(new Error("API_KEY_INPUT_INVALID:rateLimitPerMinute"));
    expect((await patch({ rateLimitPerMinute: "x" })).status).toBe(400);
  });

  it.each([["edit", () => patch({ name: "k" }), "update"], ["revoke", () => revoke(), "revoke"]] as const)(
    "%s while impersonating is a 403, not a 500",
    async (_label, send, mock) => {
      mocks[mock].mockRejectedValueOnce(new Error(`IMPERSONATION_BLOCKED:${mock}_api_key`));
      expect((await send()).status).toBe(403);
    },
  );

  it("revoke returns the revoked key", async () => {
    const response = await revoke();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ isActive: false });
  });
});
