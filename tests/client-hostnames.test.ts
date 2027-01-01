import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rows: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: mocks.rows }));
import { forgetClientHostnames, mayBeClientHostname } from "@/lib/server/client-hostnames";

beforeEach(() => { vi.useFakeTimers(); forgetClientHostnames(); mocks.rows.mockReset().mockResolvedValue([{ hostname: "crm.college.example" }]); });
afterEach(() => vi.useRealTimers());

describe("the list of clients' web addresses", () => {
  it("is read once for everybody, and again after five seconds", async () => {
    expect(await Promise.all(["crm.college.example", "x.example", "y.example"].map(mayBeClientHostname))).toEqual([true, false, false]);
    expect(mocks.rows).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_001);
    await mayBeClientHostname("x.example");
    expect(mocks.rows).toHaveBeenCalledTimes(2);
  });

  it("knows an address at once when it was just connected, also when a look was under way", async () => {
    let answer!: (rows: unknown[]) => void;
    mocks.rows.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const early = mayBeClientHostname("new.college.example");
    forgetClientHostnames();
    answer([]);
    await early;
    mocks.rows.mockResolvedValue([{ hostname: "new.college.example" }]);
    expect(await mayBeClientHostname("new.college.example")).toBe(true);
  });

  it("says maybe when the list can't be read, so the exact look-up decides as before", async () => {
    mocks.rows.mockRejectedValueOnce(new Error("down"));
    expect(await mayBeClientHostname("x.example")).toBe(true);
    expect(await mayBeClientHostname("x.example")).toBe(false);
  });
});
