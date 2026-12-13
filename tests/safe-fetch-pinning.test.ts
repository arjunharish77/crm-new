import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// DNS rebinding: resolve once, check every address, connect only to a checked one. No external
// network: the "public" address is never dialled.
const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ default: { lookup: dnsMocks.lookup } }));
// Records the options of every undici Agent the helper builds, and still builds the real one.
const agentOptions = vi.hoisted(() => [] as any[]);
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return { ...actual, Agent: vi.fn(function (options: any) { agentOptions.push(options); return new actual.Agent(options); }) };
});

import { createPinnedAgent, pinnedLookup, safeOutboundFetch } from "@/lib/server/safe-fetch";
import type { SafeDestination } from "@/lib/server/outbound-request-guard";

type LookupAnswer = { error: NodeJS.ErrnoException | null; address: unknown; family?: number };
const ask = (lookup: ReturnType<typeof pinnedLookup>, hostname: string, options: any) =>
  new Promise<LookupAnswer>((resolve) => lookup(hostname, options, (error: any, address: any, family?: number) => resolve({ error, address, family })));

describe("DNS rebinding: public at check time, private at connect time", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    dnsMocks.lookup.mockReset()
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]) // what the guard sees
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]); // what a second lookup would get
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("connects only to the address that was checked, never to the rebound one", async () => {
    const dialled: unknown[] = [];
    // Stands in for undici's connect step: ask the request's dispatcher where to connect.
    fetchMock.mockImplementationOnce(async (url: string, init: any) => {
      expect(init.dispatcher).toBeDefined();
      const lookup = agentOptions.at(-1)?.connect?.lookup;
      expect(typeof lookup).toBe("function");
      const answer = await ask(lookup, new URL(url).hostname, { all: true });
      dialled.push(answer.address);
      return new Response("ok");
    });
    await safeOutboundFetch("http://rebind.example/hook", { method: "POST", body: "{}" });
    expect(dialled).toEqual([[{ address: "93.184.216.34", family: 4 }]]);
    expect(JSON.stringify(dialled)).not.toContain("127.0.0.1");
    expect(dnsMocks.lookup).toHaveBeenCalledTimes(1); // resolved once, by the guard
  });

  it("refuses a destination whose single answer already mixes in a private address", async () => {
    dnsMocks.lookup.mockReset().mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }]);
    await expect(safeOutboundFetch("http://rebind.example/hook")).rejects.toThrow("This destination is not allowed");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pinnedLookup", () => {
  const destination: SafeDestination = {
    url: new URL("https://api.partner.example/"),
    hostname: "api.partner.example",
    addresses: [{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }],
  };
  beforeEach(() => dnsMocks.lookup.mockReset().mockResolvedValue([{ address: "127.0.0.1", family: 4 }]));

  it("answers every call shape with checked addresses only, without DNS", async () => {
    const lookup = pinnedLookup(destination);
    expect((await ask(lookup, "api.partner.example", { all: true })).address).toEqual(destination.addresses);
    expect(await ask(lookup, "api.partner.example", { family: 4 })).toMatchObject({ error: null, address: "93.184.216.34", family: 4 });
    expect(await ask(lookup, "api.partner.example", { family: 6 })).toMatchObject({ error: null, address: "2606:2800:220:1::1", family: 6 });
    expect(await ask(lookup, "API.Partner.example", 0)).toMatchObject({ error: null, address: "93.184.216.34" });
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it("refuses any other host name", async () => {
    const answer = await ask(pinnedLookup(destination), "internal.example", { all: true });
    expect(answer.error?.code).toBe("ENOTFOUND");
  });
});

describe("the pinned agent with the real fetch (local socket only)", () => {
  let server: http.Server;
  let port: number;
  const seen: Array<{ host?: string; url?: string }> = [];
  beforeAll(async () => {
    server = http.createServer((request, response) => {
      seen.push({ host: request.headers.host, url: request.url });
      response.end("pinned");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => dnsMocks.lookup.mockReset());

  // The guard would refuse 127.0.0.1; here the "checked" address is set by hand so the test
  // needs no outside network. What it proves: Node's fetch uses the dispatcher's lookup, the
  // Host header is the URL's host name, and an unchecked host name never connects.
  const local = (hostname: string): SafeDestination => ({ url: new URL(`http://${hostname}/`), hostname, addresses: [{ address: "127.0.0.1", family: 4 }] });

  it("connects to the pinned address and keeps the URL's host name in the Host header", async () => {
    const agent = createPinnedAgent(local("pinned.test"));
    try {
      const response = await fetch(`http://pinned.test:${port}/hello`, { dispatcher: agent } as any);
      expect(await response.text()).toBe("pinned");
      expect(seen.at(-1)).toEqual({ host: `pinned.test:${port}`, url: "/hello" });
      expect(dnsMocks.lookup).not.toHaveBeenCalled();
    } finally {
      await agent.close();
    }
  });

  it("won't connect for a host name it wasn't pinned to", async () => {
    const agent = createPinnedAgent(local("pinned.test"));
    const before = seen.length;
    try {
      const error = await fetch(`http://other.test:${port}/`, { dispatcher: agent } as any).catch((caught) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(error.cause?.code).toBe("ENOTFOUND");
      expect(seen.length).toBe(before);
    } finally {
      await agent.close();
    }
  });
});
