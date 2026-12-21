import { NextResponse } from "next/server";
import { serverError, unauthorized, forbidden } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { SendIntentError, type SendIntentAccepted, type SendIntentCode } from "@/lib/server/comm-send-intent";

// Communications P2 WP-J: one response mapping for the send-intent routes. Bodies carry stable codes
// (`errorCode`) and a plain message; per-recipient refusals are index + code only (never an address).
const MESSAGES: Partial<Record<SendIntentCode, string>> = {
  FEATURE_DISABLED: "Email through Unnatify isn't turned on for this workspace.",
  TRIAL_EXPIRED: "The Email through Unnatify trial for this workspace has ended.",
  COMMUNICATIONS_PAUSED: "Sending is paused for all workspaces right now. Try again later.",
  FORBIDDEN: "You can't send this email.",
  DOMAIN_UNVERIFIED: "The sender's domain isn't verified for sending right now.",
  SENDER_REQUIRED: "Choose a sender.",
  CONFIGURATION_SET_NOT_READY: "Sending for this workspace isn't ready yet.",
  SUPPRESSED: "This address can't receive email from this workspace.",
  DO_NOT_EMAIL: "This person is marked Do not Email.",
  DUPLICATE_RECIPIENT: "This address is already in the list; it gets the email once.",
  MESSAGE_TOO_LARGE: "This email is too large to send once filled in (about 1.5 MB at most). Shorten the content or remove some images and links.",
  CONSENT_REQUIRED: "This person hasn't agreed to receive this kind of email.",
  OPTED_OUT: "This person opted out of this kind of email.",
  INSUFFICIENT_CREDITS: "Not enough email credits.",
  QUOTA_EXCEEDED: "This month's included emails are used up.",
  POSTPAID_CAP_REACHED: "The workspace's postpaid limit is reached.",
  PRICE_NOT_CONFIGURED: "Sending isn't available for this workspace yet.",
  ATTACHMENTS_DISABLED: "Attachments can't be sent yet.",
  APPROVAL_REQUIRED: "This template must be approved before it is sent.",
  TEMPLATE_VARIABLE_INVALID: "A field in this email can't be filled in for this recipient.",
  SNAPSHOT_STORAGE_FAILED: "The email couldn't be stored. Try again.",
};

export function sendIntentAccepted(result: SendIntentAccepted) {
  return NextResponse.json(
    { status: "ACCEPTED", entryPoint: result.entryPoint, messages: result.messages, refused: result.refused },
    { status: 202, headers: { "Cache-Control": "no-store" } },
  );
}

export function sendIntentErrorResponse(error: unknown, fallback: string) {
  const headers = { "Cache-Control": "no-store" };
  if (error instanceof SendIntentError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: MESSAGES[error.code] ?? "This email can't be sent.", ...(error.refused?.length ? { refused: error.refused } : {}) },
      { status: error.status, headers },
    );
  }
  if (error instanceof SyntaxError) return NextResponse.json({ code: "USER_MESSAGE", errorCode: "INVALID_REQUEST", message: "Request body must be valid JSON" }, { status: 400, headers });
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError(fallback, error);
}

/** Per-user send rate limit (the API path has the API key's own limit). */
export async function sendIntentRateLimit(key: string, limit: number) {
  const result = await checkRateLimit({ key, limit, windowSeconds: 60 });
  if (!result.allowed) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: "RATE_LIMITED", message: "Too many emails at once. Try again in a minute." },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(result.resetSeconds ?? 60) } });
  }
  return null;
}
