import { afterEach, describe, expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/query", () => ({ execute, executeAsSystem: execute, query: vi.fn(async () => []), queryOne: vi.fn(async () => null) }));

afterEach(() => { vi.restoreAllMocks(); execute.mockReset(); });

const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => JSON.parse(String(call[0])));

describe("work after a save that callers let fail", () => {
  it("writes down which step failed and passes the error on", async () => {
    const { backgroundStep } = await import("@/lib/server/background-step");
    const written = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(backgroundStep("audit entry", async () => { throw new Error("database gone"); }, { entityType: "LEAD" })).rejects.toThrow("database gone");
    expect(lines(written)).toEqual([expect.objectContaining({ level: "error", msg: "background_step_failed", step: "audit entry", entityType: "LEAD", error: expect.objectContaining({ message: "database gone" }) })]);
  });

  it("says nothing when the step worked", async () => {
    const { backgroundStep } = await import("@/lib/server/background-step");
    const written = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(backgroundStep("audit entry", async () => 7)).resolves.toBe(7);
    expect(written).not.toHaveBeenCalled();
  });

  it("a notification that can't be saved leaves a line, without its text", async () => {
    const { createUserNotification } = await import("@/lib/server/notifications");
    const written = vi.spyOn(console, "error").mockImplementation(() => undefined);
    execute.mockRejectedValueOnce(new Error("disk full"));
    await createUserNotification({ tenantId: "t1", userId: "u1", title: "Call Example Person", message: "private words" }).catch(() => undefined);
    expect(lines(written)[0]).toMatchObject({ step: "notification" });
    expect(JSON.stringify(written.mock.calls)).not.toMatch(/private words|Example Person/);
  });
});
