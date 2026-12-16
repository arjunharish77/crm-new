import { NextResponse } from "next/server";
import { ManualEmailError, MANUAL_EMAIL_ERROR_MESSAGES } from "@/lib/server/manual-email";
import { SendIntentError, type SendIntentCode } from "@/lib/server/comm-send-intent";
import { sendIntentErrorResponse } from "@/lib/server/comm-send-intent-http";

// Record email composer (piece 2): one response mapping for /api/communications/compose/email*.
// Bodies carry a stable code (`errorCode`) and a plain message (code USER_MESSAGE, so the client shows it).
const NO_STORE = { "Cache-Control": "no-store" };

// Send-intent refusals a composer user meets most, in the composer's words (others: comm-send-intent-http.ts).
const COMPOSER_INTENT_MESSAGES: Partial<Record<SendIntentCode, string>> = {
  SENDER_NOT_FOUND: "That sender isn't available. Choose another one.",
  SENDER_INACTIVE: "That sender is turned off. Choose another one.",
  SENDER_NOT_PERMITTED: "You aren't allowed to send from that sender.",
  SENDER_NOT_OWNER: "You can only send from your own personal sender.",
  SENDER_CATEGORY_NOT_ALLOWED: "That sender can't send this kind of email.",
  TEMPLATE_NOT_FOUND: "Template not found.",
  TEMPLATE_NOT_SENDABLE: "This template can't be sent right now.",
  TEMPLATE_PURPOSE_MISMATCH: "This template can't be used for a one-to-one email.",
  RECORD_NOT_FOUND: "Record not found.",
  RECIPIENT_RECORD_MISMATCH: "The record's email address changed. Reload the page and try again.",
  RECIPIENT_INVALID: "The record's email address isn't valid.",
  PURPOSE_INACTIVE: "Business emails are turned off for this person.",
};

export function manualEmailJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export function manualEmailErrorResponse(error: unknown, fallback: string) {
  if (error instanceof ManualEmailError) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: MANUAL_EMAIL_ERROR_MESSAGES[error.code] }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof SendIntentError && COMPOSER_INTENT_MESSAGES[error.code]) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: COMPOSER_INTENT_MESSAGES[error.code] }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof Error && error.message === "TENANT_CONTEXT_REQUIRED") {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: "TENANT_CONTEXT_REQUIRED", message: "Open a workspace first." }, { status: 400, headers: NO_STORE });
  }
  if (error instanceof Error && (error.message === "TEMPLATE_REQUIRES_COMMUNICATIONS_PATH" || error.message === "COMMUNICATION_BODY_REQUIRED")) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.message, message: "This email can't be sent from this workspace." }, { status: 409, headers: NO_STORE });
  }
  // SendIntentError (other codes), invalid JSON, UNAUTHORIZED / FORBIDDEN, and server errors.
  return sendIntentErrorResponse(error, fallback);
}

/** ?entityType=LEAD&entityId=... (and optionally templateId) from a GET request. */
export function composerQuery(request: Request): Record<string, string> {
  const params = new URL(request.url).searchParams;
  const out: Record<string, string> = {};
  for (const key of ["entityType", "entityId", "templateId"]) {
    const value = params.get(key);
    if (value !== null) out[key] = key === "entityType" ? value.toUpperCase() : value;
  }
  return out;
}
