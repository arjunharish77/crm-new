import { beforeEach, describe, expect, it, vi } from "vitest";

const recordProviderWebhookForConfig = vi.fn();
const checkRateLimit = vi.fn();
vi.mock("@/lib/server/communications", () => ({ recordProviderWebhookForConfig }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit }));

const params = (configId = "provider-1", token = "t".repeat(64)) => ({ params: Promise.resolve({ configId, token }) });

describe("POST /api/communications/webhooks/provider/[configId]/[token]", () => {
  beforeEach(() => {
    recordProviderWebhookForConfig.mockReset().mockResolvedValue({ ok: true, eventId: "event-1", duplicate: false });
    checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 1, resetSeconds: 60 });
  });

  it("passes the JSON body, connector id and token through and answers 200 without echoing the event", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    const response = await POST(new Request("https://crm.example.com/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "delivered", messageId: "m1" }) }), params());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, duplicate: false });
    expect(recordProviderWebhookForConfig).toHaveBeenCalledWith({ providerConfigId: "provider-1", token: "t".repeat(64), payload: { status: "delivered", messageId: "m1" }, signed: { form: new URLSearchParams(), search: "", headers: expect.any(Headers) } });
  });

  it("accepts form-encoded callbacks (Twilio-style)", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    await POST(new Request("https://crm.example.com/x", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "MessageSid=SM1&MessageStatus=delivered" }), params());
    expect(recordProviderWebhookForConfig.mock.calls[0][0].payload).toEqual({ MessageSid: "SM1", MessageStatus: "delivered" });
  });

  it.each(["NOT_FOUND", "INVALID_TOKEN", "INACTIVE"])("answers a plain 404 for %s", async (reason) => {
    recordProviderWebhookForConfig.mockResolvedValueOnce({ ok: false, reason });
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    const response = await POST(new Request("https://crm.example.com/x", { method: "POST", body: "{}" }), params());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "Not found" });
  });

  it("refuses a body over 64 KB and bad JSON before touching the database", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    expect((await POST(new Request("https://crm.example.com/x", { method: "POST", body: "x".repeat(70_000) }), params())).status).toBe(413);
    expect((await POST(new Request("https://crm.example.com/x", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" }), params())).status).toBe(400);
    expect(recordProviderWebhookForConfig).not.toHaveBeenCalled();
  });
});

describe("the retired global-secret webhook", () => {
  it("answers 410 Gone whatever secret is sent", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/[channel]/route");
    const response = await POST();
    expect(response.status).toBe(410);
  });

  it("rate-limits per connector before doing any work", async () => {
    checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 30 });
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    const response = await POST(new Request("https://crm.example.com/x", { method: "POST", body: "{}" }), params("provider-9"));
    expect(response.status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith(expect.objectContaining({ key: expect.stringContaining("provider-9") }));
    expect(recordProviderWebhookForConfig).not.toHaveBeenCalled();
  });

  it("stops reading a chunked body once it passes 64 KB", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) return controller.close();
        controller.enqueue(new Uint8Array(16 * 1024));
      },
    });
    const response = await POST(new Request("https://crm.example.com/x", { method: "POST", body: stream, duplex: "half" } as RequestInit), params());
    expect(response.status).toBe(413);
    expect(pulled).toBeLessThan(20);
    expect(recordProviderWebhookForConfig).not.toHaveBeenCalled();
  });

  it("refuses on a declared content-length over 64 KB without reading", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    const response = await POST(new Request("https://crm.example.com/x", { method: "POST", headers: { "content-length": "999999" }, body: "{}" }), params());
    expect(response.status).toBe(413);
  });
});
