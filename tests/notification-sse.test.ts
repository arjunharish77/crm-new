import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationSubscriber } from "@/lib/server/realtime-notifications";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), subscribe: vi.fn(), snapshot: vi.fn(), session: vi.fn(), suspended: vi.fn(), network: vi.fn(), unsubscribe: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: mocks.auth }));
vi.mock("@/lib/server/http", () => ({ unauthorized: () => new Response(null, { status: 401 }) }));
vi.mock("@/lib/server/realtime-notifications", () => ({ subscribeToNotifications: mocks.subscribe }));
vi.mock("@/lib/server/notification-reader", () => ({ readUnreadNotificationSnapshot: mocks.snapshot }));
vi.mock("@/lib/server/sessions", () => ({ validateSession: mocks.session }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ isTenantSuspended: mocks.suspended }));
vi.mock("@/lib/server/workspace-networks", () => ({ assertWorkspaceNetworkAllowed: mocks.network }));

import { GET } from "@/app/api/notifications/sse/route";
import { RateLimitExceededError } from "@/lib/server/rate-limit";
import { closeLiveStreams, resetLiveStreamsForTests } from "@/lib/server/live-streams";
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let subscriber: NotificationSubscriber;
const user = { id: "u", tenantId: "a", isPlatformAdmin: false, sessionId: "s" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue(user);
  mocks.session.mockResolvedValue({ valid: true });
  mocks.suspended.mockResolvedValue(false);
  mocks.network.mockResolvedValue(undefined);
  mocks.snapshot.mockResolvedValue([{ id: "n", title: "Saved", message: "Message", data: {}, createdAt: "today" }]);
  mocks.subscribe.mockImplementation(async (input: NotificationSubscriber) => { subscriber = input; return mocks.unsubscribe; });
});
afterEach(async () => {
  await reader?.cancel(); reader = undefined;
  resetLiveStreamsForTests();
  vi.clearAllTimers(); vi.useRealTimers();
});
async function open(signal?: AbortSignal) {
  const response = await GET(new Request("http://localhost/api/notifications/sse", { signal }));
  reader = response.body?.getReader();
  return response;
}
async function chunk() {
  const next = await reader!.read();
  return next.done ? null : JSON.parse(new TextDecoder().decode(next.value).slice(6).trim());
}

describe("authorized SSE recovery and cleanup", () => {
  it("keeps the snapshot/live browser event shape with verified subscriber scope", async () => {
    expect((await open()).status).toBe(200);
    expect(await chunk()).toEqual({ type: "snapshot", notifications: [{ id: "n", title: "Saved", message: "Message", data: {}, createdAt: "today" }] });
    expect(await chunk()).toEqual({ type: "heartbeat" });
    expect(subscriber).toMatchObject({ userId: "u", tenantId: "a", isPlatformAdmin: false });
    subscriber.send({ id: "next", title: "Actual", message: "Actual", data: {}, timestamp: "today" });
    expect(await chunk()).toMatchObject({ id: "next", title: "Actual" });
  });
  it("closes on resync so EventSource reconnects through auth/snapshot without a fake notification", async () => {
    await open(); await chunk(); await chunk();
    subscriber.onResync();
    expect(await chunk()).toBeNull();
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans timers and a late subscription when aborted during LISTEN setup", async () => {
    let finish!: (value: typeof mocks.unsubscribe) => void;
    mocks.subscribe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const controller = new AbortController();
    await open(controller.signal);
    controller.abort(); finish(mocks.unsubscribe);
    await vi.advanceTimersByTimeAsync(0);
    expect(await chunk()).toBeNull();
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("closes and cleans up after snapshot failure", async () => {
    mocks.snapshot.mockRejectedValueOnce(new Error("DB offline"));
    await open();
    expect(await chunk()).toBeNull();
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("retains session-revocation enforcement", async () => {
    await open(); await chunk(); await chunk();
    mocks.session.mockResolvedValueOnce({ valid: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await chunk()).toEqual({ type: "heartbeat" });
    expect(await chunk()).toEqual({ type: "error", message: "Session no longer valid" });
    expect(await chunk()).toBeNull();
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
  });
  it("does not open a database subscription for an unauthorized request", async () => {
    mocks.auth.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    const response = await GET(new Request("http://localhost/api/notifications/sse"));
    expect(response.status).toBe(401);
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });
  // 22 Dec 2026: a refused connection used to answer 401, which EventSource treats as final, so
  // the tab got no more live notifications (inbound-call popups included) until it was reloaded.
  it("tells the browser when to come back when the person is over the request limit", async () => {
    mocks.auth.mockRejectedValueOnce(new RateLimitExceededError(40));
    const response = await GET(new Request("http://localhost/api/notifications/sse"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("retry-after")).toBe("40");
    const body = await response.text();
    const retry = Number(/^retry: (\d+)\n\n$/.exec(body)?.[1]);
    expect(retry).toBeGreaterThanOrEqual(40_000);
    expect(retry).toBeLessThanOrEqual(50_000);
    expect(mocks.subscribe).not.toHaveBeenCalled();
    expect(mocks.snapshot).not.toHaveBeenCalled();
  });
  it("spreads the comeback times so a window of tabs doesn't return all at once", async () => {
    const delays = new Set<string>();
    for (let i = 0; i < 20; i++) {
      mocks.auth.mockRejectedValueOnce(new RateLimitExceededError(10));
      delays.add(await (await GET(new Request("http://localhost/api/notifications/sse"))).text());
    }
    expect(delays.size).toBeGreaterThan(1);
  });
  // BE-102 (January 2027 audit): a restart waits for the running requests, and a stream never ends by itself.
  it("a restart tells the browser when to come back, closes the stream and cleans up", async () => {
    await open(); await chunk(); await chunk();
    expect(closeLiveStreams()).toBe(1);
    const line = new TextDecoder().decode((await reader!.read()).value);
    const retry = Number(/^retry: (\d+)\n\n$/.exec(line)?.[1]);
    expect(retry).toBeGreaterThanOrEqual(2_000);
    expect(retry).toBeLessThanOrEqual(15_000);
    expect(await chunk()).toBeNull();
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("a stream opened while the process is stopping is closed at once, without a database subscription", async () => {
    closeLiveStreams();
    await open();
    expect(new TextDecoder().decode((await reader!.read()).value)).toMatch(/^retry: \d+\n\n$/);
    expect(await chunk()).toBeNull();
    expect(mocks.subscribe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("a stream the browser closed isn't counted any more", async () => {
    await open(); await chunk();
    await reader!.cancel();
    expect(closeLiveStreams()).toBe(0);
  });
});
