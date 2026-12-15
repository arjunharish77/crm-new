import { NextResponse } from "next/server";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { CommGateError } from "@/lib/server/comm-gates";
import { SENDER_ERROR_MESSAGES, SenderServiceError } from "@/lib/server/comm-senders";

// Communications P2 WP-G: one error mapping for the sender routes. The body carries the stable code
// (`errorCode`) and a plain message the screens show as they are (code USER_MESSAGE, src/lib/api.ts).
// WP-A gate refusals keep their own codes (FEATURE_DISABLED, TRIAL_EXPIRED, FORBIDDEN ...).
const GATE_MESSAGES: Record<string, string> = {
  FEATURE_DISABLED: "Email through Unnatify isn't turned on for this workspace. Ask Unnatify support.",
  TRIAL_EXPIRED: "The Email through Unnatify trial for this workspace has ended.",
  TENANT_INACTIVE: "This workspace isn't active.",
  FORBIDDEN: "Only workspace admins can manage email senders.",
  COMMUNICATIONS_PAUSED: "Sending is paused for all workspaces right now.",
  ACTION_UNAVAILABLE: "This isn't available yet.",
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
};

export function senderErrorResponse(error: unknown, fallback: string) {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (error instanceof SenderServiceError) {
    if (error.retryAfterSeconds) headers["Retry-After"] = String(error.retryAfterSeconds);
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: SENDER_ERROR_MESSAGES[error.code], ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}) },
      { status: error.status, headers },
    );
  }
  if (error instanceof CommGateError) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: GATE_MESSAGES[error.code] ?? "This action isn't allowed." }, { status: error.status, headers });
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError(fallback, error);
}

export function noStore(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
