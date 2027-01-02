import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const signIn = async (userId: string | null) => (await import("@/lib/session-cache-registry")).setSessionCacheScope({ tenantId: "t1", userId });

describe("answers that came with another request", () => {
  let asked: string[];
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    asked = [];
    const kept = new Map<string, string>();
    const localStorage = { get length() { return kept.size; }, key: (i: number) => [...kept.keys()][i] ?? null, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
    vi.stubGlobal("window", { location: { pathname: "/dashboard", origin: "http://x" }, localStorage });
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url); return new Response(JSON.stringify({ from: "server" }), { status: 200, headers: { "Content-Type": "application/json" } }); }));
    await signIn("u1");
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const load = async () => ({ ...(await import("@/lib/api")), ...(await import("@/lib/handed-answers")) });

  it("gives the answer once, also to parts that ask at the same moment, and then asks the server", async () => {
    const { apiFetch, handOver } = await load();
    handOver(["/a"], Promise.resolve({ "/a": { status: 200, body: { from: "page" } } }));
    expect(await Promise.all([apiFetch("/a"), apiFetch("/a")])).toEqual([{ from: "page" }, { from: "page" }]);
    expect(asked).toEqual([]);
    expect(await apiFetch("/a")).toEqual({ from: "server" });
    expect(asked).toEqual(["/api/a"]);
  });

  it("waits for an answer that is still on its way, also for a caller that can cancel", async () => {
    const { apiFetch, handOver } = await load();
    let arrive!: (answers: any) => void;
    handOver(["/a", "/b"], new Promise((resolve) => { arrive = resolve; }));
    const a = apiFetch("/a"), cancelled = new AbortController();
    const b = apiFetch("/b", { signal: cancelled.signal }).catch((error) => error.name);
    cancelled.abort();
    arrive({ "/a": { status: 200, body: 1 }, "/b": { status: 200, body: 2 } });
    expect(await a).toBe(1);
    expect(await b).toBe("AbortError");
    expect(asked).toEqual([]);
  });

  it("asks the server itself when the part was left out or the whole request failed", async () => {
    const { apiFetch, handOver } = await load();
    handOver(["/a"], Promise.resolve({}));
    expect(await apiFetch("/a")).toEqual({ from: "server" });
    handOver(["/b"], Promise.reject(new Error("no network")));
    expect(await apiFetch("/b")).toEqual({ from: "server" });
  });

  it("a refusal is the same error as from the address itself", async () => {
    const { apiFetch, handOver } = await load();
    handOver(["/a"], Promise.resolve({ "/a": { status: 403, body: { code: "MODULE_DISABLED", message: "Cases are off" } } }));
    await expect(apiFetch("/a")).rejects.toMatchObject({ status: 403, message: "Cases are off" });
    expect(asked).toEqual([]);
  });

  it("is never given after a save, after ten seconds, or to another person", async () => {
    const { apiFetch, handOver } = await load();
    const page = () => handOver(["/a"], Promise.resolve({ "/a": { status: 200, body: { from: "page" } } }));
    page();
    await apiFetch("/notes/1", { method: "PATCH", body: "{}" });
    expect(await apiFetch("/a")).toEqual({ from: "server" });
    page();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await apiFetch("/a")).toEqual({ from: "server" });
    page();
    await signIn("u2");
    expect(await apiFetch("/a")).toEqual({ from: "server" });
  });

  it("isn't given when the person changes while it is on its way", async () => {
    const { apiFetch, handOver } = await load();
    let arrive!: (answers: any) => void;
    handOver(["/a"], new Promise((resolve) => { arrive = resolve; }));
    const a = apiFetch("/a");
    await signIn("u2");
    arrive({ "/a": { status: 200, body: { from: "page" } } });
    expect(await a).toEqual({ from: "server" });
  });
});
