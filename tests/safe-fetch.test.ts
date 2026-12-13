import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "undici";

// The one helper for calling an address a workspace configured -- SSRF guard first, connection
// pinned to the checked address, redirects never followed, one timeout, capped response.
const guard = vi.hoisted(() => ({ resolveSafeOutboundDestination: vi.fn() }));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: guard.resolveSafeOutboundDestination,
}));

import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { OutboundTimeoutError, safeOutboundFetch } from "@/lib/server/safe-fetch";

const fetchMock = vi.fn();
const publicDestination = async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] });

beforeEach(() => {
  guard.resolveSafeOutboundDestination.mockReset().mockImplementation(publicDestination);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("safeOutboundFetch", () => {
  it("checks the address first and never calls a refused one", async () => {
    guard.resolveSafeOutboundDestination.mockRejectedValueOnce(new UnsafeDestinationError("This destination is not allowed"));
    await expect(safeOutboundFetch("http://169.254.169.254/latest/meta-data/")).rejects.toBeInstanceOf(UnsafeDestinationError);
    expect(guard.resolveSafeOutboundDestination).toHaveBeenCalledWith("http://169.254.169.254/latest/meta-data/");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes method, headers and body through, with redirect manual, a timeout signal and a pinned dispatcher", async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"id":"42"}', { status: 201 }));
    const result = await safeOutboundFetch("https://erp.example.com/leads", { method: "POST", headers: { "X-API-Key": "k" }, body: "{}" });
    expect(result).toMatchObject({ status: 201, ok: true, text: '{"id":"42"}', truncated: false });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://erp.example.com/leads");
    expect(init).toMatchObject({ method: "POST", headers: { "X-API-Key": "k" }, body: "{}", redirect: "manual" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.dispatcher).toBeInstanceOf(Agent);
  });

  it("does not follow a redirect -- the 3xx comes back as a failed answer", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:6379/" } }));
    const result = await safeOutboundFetch("https://hooks.example.com/in", { method: "POST" });
    expect(result).toMatchObject({ status: 302, ok: false });
    expect(result.headers.get("location")).toBe("http://127.0.0.1:6379/");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores a caller's attempt to switch redirects back on or bring its own dispatcher", async () => {
    fetchMock.mockResolvedValueOnce(new Response("ok"));
    const own = new Agent();
    await safeOutboundFetch("https://hooks.example.com/in", { redirect: "follow", dispatcher: own } as any);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
    expect(fetchMock.mock.calls[0][1].dispatcher).not.toBe(own);
    await own.close();
  });

  it("reads at most maxResponseBytes and stops the download", async () => {
    const cancel = vi.fn();
    const chunk = new TextEncoder().encode("x".repeat(400));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 10) controller.enqueue(chunk);
        else controller.close();
      },
      cancel,
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));
    const result = await safeOutboundFetch("https://big.example.com/", {}, { maxResponseBytes: 1000 });
    expect(result.text).toHaveLength(1000);
    expect(result.truncated).toBe(true);
    expect(cancel).toHaveBeenCalled();
  });

  it("returns the whole body when it fits", async () => {
    fetchMock.mockResolvedValueOnce(new Response("small"));
    expect(await safeOutboundFetch("https://small.example.com/", {}, { maxResponseBytes: 1000 })).toMatchObject({ text: "small", truncated: false });
  });

  it("turns the timeout into OutboundTimeoutError", async () => {
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    }));
    const error = await safeOutboundFetch("https://slow.example.com/", {}, { timeoutMs: 20 }).catch((caught) => caught);
    expect(error).toBeInstanceOf(OutboundTimeoutError);
    expect(error.message).toBe("The request timed out after 1 s");
  });

  it("counts DNS resolution against the timeout", async () => {
    guard.resolveSafeOutboundDestination.mockImplementationOnce(() => new Promise(() => undefined));
    const error = await safeOutboundFetch("https://hung-dns.example.com/", {}, { timeoutMs: 20 }).catch((caught) => caught);
    expect(error).toBeInstanceOf(OutboundTimeoutError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes other network errors through unchanged", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(safeOutboundFetch("https://down.example.com/")).rejects.toThrow("fetch failed");
  });
});
