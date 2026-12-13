import { beforeEach, describe, expect, it, vi } from "vitest";

const safeFetch = vi.hoisted(() => ({ safeOutboundFetch: vi.fn() }));
vi.mock("@/lib/server/safe-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/safe-fetch")>()),
  safeOutboundFetch: safeFetch.safeOutboundFetch,
}));

import { webhookDeliveryMode, webhookMethod } from "@/lib/automation-webhook-step";
import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { OutboundTimeoutError } from "@/lib/server/safe-fetch";
import { AUTOMATION_WEBHOOK_TIMEOUT_MS, automationWebhookRequest, callAutomationWebhook } from "@/lib/server/automation-webhook";

const answer = (status: number) => ({ status, ok: status >= 200 && status < 300, headers: new Headers(), text: "", truncated: false });
const payload = { entityType: "LEAD", entityId: "lead-1", record: { email: "a@b.in" } };

describe("automation webhook call", () => {
  beforeEach(() => safeFetch.safeOutboundFetch.mockReset());

  it("POSTs the record as JSON through safeOutboundFetch, capped at 10 s, with an idempotency header", async () => {
    safeFetch.safeOutboundFetch.mockResolvedValueOnce(answer(200));
    const attempt = await callAutomationWebhook(automationWebhookRequest({ url: " https://hooks.example.com/in ", method: "post" }, payload, "run-1:w"));
    expect(attempt).toMatchObject({ ok: true, status: 200, code: null });
    const [url, init, options] = safeFetch.safeOutboundFetch.mock.calls[0];
    expect(url).toBe("https://hooks.example.com/in");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "x-webhook-id": "run-1:w", "x-webhook-event": "AUTOMATION_WEBHOOK", "content-type": "application/json" });
    expect(JSON.parse(init.body)).toEqual(payload);
    expect(options).toMatchObject({ timeoutMs: 10_000 });
    expect(AUTOMATION_WEBHOOK_TIMEOUT_MS).toBe(10_000);
  });

  it("a GET sends no body and no content type (GET webhook steps always failed before)", async () => {
    safeFetch.safeOutboundFetch.mockResolvedValueOnce(answer(204));
    const attempt = await callAutomationWebhook(automationWebhookRequest({ url: "https://hooks.example.com/ping", method: "GET" }, payload, "run-1:w"));
    expect(attempt.ok).toBe(true);
    const [, init] = safeFetch.safeOutboundFetch.mock.calls[0];
    expect(init.body).toBeUndefined();
    expect(init.headers["content-type"]).toBeUndefined();
  });

  it.each([[500], [404], [302]])("an HTTP %s answer is a failed attempt (a redirect is never followed)", async (status) => {
    safeFetch.safeOutboundFetch.mockResolvedValueOnce(answer(status));
    const attempt = await callAutomationWebhook(automationWebhookRequest({ url: "https://hooks.example.com/in" }, payload, "id"));
    expect(attempt).toMatchObject({ ok: false, status, code: `AUTOMATION_WEBHOOK_HTTP_${status}` });
  });

  it("a refused address, a timeout and a network failure each get their own code, and nothing throws", async () => {
    safeFetch.safeOutboundFetch
      .mockRejectedValueOnce(new UnsafeDestinationError("This destination is not allowed"))
      .mockRejectedValueOnce(new OutboundTimeoutError(10_000))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    const request = automationWebhookRequest({ url: "http://169.254.169.254/latest/meta-data/" }, payload, "id");
    expect((await callAutomationWebhook(request)).code).toBe("AUTOMATION_WEBHOOK_UNSAFE_URL");
    expect((await callAutomationWebhook(request)).code).toBe("AUTOMATION_WEBHOOK_TIMEOUT");
    expect((await callAutomationWebhook(request)).code).toBe("AUTOMATION_WEBHOOK_FAILED");
  });

  it("a step saved before the setting existed waits for the response; unknown methods are POST", () => {
    expect(webhookDeliveryMode({})).toBe("wait");
    expect(webhookDeliveryMode({ deliveryMode: "background" })).toBe("background");
    expect(webhookDeliveryMode({ deliveryMode: "later" })).toBe("wait");
    expect(webhookMethod({})).toBe("POST");
    expect(webhookMethod({ method: "get" })).toBe("GET");
    expect(webhookMethod({ method: "DELETE" })).toBe("POST");
  });
});
