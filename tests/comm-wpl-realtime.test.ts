import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-L: record-scoped invalidations on the shared notification listener (T01, T27):
// only opaque refs reach a browser, only that workspace's streams get them, bursts are coalesced and
// bounded, malformed payloads are ignored, and the ref is stable and workspace-bound.

const mocks = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@/lib/db/pool", () => ({ getRealtimePool: () => ({ connect: mocks.connect }) }));
vi.mock("@/lib/server/notification-reader", () => ({ findNotificationRecipients: vi.fn(async () => []), readNotificationBatch: vi.fn(async () => []) }));

import { parseRecordInvalidation, RECORD_INVALIDATION_CHANNEL, recordRealtimeRef } from "@/lib/server/realtime-record-refs";

function client() {
  return Object.assign(new EventEmitter(), { query: vi.fn(async () => undefined), release: vi.fn() });
}
let connection: ReturnType<typeof client>;
const cleanups: (() => void)[] = [];
async function subscribe(tenantId: string | null, userId = "u1") {
  const subscriber = { tenantId, userId, send: vi.fn(), onResync: vi.fn() };
  const realtime = await import("@/lib/server/realtime-notifications");
  cleanups.push(await realtime.subscribeToNotifications(subscriber));
  return subscriber;
}
function invalidate(t: string, i: string, e = "LEAD") {
  connection.emit("notification", { channel: RECORD_INVALIDATION_CHANNEL, payload: JSON.stringify({ t, e, i }) });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  connection = client();
  mocks.connect.mockReset().mockResolvedValue(connection);
});
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("record-scoped realtime invalidation", () => {
  it("listens on the record channel on the same shared connection", async () => {
    await subscribe("t1");
    expect(connection.query).toHaveBeenCalledWith("listen crm_notifications");
    expect(connection.query).toHaveBeenCalledWith(`listen ${RECORD_INVALIDATION_CHANNEL}`);
    expect(mocks.connect).toHaveBeenCalledOnce();
  });

  it("sends coalesced opaque refs to that workspace only; never the record id", async () => {
    const a1 = await subscribe("t1", "u1");
    const a2 = await subscribe("t1", "u2");
    const b = await subscribe("t2", "u3");
    const platform = await subscribe(null, "admin");
    invalidate("t1", "lead-1");
    invalidate("t1", "lead-1");
    invalidate("t1", "lead-2");
    await vi.advanceTimersByTimeAsync(300);
    const expected = { type: "record_invalidated", refs: [recordRealtimeRef("t1", "LEAD", "lead-1"), recordRealtimeRef("t1", "LEAD", "lead-2")] };
    expect(a1.send).toHaveBeenCalledTimes(1);
    expect(a1.send).toHaveBeenCalledWith(expected);
    expect(a2.send).toHaveBeenCalledWith(expected);
    expect(b.send).not.toHaveBeenCalled();
    expect(platform.send).not.toHaveBeenCalled();
    expect(JSON.stringify(a1.send.mock.calls)).not.toContain("lead-1");
  });

  it("ignores malformed payloads and does nothing with no subscriber of that workspace", async () => {
    const a = await subscribe("t1");
    for (const payload of ["{bad", "[]", JSON.stringify({ t: "t1", e: "TASK", i: "x" }), JSON.stringify({ t: "t 1", e: "LEAD", i: "x" }), JSON.stringify({ t: "t1", e: "LEAD", i: "x".repeat(200) })]) {
      connection.emit("notification", { channel: RECORD_INVALIDATION_CHANNEL, payload });
    }
    invalidate("t9", "lead-1");
    await vi.advanceTimersByTimeAsync(300);
    expect(a.send).not.toHaveBeenCalled();
  });

  it("a burst bigger than the bound becomes one resync for that workspace", async () => {
    const a = await subscribe("t1");
    for (let i = 0; i < 1001; i++) invalidate("t1", `lead-${i}`);
    await vi.advanceTimersByTimeAsync(300);
    expect(a.send).toHaveBeenCalledWith({ type: "record_resync" });
  });

  it("refs are stable, workspace-bound and opaque", () => {
    const ref = recordRealtimeRef("t1", "LEAD", "lead-1");
    expect(ref).toMatch(/^[a-f0-9]{32}$/);
    expect(recordRealtimeRef("t1", "LEAD", "lead-1")).toBe(ref);
    expect(recordRealtimeRef("t2", "LEAD", "lead-1")).not.toBe(ref);
    expect(recordRealtimeRef("t1", "OPPORTUNITY", "lead-1")).not.toBe(ref);
    expect(parseRecordInvalidation(JSON.stringify({ t: "t1", e: "OPPORTUNITY", i: "o-1" }))).toEqual({ tenantId: "t1", entityType: "OPPORTUNITY", entityId: "o-1" });
  });
});
