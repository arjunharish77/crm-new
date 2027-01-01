import { NextResponse } from "next/server";
import { recordProviderWebhookForConfig } from "@/lib/server/communications";
import { badRequest, serverError, tooManyRequests } from "@/lib/server/http";
import { webhookGate } from "@/lib/server/rate-limit-keys";

// A provider's delivery/reply callbacks for ONE connector. The token in the path is that
// connector's own secret (most SMS/WhatsApp providers can't add headers); the workspace and the
// record are worked out from the connector and our outbox row, never from the request. Every
// refusal is the same 404, so the endpoint doesn't confirm which connector ids exist.
const MAX_BODY_BYTES = 64 * 1024;

// A delivery receipt burst for one campaign is normal; this only stops a flood at one connector.
const RATE_LIMIT_PER_MINUTE = 600;

// Reads at most MAX_BODY_BYTES: null means the body is larger.
async function readBodyCapped(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseBody(raw: string, contentType: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  if (contentType.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(raw));
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ configId: string; token: string }> }) {
  try {
    const { configId, token } = await params;
    const gate = await webhookGate("provider-webhook", configId, request, { accepted: RATE_LIMIT_PER_MINUTE, refused: RATE_LIMIT_PER_MINUTE });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    const raw = await readBodyCapped(request);
    if (raw === null) return gate.refused(NextResponse.json({ message: "Payload too large" }, { status: 413 }));
    const contentType = request.headers.get("content-type") ?? "";
    const payload = parseBody(raw, contentType);
    if (!payload) return gate.refused(badRequest("Body must be a JSON object or a form"));
    const result = await recordProviderWebhookForConfig({ providerConfigId: configId, token, payload,
      signed: { form: new URLSearchParams(contentType.includes("application/x-www-form-urlencoded") ? raw : ""), search: new URL(request.url).search, headers: request.headers } });
    if (!result.ok) return gate.refused(NextResponse.json({ message: "Not found" }, { status: 404 }));
    await gate.accepted();
    if (result.connector) return new NextResponse(null, { status: 204 });
    return NextResponse.json({ ok: true, duplicate: result.duplicate });
  } catch (error) {
    return serverError("Failed to record communication webhook", error);
  }
}
