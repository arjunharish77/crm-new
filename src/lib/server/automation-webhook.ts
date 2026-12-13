import { webhookMethod, type AutomationWebhookMethod } from "@/lib/automation-webhook-step";
import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { OutboundTimeoutError, safeOutboundFetch } from "@/lib/server/safe-fetch";

// The one way an automation webhook step calls its URL.
//  - safeOutboundFetch: SSRF guard right before the call, redirects never followed (a 3xx is a
//    failed attempt), one timeout, capped response (the answer's body is never stored).
//  - 10 s per call. A "wait" call holds up its run, but never a database transaction (the run
//    commits before the call; see runAutomationInSegments).
//  - Anything but a 2xx answer is a failed attempt. Never throws: the result says what happened.
//  - x-webhook-id lets the receiver drop a repeat. It stays the same when the same step is
//    retried: run/queue id + step id.
export const AUTOMATION_WEBHOOK_TIMEOUT_MS = 10_000;

export type AutomationWebhookRequest = { url: string; method: AutomationWebhookMethod; body: string | null; deliveryId: string };
export type AutomationWebhookAttempt = { ok: boolean; status: number | null; code: string | null; at: string; durationMs: number };

export function automationWebhookRequest(nodeData: Record<string, unknown>, payload: Record<string, unknown>, deliveryId: string): AutomationWebhookRequest {
  const method = webhookMethod(nodeData);
  return { url: String(nodeData.url ?? "").trim(), method, body: method === "GET" ? null : JSON.stringify(payload), deliveryId };
}

// The headers a step's call carries; the sample in the builder is made with this too.
export function automationWebhookHeaders(request: Pick<AutomationWebhookRequest, "body" | "deliveryId">): Record<string, string> {
  const headers: Record<string, string> = { "x-webhook-id": request.deliveryId, "x-webhook-event": "AUTOMATION_WEBHOOK" };
  if (request.body !== null) headers["content-type"] = "application/json";
  return headers;
}

export async function callAutomationWebhook(request: AutomationWebhookRequest, timeoutMs = AUTOMATION_WEBHOOK_TIMEOUT_MS): Promise<AutomationWebhookAttempt> {
  const started = Date.now();
  const finish = (ok: boolean, status: number | null, code: string | null): AutomationWebhookAttempt => ({
    ok, status, code, at: new Date(started).toISOString(), durationMs: Date.now() - started,
  });
  const headers = automationWebhookHeaders(request);
  try {
    const response = await safeOutboundFetch(
      request.url,
      { method: request.method, headers, body: request.body ?? undefined },
      { timeoutMs, maxResponseBytes: 4096 },
    );
    if (response.status >= 200 && response.status < 300) return finish(true, response.status, null);
    return finish(false, response.status, `AUTOMATION_WEBHOOK_HTTP_${response.status}`);
  } catch (error) {
    if (error instanceof UnsafeDestinationError) return finish(false, null, "AUTOMATION_WEBHOOK_UNSAFE_URL");
    if (error instanceof OutboundTimeoutError) return finish(false, null, "AUTOMATION_WEBHOOK_TIMEOUT");
    return finish(false, null, "AUTOMATION_WEBHOOK_FAILED");
  }
}
