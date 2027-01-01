import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// DB-11 (January 2027 audit): PostgreSQL closing a connection (a restart, an administrator) reaches the
// pool as an `error` event; with no listener Node ends the process, and the worker's running jobs with it.
const mocks = vi.hoisted(() => ({ reportWarning: vi.fn() }));
vi.mock("@/lib/server/error-reporting", () => ({ reportWarning: mocks.reportWarning }));

import { closePool, getPool, getRealtimePool, getRuntimePool } from "@/lib/db/pool";

const closed = () => Object.assign(new Error("terminating connection for someone@example.com"), { code: "57P01" });
const logged = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("DATABASE_URL", "postgresql://pool-user@127.0.0.1:1/pool_test");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mocks.reportWarning.mockReset();
});
afterEach(async () => {
  await closePool();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a database connection closed by the server", () => {
  it.each([["main", getPool], ["live notifications", getRealtimePool], ["restricted login", getRuntimePool]] as const)("doesn't end the process: %s pool", async (name, pool) => {
    expect(() => pool().emit("error", closed(), {} as never)).not.toThrow();
    await vi.dynamicImportSettled();
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain(name);
    expect(logged()[0]).toContain("57P01");
    expect(mocks.reportWarning).toHaveBeenCalledOnce();
  });

  it("never logs or reports the connection string or the error's own text", async () => {
    getPool().emit("error", closed(), {} as never);
    await vi.dynamicImportSettled();
    expect(`${logged().join()} ${JSON.stringify(mocks.reportWarning.mock.calls)}`).not.toMatch(/pool-user|pool_test|example\.com/);
  });

  it("reports twenty closed connections once, counts the rest, and reports again after a minute", async () => {
    for (let i = 0; i < 20; i++) getPool().emit("error", closed(), {} as never);
    await vi.dynamicImportSettled();
    expect(logged()).toHaveLength(1);
    expect(mocks.reportWarning).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logged()).toHaveLength(2);
    expect(logged()[1]).toContain('"more":19');
    expect(mocks.reportWarning).toHaveBeenCalledOnce();
    getPool().emit("error", closed(), {} as never);
    await vi.dynamicImportSettled();
    expect(mocks.reportWarning).toHaveBeenCalledTimes(2);
  });

  it("doesn't throw when the reporting itself fails", async () => {
    mocks.reportWarning.mockImplementation(() => { throw new Error("reporting is down"); });
    expect(() => getPool().emit("error", closed(), {} as never)).not.toThrow();
    await vi.dynamicImportSettled();
  });

  // The pool only listens to a connection while it is idle. One that a job holds between two queries
  // (inside a transaction) ended the process the same way; the job's next query is refused instead.
  it("doesn't end the process when a job holds the connection", () => {
    const client = new EventEmitter();
    getPool().emit("connect", client as never);
    expect(() => client.emit("error", closed())).not.toThrow();
  });
});
