import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), tx: { query: vi.fn() }, transaction: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: db.transaction }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn() }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn() }));
import { upsertSenderIdentityForTenant } from "@/lib/server/communications";

const user = { id: "admin-a", tenantId: "tenant-a" };
const input = { name: "Admissions", address: "admissions@example.com", channel: "EMAIL" as const };

describe("sender identity ownership and atomic default changes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.queryOne.mockReset();
    db.query.mockResolvedValue([]);
    db.tx.query.mockResolvedValue({ rows: [] });
    db.transaction.mockImplementation(async (_context: unknown, fn: (tx: typeof db.tx) => Promise<unknown>) => fn(db.tx));
  });

  it("blocks a foreign-ID conflict rather than returning or updating it", async () => {
    db.queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(upsertSenderIdentityForTenant(user, { ...input, id: "sender-b" })).rejects.toThrow("SENDER_IDENTITY_NOT_FOUND");
    expect(db.transaction).toHaveBeenCalledWith(user, expect.any(Function));
    const [sql, params, client] = db.queryOne.mock.calls[1];
    expect(sql).toContain('where "SenderIdentity"."tenantId" = excluded."tenantId" and "SenderIdentity".channel = excluded.channel');
    expect(params.slice(0, 3)).toEqual(["sender-b", "tenant-a", "EMAIL"]);
    expect(client).toBe(db.tx);
    expect(db.query.mock.calls.every(c => c[2] === db.tx)).toBe(true);
  });

  it("rejects a provider from a different tenant or channel before resetting any default", async () => {
    db.queryOne.mockResolvedValueOnce(null);
    await expect(upsertSenderIdentityForTenant(user, { ...input, providerConfigId: "provider-b" })).rejects.toThrow("COMMUNICATION_PROVIDER_NOT_FOUND");
    expect(db.queryOne).toHaveBeenCalledWith(expect.stringContaining('"tenantId" = $1 and id = $2 and channel = $3'), ["tenant-a", "provider-b", "EMAIL"], db.tx);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("preserves address-based upsert and uses one transaction for lock, default reset and save", async () => {
    const saved = { id: "sender-a", tenantId: "tenant-a", isDefault: true };
    db.queryOne.mockResolvedValueOnce({ id: "sender-a" }).mockResolvedValueOnce(saved);
    await expect(upsertSenderIdentityForTenant(user, input)).resolves.toEqual(saved);
    expect(db.tx.query).toHaveBeenCalledWith(expect.stringContaining("pg_advisory_xact_lock"), ["communication-senders:tenant-a:EMAIL"]);
    expect(db.queryOne.mock.calls[1][1][0]).toBe("sender-a");
    expect(db.query.mock.calls[0][1].slice(1)).toEqual(["tenant-a", "EMAIL"]);
  });

  it("does not silently redirect an explicit ID to another sender with that address", async () => {
    db.queryOne.mockResolvedValueOnce({ id: "other-sender-a" });
    await expect(upsertSenderIdentityForTenant(user, { ...input, id: "sender-a" })).rejects.toThrow("SENDER_IDENTITY_CONFLICT");
    expect(db.query).not.toHaveBeenCalled();
    expect(db.queryOne).toHaveBeenCalledTimes(1);
  });
});
