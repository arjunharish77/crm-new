import { afterEach, describe, expect, it, vi } from "vitest";
const safe = vi.hoisted(() => ({ safeOutboundFetch: vi.fn(async () => ({ status: 200, ok: true, headers: new Headers(), text: "ok", truncated: false })) }));
vi.mock("@/lib/server/safe-fetch", async (orig) => ({ ...(await orig<typeof import("@/lib/server/safe-fetch")>()), safeOutboundFetch: safe.safeOutboundFetch }));
import { sendTelephonyRequest, setTelephonyTransportForTests } from "@/lib/server/telephony-transport";

describe("telephony transport", () => {
  afterEach(() => { vi.unstubAllEnvs(); setTelephonyTransportForTests(null); });

  it("uses safeOutboundFetch by default", async () => {
    await sendTelephonyRequest("https://d.example.com/x", { method: "POST" }, { timeoutMs: 10_000 });
    expect(safe.safeOutboundFetch).toHaveBeenCalledWith("https://d.example.com/x", { method: "POST" }, { timeoutMs: 10_000 });
  });

  it("can be replaced in tests, and never in production", async () => {
    const fake = vi.fn(async () => ({ status: 201, ok: true, headers: new Headers(), text: "{}", truncated: false }));
    setTelephonyTransportForTests(fake);
    await sendTelephonyRequest("https://d.example.com/y", {}, {});
    expect(fake).toHaveBeenCalled();
    vi.stubEnv("NODE_ENV", "production");
    expect(() => setTelephonyTransportForTests(fake)).toThrow("TEST_TRANSPORT_FORBIDDEN");
  });
});
