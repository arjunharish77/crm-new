import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationSubscriber } from "@/lib/server/realtime-notifications";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), subscribe: vi.fn(), snapshot: vi.fn(), sessions: vi.fn(), suspended: vi.fn(), network: vi.fn(), unsubscribe: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: mocks.auth }));
vi.mock("@/lib/server/http", () => ({ unauthorized: () => new Response(null, { status: 401 }) }));
vi.mock("@/lib/server/realtime-notifications", () => ({ subscribeToNotifications: mocks.subscribe }));
vi.mock("@/lib/server/notification-reader", () => ({ readUnreadNotificationSnapshot: mocks.snapshot }));
vi.mock("@/lib/server/sessions", () => ({ validateSessions: mocks.sessions }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ suspendedTenantIds: mocks.suspended }));
vi.mock("@/lib/server/workspace-networks", () => ({ assertWorkspaceNetworkAllowed: mocks.network }));

import { GET } from "@/app/api/notifications/sse/route";
import { NetworkNotAllowedError } from "@/lib/server/network-not-allowed-error";
import { RateLimitExceededError } from "@/lib/server/rate-limit";
import { closeLiveStreams, resetLiveStreamsForTests } from "@/lib/server/live-streams";
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let subscriber: NotificationSubscriber;
let opening = "";
const others: ReadableStreamDefaultReader<Uint8Array>[] = [];
const user = { id: "u", tenantId: "a", isPlatformAdmin: false, sessionId: "s" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue(user);
  mocks.sessions.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, { valid: true }])));
  mocks.suspended.mockResolvedValue(new Set());
  mocks.network.mockResolvedValue(undefined);
  mocks.snapshot.mockResolvedValue([{ id: "n", title: "Saved", message: "Message", data: {}, createdAt: "today" }]);
  mocks.subscribe.mockImplementation(async (input: NotificationSubscriber) => { subscriber = input; return mocks.unsubscribe; });
});
afterEach(async () => {
  await reader?.cancel(); reader = undefined;
  for (const other of others.splice(0)) await other.cancel();
  resetLiveStreamsForTests();
  vi.clearAllTimers(); vi.useRealTimers();
});
async function open(signal?: AbortSignal) {
  const response = await GET(new Request("http://localhost/api/notifications/sse", { signal }));
  reader = response.body?.getReader();
  if (!signal?.aborted) opening = await reader!.read().then(({ value }) => new TextDecoder().decode(value));
  return response;
}
/** A further stream, of anybody; `next` gives its chunks as they are, null at the end. */
async function openFor(person: Record<string, unknown>) {
  mocks.auth.mockResolvedValueOnce({ ...user, ...person });
  const response = await GET(new Request("http://localhost/api/notifications/sse"));
  const own = response.body!.getReader();
  others.push(own);
  const next = async () => { const { done, value } = await own.read(); return done ? null : new TextDecoder().decode(value); };
  const rest = async () => { const all: string[] = []; for (let text = await next(); text !== null; text = await next()) all.push(text); return all; };
  await next(); await next(); await next(); // when to come back, the unread list, a sign of life
  return { next, rest };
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
    mocks.sessions.mockResolvedValueOnce(new Map([["s", { valid: false, reason: "REVOKED" }]]));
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
    expect(opening).toMatch(/^retry: \d+\n\n$/);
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

// BE-109 (January 2027 audit): every open stream asked the database three things every 30 seconds, all came back in the
// same seconds after a restart, and nobody counted how many one person has.
describe("many open streams", () => {
  it("are checked together: one question about the sessions, one about the workspaces", async () => {
    for (let i = 0; i < 25; i++) await openFor({ id: `u${i % 5}`, sessionId: `s${i}`, tenantId: i % 2 ? "a" : "b" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.sessions).toHaveBeenCalledTimes(1);
    expect([...mocks.sessions.mock.calls[0][0]].sort()).toEqual(Array.from({ length: 25 }, (_, i) => `s${i}`).sort());
    expect(mocks.suspended).toHaveBeenCalledTimes(1);
    expect([...mocks.suspended.mock.calls[0][0]].sort()).toEqual(["a", "b"]);
    expect(mocks.network).toHaveBeenCalledTimes(25); // each from its own address; the rule itself is kept in memory
  });

  it("each get their own answer", async () => {
    const fine = await openFor({ id: "fine", sessionId: "fine" });
    const ended = await openFor({ id: "ended", sessionId: "ended" });
    const nowhere = await openFor({ id: "nowhere", sessionId: "nowhere" });
    const gone = await openFor({ id: "gone", sessionId: "gone" });
    const closed = await openFor({ id: "closed", sessionId: "closed", tenantId: "stopped" });
    const platform = await openFor({ id: "platform", sessionId: "platform", tenantId: "stopped", isPlatformAdmin: true });
    const visit = await openFor({ id: "fine", sessionId: "visit", isImpersonating: true, impersonatedBy: "admin" });
    mocks.sessions.mockResolvedValueOnce(new Map<string, unknown>([["fine", { valid: true }], ["ended", { valid: false }], ["nowhere", { valid: true }], ["gone", "UNKNOWN"], ["closed", { valid: true }], ["platform", { valid: true }], ["visit", { valid: true }]]));
    mocks.suspended.mockResolvedValueOnce(new Set(["stopped"]));
    mocks.network.mockImplementation(async (person: { id: string }) => { if (person.id === "nowhere") throw new NetworkNotAllowedError("NOT_ALLOWED"); });
    await vi.advanceTimersByTimeAsync(30_000);
    for (const stream of [ended, nowhere, closed]) expect((await stream.rest()).at(-1)).toContain("Session no longer valid");
    for (const stream of [fine, gone, platform, visit]) expect(await stream.next()).toContain("heartbeat");
    expect(mocks.network.mock.calls.map(([person]) => person.id).sort()).toEqual(["closed", "fine", "nowhere"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect([...mocks.sessions.mock.calls[1][0]].sort()).toEqual(["fine", "gone", "platform", "visit"]);
  });

  it("stay open while the database can't be reached, and are checked again the next time", async () => {
    const stream = await openFor({});
    mocks.sessions.mockRejectedValueOnce(new Error("down"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stream.next()).toContain("heartbeat");
    mocks.suspended.mockRejectedValueOnce(new Error("down"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stream.next()).toContain("heartbeat");
    mocks.network.mockRejectedValueOnce(new Error("down"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stream.next()).toContain("heartbeat");
    mocks.suspended.mockResolvedValueOnce(new Set(["a"]));
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await stream.rest()).at(-1)).toContain("Session no longer valid");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("don't wait for a check that takes long: no second one beside it", async () => {
    await openFor({});
    mocks.sessions.mockImplementationOnce(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(mocks.sessions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(32_000); // given up after two minutes
    expect(mocks.sessions).toHaveBeenCalledTimes(2);
  });

  it("come back spread over 2 to 15 seconds when the connection drops", async () => {
    const waits = new Set<number>();
    for (let i = 0; i < 20; i++) {
      await open();
      const wait = Number(/^retry: (\d+)\n\n$/.exec(opening)?.[1]);
      expect(wait).toBeGreaterThanOrEqual(2_000);
      expect(wait).toBeLessThanOrEqual(15_000);
      waits.add(wait);
      await reader!.cancel();
    }
    expect(waits.size).toBeGreaterThan(5);
  });

  it("are ten for one person: the eleventh pauses the oldest, and nobody else's", async () => {
    const other = await openFor({ id: "other" });
    const visitor = await openFor({ id: "busy", isImpersonating: true, impersonatedBy: "admin" });
    const streams = [];
    for (let i = 0; i < 10; i++) streams.push(await openFor({ id: "busy", sessionId: `s${i}` }));
    streams.push(await openFor({ id: "busy", sessionId: "s10" }));
    const [last] = (await streams[0].rest()).slice(-1);
    // `paused` is what the page understands (live-stream.ts); a browser with an older page comes back much later.
    const wait = Number(/^retry: (\d+)\nevent: paused\ndata: \{\}\n\n$/.exec(last)?.[1]);
    expect(wait).toBeGreaterThanOrEqual(10 * 60_000);
    expect(wait).toBeLessThanOrEqual(20 * 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    for (const stream of [other, visitor, ...streams.slice(1)]) expect(await stream.next()).toContain("heartbeat");
    expect(mocks.sessions.mock.calls[0][0]).toHaveLength(11); // the other person's and the visitor's session is the same one
  });

  it("make room when one is closed", async () => {
    const first = await openFor({ id: "busy" });
    const streams = [];
    for (let i = 0; i < 9; i++) streams.push(await openFor({ id: "busy" }));
    await others.at(-1)!.cancel();
    await openFor({ id: "busy" });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await first.next()).toContain("heartbeat");
  });
});
