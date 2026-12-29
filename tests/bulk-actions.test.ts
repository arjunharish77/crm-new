import { describe, expect, it, vi } from "vitest";
import { resolveNotificationLink } from "@/components/layout/notification-bell";
import { filtersOnly } from "@/hooks/use-row-ticks";
import { BULK_AT_ONCE, shortList } from "@/lib/bulk-actions";
import { bulkIds, bulkRunKey, oneAtATime, runBulk } from "@/lib/server/bulk-actions";

describe("a run over many records", () => {
  it("does each by itself, and one that is refused or breaks doesn't stop the others", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined), warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const answer = await runBulk(["a", "b", "hidden", "broken", "c"], "test", async (id, known) => {
      if (id === "hidden") return { reason: "You can't open this one." };
      known(id.toUpperCase());
      if (id === "broken") throw new Error("a detail of the database");
      return id === "b" ? "same" : "changed";
    });
    expect(answer).toEqual({ changed: 2, same: 1, rest: [], refused: [
      // No name for one the person can't open, and no detail of what broke.
      { id: "hidden", label: null, reason: "You can't open this one." },
      { id: "broken", label: "BROKEN", reason: "Something went wrong with this one. Try it again.", again: true },
    ] });
    log.mockRestore(); warn.mockRestore();
  });
  it("stops in time and gives back what is left, but always does at least one", async () => {
    const done: string[] = [];
    const answer = await runBulk(["a", "b", "c"], "test", async (id) => { done.push(id); return "changed"; }, 0);
    expect(done).toEqual(["a"]);
    expect(answer).toMatchObject({ changed: 1, rest: ["b", "c"] });
  });
  it("lets the second press of a run wait for the first, also when that one fails", async () => {
    const order: string[] = [];
    const slow = oneAtATime("run", async () => { await new Promise((done) => setTimeout(done, 20)); order.push("first"); throw new Error("lost"); });
    const next = oneAtATime("run", async () => { order.push("second"); return 2; });
    await oneAtATime("another run", async () => { order.push("other"); });
    await expect(slow).rejects.toThrow("lost");
    expect(await next).toBe(2);
    expect(order).toEqual(["other", "first", "second"]);
  });
  it("takes each record once and no more than one request may hold", () => {
    expect(bulkIds.parse(["a", "b", "a"])).toEqual(["a", "b"]);
    for (const wrong of [[], ["a b"], ["../x"], Array.from({ length: BULK_AT_ONCE + 1 }, (_, i) => `r${i}`)]) expect(bulkIds.safeParse(wrong).success).toBe(false);
    expect(bulkRunKey.safeParse("short").success).toBe(false);
    expect(bulkRunKey.safeParse(crypto.randomUUID()).success).toBe(true);
  });
});

describe("the words and the ticks", () => {
  it("names the first few and counts the others", () => {
    expect(shortList([])).toBe("");
    expect(shortList(["IT-1"])).toBe("IT-1");
    expect(shortList(["IT-1", "IT-2"])).toBe("IT-1 and IT-2");
    expect(shortList(["IT-1", "IT-2", "IT-3"])).toBe("IT-1, IT-2 and IT-3");
    expect(shortList(["IT-1", "IT-2", "IT-3"], 40)).toBe("IT-1, IT-2, IT-3 and 37 more");
  });
  it("keeps the ticks on another page or order, not with other filters", () => {
    const first = filtersOnly("status=open&page=1&limit=25&sort=number&dir=asc");
    expect(filtersOnly("status=open&page=2&limit=50&sort=priority&dir=desc")).toBe(first);
    expect(filtersOnly("status=closed&page=1&limit=25")).not.toBe(first);
  });
});

describe("where an alert about many leads", () => {
  it("opens the list they are in, or the one case", () => {
    expect(resolveNotificationLink({ event: "CASES_GIVEN" })).toBe("/dashboard/cases?owner=me");
    expect(resolveNotificationLink({ event: "CASES_REASSIGNED" })).toBe("/dashboard/cases");
    expect(resolveNotificationLink({ entityType: "CASE", entityId: "a/b" })).toBe("/dashboard/cases/a%2Fb");
    expect(resolveNotificationLink({ type: "INTERNAL_TICKETS", tab: "assigned" })).toBe("/dashboard/internal-tickets?tab=assigned");
    expect(resolveNotificationLink({ type: "INTERNAL_TICKETS", tab: "raised", show: "all" })).toBe("/dashboard/internal-tickets?tab=raised&show=all");
  });
  it("never takes an unknown tab from the alert", () => expect(resolveNotificationLink({ type: "INTERNAL_TICKETS", tab: "x&y=1" })).toBe("/dashboard/internal-tickets?tab=all"));
});
