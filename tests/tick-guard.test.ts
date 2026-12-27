import { describe, expect, it } from "vitest";
import { createTickGuard } from "@/lib/server/tick-guard";

const held = () => { let end!: (value?: unknown) => void, fail!: (error: Error) => void; const work = new Promise((resolve, reject) => { end = resolve; fail = reject; }); return { work, end, fail }; };

describe("a recurring job and its own next run", () => {
  it("doesn't start a second run beside the first, and runs again afterwards", async () => {
    let clock = 0, runs = 0;
    const guard = createTickGuard(30_000, () => clock), slow = held();
    const first = guard("a", () => { runs += 1; return slow.work; });
    clock = 12_000;
    expect(await guard("a", async () => { runs += 1; })).toEqual({ skipped: "STILL_RUNNING", runningForSeconds: 12 });
    expect(await guard("b", async () => "other job")).toBe("other job");
    slow.end("done");
    expect(await first).toBe("done");
    expect(await guard("a", async () => { runs += 1; return "again"; })).toBe("again");
    expect(runs).toBe(2);
  });

  it("runs again after a failure, also one before any waiting", async () => {
    const guard = createTickGuard(30_000);
    await expect(guard("a", () => { throw new Error("at once"); })).rejects.toThrow("at once");
    await expect(guard("a", async () => { throw new Error("later"); })).rejects.toThrow("later");
    expect(await guard("a", async () => 1)).toBe(1);
  });

  it("gives up on a run that never ends, whose late end changes nothing", async () => {
    let clock = 0;
    const guard = createTickGuard(30_000, () => clock), stuck = held(), second = held();
    const first = guard("a", () => stuck.work);
    clock = 30_000;
    const next = guard("a", () => second.work);
    stuck.end();
    await first;
    expect(await guard("a", async () => 1)).toHaveProperty("skipped");
    second.end("second");
    expect(await next).toBe("second");
  });
});
