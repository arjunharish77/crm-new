import { beforeEach, describe, expect, it, vi } from "vitest";

const poolMocks = vi.hoisted(() => {
  const client = { query: vi.fn(), release: vi.fn() };
  return { client, getPool: vi.fn(() => ({ connect: vi.fn(async () => client) })) };
});
vi.mock("@/lib/db/pool", () => ({ getPool: poolMocks.getPool, getRuntimePool: poolMocks.getPool }));

function pgError(code: string, message = "pg error") {
  return Object.assign(new Error(message), { code });
}

describe("assertCommitted", () => {
  it("accepts a COMMIT result and results without a command tag", async () => {
    const { assertCommitted } = await import("@/lib/db/transaction-safety");
    expect(() => assertCommitted({ command: "COMMIT" })).not.toThrow();
    expect(() => assertCommitted(undefined)).not.toThrow();
    expect(() => assertCommitted({} as any)).not.toThrow();
  });

  it("throws TRANSACTION_ROLLED_BACK when COMMIT was answered with ROLLBACK", async () => {
    const { assertCommitted, TransactionRolledBackError } = await import("@/lib/db/transaction-safety");
    expect(() => assertCommitted({ command: "ROLLBACK" })).toThrow(TransactionRolledBackError);
    expect(() => assertCommitted({ command: "ROLLBACK" })).toThrow("TRANSACTION_ROLLED_BACK");
  });
});

describe("withTransaction commit guard", () => {
  beforeEach(() => {
    poolMocks.client.query.mockReset();
    poolMocks.client.release.mockReset();
  });

  it("throws instead of returning when the transaction was silently rolled back", async () => {
    poolMocks.client.query.mockImplementation(async (sql: string) => ({ command: sql === "commit" ? "ROLLBACK" : "SELECT", rows: [] }));
    const { withTransaction } = await import("@/lib/db/transaction");
    await expect(withTransaction({ id: "u1", tenantId: "t1" } as any, async () => "saved")).rejects.toThrow("TRANSACTION_ROLLED_BACK");
    expect(poolMocks.client.release).toHaveBeenCalledTimes(1);
  });

  it("gives the first error, not the rollback's, and doesn't use a broken connection again", async () => {
    poolMocks.client.query.mockImplementation(async (sql: string) => { if (sql === "rollback") throw new Error("connection is gone"); return { command: "SELECT", rows: [] }; });
    const { withTransaction } = await import("@/lib/db/transaction");
    await expect(withTransaction({ id: "u1", tenantId: "t1" } as any, async () => { throw new Error("the real reason"); })).rejects.toThrow("the real reason");
    expect(poolMocks.client.release).toHaveBeenCalledWith(true);
  });

  it("returns the callback's result when COMMIT succeeds", async () => {
    poolMocks.client.query.mockImplementation(async (sql: string) => ({ command: sql === "commit" ? "COMMIT" : "SELECT", rows: [] }));
    const { withTransaction } = await import("@/lib/db/transaction");
    await expect(withTransaction({ id: "u1", tenantId: "t1" } as any, async () => "saved")).resolves.toBe("saved");
  });
});

describe("bestEffort", () => {
  it("without a client: runs the work and swallows (and logs) its failure", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(bestEffort(undefined, "test", async () => { throw new Error("boom"); })).resolves.toBeUndefined();
    await expect(bestEffort(undefined, "test", async () => 42)).resolves.toBe(42);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it("inside a transaction: wraps the work in a savepoint and rolls back only that part on failure", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = { query: vi.fn(async () => ({ rows: [], command: "SAVEPOINT" })) };
    const result = await bestEffort(client as any, "audit_flag", async (c) => {
      expect(c).toBe(client);
      throw pgError("23503", "fk violation");
    });
    expect(result).toBeUndefined();
    const statements = client.query.mock.calls.map((call: any[]) => String(call[0]));
    expect(statements[0]).toMatch(/^savepoint best_effort_\d+$/);
    expect(statements[1]).toMatch(/^rollback to savepoint best_effort_\d+$/);
    expect(statements[2]).toMatch(/^release savepoint best_effort_\d+$/);
    errorSpy.mockRestore();
  });

  it("inside a transaction: releases the savepoint and returns the value on success", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    await expect(bestEffort(client as any, "ok", async () => "done")).resolves.toBe("done");
    const statements = client.query.mock.calls.map((call: any[]) => String(call[0]));
    expect(statements).toHaveLength(2);
    expect(statements[1]).toMatch(/^release savepoint best_effort_\d+$/);
  });

  it("a client that is not in a transaction (25P01) just runs the work", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const client = { query: vi.fn(async (sql: string) => { if (sql.startsWith("savepoint")) throw pgError("25P01"); return { rows: [] }; }) };
    await expect(bestEffort(client as any, "autocommit", async () => "ran")).resolves.toBe("ran");
  });

  it("an already-aborted transaction (25P02) is not hidden: the error propagates", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const client = { query: vi.fn(async () => { throw pgError("25P02", "current transaction is aborted"); }) };
    await expect(bestEffort(client as any, "aborted", async () => "never")).rejects.toThrow("current transaction is aborted");
  });
});
