import { createServer, type Server } from "node:http";
import { Agent, request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebShutdown, trackHttpServer } from "@/lib/server/web-shutdown";
import { closeLiveStreams, registerLiveStream, resetLiveStreamsForTests } from "@/lib/server/live-streams";

// BE-102 (January 2027 audit): on a restart the CRM ended its database pool and the process at once, while
// requests were still running. A real HTTP server stands in for Next's: Next closes the server on the same
// signal and calls process.exit once every request has been answered (next/dist/server/lib/start-server.js).
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: Server;
let agent: Agent;
let events: string[];
let poolEnded: boolean;
const exited = () => events.some((event) => event.startsWith("exit"));

function start(options: { waitMs?: number; endConnections?: () => Promise<void> } = {}) {
  const proc = { exit: ((code?: number) => { events.push(`exit ${code}`); }) as never };
  const shutdown = createWebShutdown({
    proc,
    waitMs: options.waitMs ?? 3_000,
    closeWaitMs: 200,
    closeIdleConnections: trackHttpServer().closeIdleConnections,
    endConnections: options.endConnections ?? (async () => { poolEnded = true; events.push("pool ended"); }),
    log: () => undefined,
  });
  // Next's listener runs first, then the CRM's.
  return (signal = "SIGTERM") => {
    server.close(() => (proc.exit as unknown as (code: number) => void)(143));
    shutdown(signal);
  };
}

function ask(path: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const sent = request({ port: (server.address() as AddressInfo).port, path, agent }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body }));
      response.on("error", reject);
    });
    sent.on("error", reject);
    sent.end();
  });
}

beforeEach(async () => {
  events = [];
  poolEnded = false;
  resetLiveStreamsForTests();
  agent = new Agent({ keepAlive: true });
  server = createServer(async (incoming, response) => {
    if (incoming.url === "/stream") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write("data: hello\n\n");
      registerLiveStream((retryMs) => { response.end(`retry: ${retryMs}\n\n`); });
      return;
    }
    await wait(Number(incoming.url!.slice(1)));
    // What a request does last: one more query.
    response.statusCode = poolEnded ? 500 : 200;
    response.end("done");
    events.push("answered");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(() => {
  vi.restoreAllMocks();
  agent.destroy();
  server.closeAllConnections();
  server.close();
});

describe("stopping the web process", () => {
  it("lets a running request finish with the database before the pool ends and the process exits", async () => {
    const stop = start();
    const running = ask("/400");
    await wait(50);
    stop();
    expect(await running).toEqual({ status: 200, body: "done" });
    await vi.waitFor(() => expect(exited()).toBe(true), { timeout: 2_000 });
    expect(events).toEqual(["answered", "pool ended", "exit 0"]);
  });

  it("doesn't wait for a kept-open connection that has nothing to do any more", async () => {
    const stop = start();
    const running = ask("/200");
    await wait(50);
    const at = Date.now();
    stop();
    await running;
    await vi.waitFor(() => expect(exited()).toBe(true), { timeout: 2_500 });
    // Node keeps such a connection for 5 seconds.
    expect(Date.now() - at).toBeLessThan(1_500);
  });

  it("closes the live streams first, each with its own time to come back, so they don't hold the wait", async () => {
    const stop = start();
    const streams = [ask("/stream"), ask("/stream"), ask("/stream")];
    await wait(100);
    const at = Date.now();
    stop();
    for (const { body } of await Promise.all(streams)) {
      const retry = Number(body.match(/retry: (\d+)\n\n$/)?.[1]);
      expect(retry).toBeGreaterThanOrEqual(2_000);
      expect(retry).toBeLessThanOrEqual(15_000);
    }
    await vi.waitFor(() => expect(exited()).toBe(true), { timeout: 2_500 });
    expect(Date.now() - at).toBeLessThan(1_500);
  });

  it("stops waiting at the limit, and only then", async () => {
    const stop = start({ waitMs: 300 });
    const running = ask("/5000").catch(() => undefined);
    await wait(50);
    stop();
    await wait(200);
    expect(events).toEqual([]);
    await vi.waitFor(() => expect(events).toEqual(["pool ended", "exit 0"]), { timeout: 1_000 });
    server.closeAllConnections();
    await running;
  });

  it.each([
    ["hangs", () => new Promise<void>(() => undefined)],
    ["fails", async () => { throw new Error("no database"); }],
  ])("exits even when closing the pool %s", async (_what, endConnections) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    start({ endConnections })();
    await vi.waitFor(() => expect(events).toEqual(["exit 0"]), { timeout: 1_000 });
  });

  it("a second signal changes nothing", async () => {
    const stop = start();
    const running = ask("/300");
    await wait(50);
    stop();
    stop("SIGINT");
    expect((await running).status).toBe(200);
    await vi.waitFor(() => expect(exited()).toBe(true), { timeout: 2_000 });
    expect(events.filter((event) => event.startsWith("exit"))).toHaveLength(1);
  });
});

describe("live streams", () => {
  it("closes a stream that opens while the process is stopping, and forgets one that ended by itself", () => {
    const ended = vi.fn();
    registerLiveStream(ended)();
    expect(closeLiveStreams()).toBe(0);
    expect(ended).not.toHaveBeenCalled();
    const late = vi.fn();
    registerLiveStream(late);
    expect(late).toHaveBeenCalledOnce();
  });

  it("one stream that can't be closed doesn't keep the others open", () => {
    const other = vi.fn();
    registerLiveStream(() => { throw new Error("already closed"); });
    registerLiveStream(other);
    expect(closeLiveStreams()).toBe(2);
    expect(other).toHaveBeenCalledOnce();
  });
});
