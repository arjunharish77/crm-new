import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationRow } from "@/lib/server/notification-reader";

const mocks = vi.hoisted(() => ({ connect: vi.fn(), recipients: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/db/pool", () => ({ getRealtimePool: () => ({ connect: mocks.connect }) }));
vi.mock("@/lib/server/notification-reader", () => ({ findNotificationRecipients: mocks.recipients, readNotificationBatch: mocks.read }));

function client() {
  return Object.assign(new EventEmitter(), { query: vi.fn(async () => undefined), release: vi.fn() });
}
const rows = new Map<string, NotificationRow>();
const cleanups: (() => void)[] = [];
let connection: ReturnType<typeof client>;
const scope = { userId: "user-a", tenantId: "tenant-a" };
function record(id = "n1", overrides: Partial<NotificationRow> = {}) {
  const row: NotificationRow = { id, ...scope, title: "Saved title", message: "Saved message", data: { type: "TASKS" }, createdAt: "2026-12-11T10:00:00Z", ...overrides };
  rows.set(id, row);
  return row;
}
async function subscribe(overrides = {}) {
  const subscriber = { ...scope, send: vi.fn(), onResync: vi.fn(), ...overrides };
  const realtime = await import("@/lib/server/realtime-notifications");
  const unsubscribe = await realtime.subscribeToNotifications(subscriber);
  cleanups.push(unsubscribe);
  return { subscriber, unsubscribe, module: realtime };
}
function signal(id: unknown, extra = {}, from = connection) {
  from.emit("notification", { channel: "crm_notifications", payload: JSON.stringify({ id, ...extra }) });
}
async function flush() { await vi.advanceTimersByTimeAsync(100); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
  rows.clear();
  connection = client();
  mocks.connect.mockReset().mockResolvedValue(connection);
  mocks.recipients.mockReset().mockImplementation(async (ids: string[]) => ids.flatMap(id => {
    const row = rows.get(id);
    return row ? [{ id, userId: row.userId, tenantId: row.tenantId }] : [];
  }));
  mocks.read.mockReset().mockImplementation(async (who: typeof scope, ids: string[]) => ids.flatMap(id => {
    const row = rows.get(id);
    return row && row.userId === who.userId && row.tenantId === who.tenantId ? [row] : [];
  }));
});
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("ID-aware shared notification listener", () => {
  it("shares one connection and authorized lookup across concurrent tabs", async () => {
    record();
    const tabs = await Promise.all(Array.from({ length: 12 }, () => subscribe()));
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(connection.query).toHaveBeenCalledWith("listen crm_notifications");
    signal("n1");
    await flush();
    expect(mocks.recipients).toHaveBeenCalledOnce();
    expect(mocks.read).toHaveBeenCalledOnce();
    for (const tab of tabs) expect(tab.subscriber.send).toHaveBeenCalledWith({ id: "n1", type: "TASKS", title: "Saved title", message: "Saved message", data: { type: "TASKS" }, timestamp: "2026-12-11T10:00:00Z" });
  });

  it("accepts legacy signals but ignores forged content and recipient hints", async () => {
    record();
    const a = await subscribe();
    const b = await subscribe({ userId: "user-b", tenantId: "tenant-b" });
    signal("n1", { userId: "user-b", tenantId: "tenant-b", title: "Forged", message: "Forged", data: { dangerous: true } });
    await flush();
    expect(a.subscriber.send).toHaveBeenCalledWith(expect.objectContaining({ title: "Saved title", message: "Saved message" }));
    expect(b.subscriber.send).not.toHaveBeenCalled();
  });

  it("refuses foreign/deleted/nonexistent IDs and mismatched fetched rows", async () => {
    record("foreign", { userId: "other", tenantId: "tenant-b" });
    record();
    const a = await subscribe();
    signal("foreign"); signal("deleted");
    await flush();
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.read.mockResolvedValueOnce([{ ...record(), tenantId: "tenant-b" }]);
    signal("n1"); await flush();
    expect(a.subscriber.send).not.toHaveBeenCalled();
  });

  it("does not confuse null-tenant platform scope with tenant scope", async () => {
    record("platform", { tenantId: null });
    const tenant = await subscribe();
    const platform = await subscribe({ tenantId: null, isPlatformAdmin: true });
    signal("platform"); await flush();
    expect(tenant.subscriber.send).not.toHaveBeenCalled();
    expect(platform.subscriber.send).toHaveBeenCalledOnce();
  });

  it("does not let an early nonexistent signal hide a later real insert", async () => {
    const a = await subscribe();
    signal("n1"); await flush();
    record();
    signal("n1"); await flush();
    expect(a.subscriber.send).toHaveBeenCalledOnce();
  });

  it("ignores malformed or oversized IDs and other channels", async () => {
    const a = await subscribe();
    for (const payload of ["{bad", "null", "[]", JSON.stringify({ id: 42 }), JSON.stringify({ id: "x".repeat(129) }), JSON.stringify({ id: "with spaces" })]) connection.emit("notification", { channel: "crm_notifications", payload });
    connection.emit("notification", { channel: "other", payload: '{"id":"n1"}' });
    await flush();
    expect(mocks.recipients).not.toHaveBeenCalled();
    expect(a.subscriber.send).not.toHaveBeenCalled();
  });

  it("deduplicates queued, in-flight and recent repeats", async () => {
    const row = record();
    const a = await subscribe();
    let finish!: (value: NotificationRow[]) => void;
    mocks.read.mockImplementationOnce(() => new Promise<NotificationRow[]>(resolve => { finish = resolve; }));
    signal("n1"); signal("n1");
    await vi.advanceTimersByTimeAsync(20);
    signal("n1");
    finish([row]);
    await flush();
    signal("n1"); await flush();
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(a.subscriber.send).toHaveBeenCalledOnce();
  });

  it("does not send after unsubscribe while the DB read is pending", async () => {
    const row = record();
    const a = await subscribe();
    let finish!: (value: NotificationRow[]) => void;
    mocks.read.mockImplementationOnce(() => new Promise<NotificationRow[]>(resolve => { finish = resolve; }));
    signal("n1"); await vi.advanceTimersByTimeAsync(20);
    a.unsubscribe(); finish([row]); await flush();
    expect(a.subscriber.send).not.toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(a.module.realtimeSubscriberCount()).toBe(0);
  });

  it("uses the snapshot reconnect path on lookup failure; never forwards raw payload", async () => {
    record();
    const a = await subscribe();
    mocks.read.mockRejectedValueOnce(new Error("unavailable"));
    signal("n1", { title: "Untrusted fallback", message: "Do not send" }); await flush();
    expect(a.subscriber.send).not.toHaveBeenCalled();
    expect(a.subscriber.onResync).toHaveBeenCalledOnce();
  });

  it("automatically reconnects without requiring a new subscriber and ignores stale client errors", async () => {
    record();
    const second = client();
    mocks.connect.mockResolvedValueOnce(connection).mockResolvedValueOnce(second);
    const a = await subscribe();
    connection.emit("error", new Error("reset"));
    expect(a.subscriber.onResync).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    connection.emit("end");
    signal("n1", {}, second); await flush();
    expect(a.subscriber.send).toHaveBeenCalledOnce();
  });

  it("backs off failed reconnects and cancels retry when the last subscriber leaves", async () => {
    const a = await subscribe();
    mocks.connect.mockRejectedValue(new Error("offline"));
    connection.emit("error", new Error("reset"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    a.unsubscribe();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
  });

  it("destroys a connection when LISTEN fails and does not retain the subscriber", async () => {
    connection.query.mockRejectedValueOnce(new Error("listen failed"));
    const realtime = await import("@/lib/server/realtime-notifications");
    await expect(realtime.subscribeToNotifications({ ...scope, send: vi.fn(), onResync: vi.fn() })).rejects.toThrow("listen failed");
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(realtime.realtimeSubscriberCount()).toBe(0);
  });

  it("isolates a throwing tab from another tab", async () => {
    record();
    await subscribe({ send: () => { throw new Error("closed stream"); } });
    const healthy = await subscribe();
    signal("n1"); await flush();
    expect(healthy.subscriber.send).toHaveBeenCalledOnce();
  });

  it("bounds recipient-read concurrency and coalesces IDs", async () => {
    for (let i = 0; i < 12; i++) {
      record(`n${i}`, { userId: `user-${i}` });
      await subscribe({ userId: `user-${i}` });
    }
    let active = 0; let maximum = 0;
    mocks.read.mockImplementation(async (who: typeof scope, ids: string[]) => {
      active++; maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active--;
      return ids.map(id => rows.get(id));
    });
    for (let i = 0; i < 12; i++) signal(`n${i}`);
    await flush();
    expect(maximum).toBe(4);
    expect(mocks.recipients).toHaveBeenCalledOnce();
    expect(mocks.read).toHaveBeenCalledTimes(12);
  });

  it("uses batches of at most 100 IDs", async () => {
    await subscribe();
    for (let i = 0; i < 250; i++) signal(`missing-${i}`);
    await flush();
    expect(mocks.recipients.mock.calls.map(call => call[0].length)).toEqual([100, 100, 50]);
  });

  it("resynchronizes instead of retaining an unbounded backlog", async () => {
    let stop: () => void = () => undefined;
    const a = await subscribe({ onResync: () => stop() });
    stop = a.unsubscribe;
    for (let i = 0; i < 1001; i++) signal(`missing-${i}`);
    await flush();
    expect(mocks.recipients).not.toHaveBeenCalled();
    expect(a.module.realtimeSubscriberCount()).toBe(0);
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
  });
});
