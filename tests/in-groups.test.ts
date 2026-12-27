import { describe, expect, it } from "vitest";
import { inGroups } from "@/lib/server/in-groups";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("work in groups", () => {
  it("cuts a slow group short, finishes the others and says there is more", async () => {
    const done: string[] = [];
    const items = [...Array.from({ length: 10 }, (_, index) => `slow:${index}`), "quick:1", "quick:2"];
    const cut = await inGroups(items, (item) => item.split(":")[0], 2, async (item) => { if (item.startsWith("slow")) await wait(30); done.push(item); }, 70);
    expect(cut).toBe(true);
    expect(done).toEqual(expect.arrayContaining(["quick:1", "quick:2", "slow:0"]));
    expect(done.length).toBeLessThan(items.length);
  });
  it("always does a group's first item, and says nothing is left when all is done", async () => {
    const done: string[] = [];
    expect(await inGroups(["a", "b"], (item) => item, 1, async (item) => { await wait(5); done.push(item); }, 0)).toBe(false);
    expect(done).toEqual(["a", "b"]);
    expect(await inGroups(["a1", "a2"], () => "a", 1, async () => { await wait(5); })).toBe(false);
  });
  it("a group told to stop isn't work left over", async () => {
    expect(await inGroups(["a1", "a2"], () => "a", 1, async () => "STOP", 1000)).toBe(false);
  });
});
