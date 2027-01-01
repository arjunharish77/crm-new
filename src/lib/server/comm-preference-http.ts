import { NextResponse } from "next/server";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { logEvent } from "@/lib/server/logger";
import { checkRateLimit, connectionFromRequest } from "@/lib/server/rate-limit";
import { sha256Hex } from "@comm/contracts/recipient-hash";
import { decodePreferenceToken } from "@/lib/server/comm-preference-token";
import { PREFERENCE_ERROR_MESSAGES, PREFERENCE_ERROR_STATUS, PreferenceServiceError } from "@/lib/server/comm-preferences";

// Communications P2 WP-H: shared helpers for the preference routes. Admin errors carry the stable
// code and a plain message (code USER_MESSAGE, src/lib/api.ts). Public routes log only a fixed code
// and the error's class/SQL state, never the token, an address or a database message (which can
// quote values).

export function preferenceErrorResponse(error: unknown, fallback: string) {
  if (error instanceof PreferenceServiceError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: PREFERENCE_ERROR_MESSAGES[error.code] },
      { status: PREFERENCE_ERROR_STATUS[error.code], headers: { "Cache-Control": "no-store" } },
    );
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError(fallback, error);
}

export function noStoreJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** A log line for a failed public preference request: fixed message, no token, no address. */
export function logPublicPreferenceFailure(msg: string, error: unknown) {
  const pgCode = (error as { code?: unknown; cause?: { error?: { code?: unknown } } })?.cause?.error?.code ?? (error as { code?: unknown })?.code;
  logEvent("error", msg, { errorClass: error instanceof Error ? error.name : typeof error, sqlState: typeof pgCode === "string" ? pgCode : null });
}

/**
 * Public preference limits: per client IP (generous: mail providers post one-click from shared
 * servers) and per token (tight). The token is keyed by a hash prefix, never stored in clear; one we
 * never made has no counter of its own (ATK-04).
 */
export async function publicPreferenceLimit(request: Request, token: string, kind: "page" | "form" | "oneclick") {
  const limits = { page: [120, 30], form: [60, 10], oneclick: [600, 10] } as const;
  const [perIp, perToken] = limits[kind];
  const byIp = await checkRateLimit({ key: `comm-pref:${kind}:ip:${connectionFromRequest(request)}`, limit: perIp, windowSeconds: 60 });
  if (!byIp.allowed || decodePreferenceToken(token).status === "invalid") return byIp;
  return checkRateLimit({ key: `comm-pref:${kind}:tok:${sha256Hex(token).slice(0, 32)}`, limit: perToken, windowSeconds: 60 });
}
