import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), permission: vi.fn(), buildActor: vi.fn() }));
vi.mock("@/lib/server/api-keys", () => ({
  runApiKeyRequest: async (request: Request, context: unknown, work: (auth: unknown) => unknown) => work(await mocks.authenticate(request, context)), hasApiKeyPermission: mocks.permission, buildApiKeyWriteActor: mocks.buildActor,
  ApiKeyAuthenticationError: class extends Error {},
}));
import { authenticateScim } from "@/lib/server/scim-http";

const key = { id: "key-1", createdBy: "admin-1", name: "IdP", permissions: { users: "full" } };
const request = () => new Request("http://localhost/api/scim/v2/Users", { method: "POST", body: "{}" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticate.mockResolvedValue({ apiKey: key, tenantId: "tenant-a" });
  mocks.permission.mockReturnValue(true);
  mocks.buildActor.mockResolvedValue({ id: "admin-1", tenantId: "tenant-a", apiKeyId: key.id, changeSource: { kind: "API_KEY", id: key.id, label: key.name } });
});

describe("SCIM reuses the verified API-key write actor", () => {
  it("uses a real user for writes while retaining the SCIM credential/source", async () => {
    const context = await authenticateScim(request(), "write");
    expect(mocks.buildActor).toHaveBeenCalledWith(key, "tenant-a");
    expect(context).toMatchObject({ tenantId: "tenant-a", actorId: "key-1", writeActor: { id: "admin-1", apiKeyId: "key-1", changeSource: { kind: "SCIM", id: "key-1", label: "IdP" } } });
  });

  it("does not resolve a write principal for a read-only sync", async () => {
    expect((await authenticateScim(request(), "read")).writeActor).toBeUndefined();
    expect(mocks.buildActor).not.toHaveBeenCalled();
  });

  it("refuses a missing write scope before resolving the principal", async () => {
    mocks.permission.mockReturnValueOnce(false);
    await expect(authenticateScim(request(), "write")).rejects.toMatchObject({ status: 403 });
    expect(mocks.buildActor).not.toHaveBeenCalled();
  });

  it("preserves the existing API-key failure if its real owner is unavailable", async () => {
    mocks.buildActor.mockRejectedValueOnce(new Error("API_KEY_OWNER_UNAVAILABLE"));
    await expect(authenticateScim(request(), "write")).rejects.toThrow("API_KEY_OWNER_UNAVAILABLE");
  });
});
