import { NextResponse } from "next/server";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { DOMAIN_ERROR_MESSAGES, DOMAIN_ERROR_STATUS, DomainServiceError } from "@/lib/server/comm-domains";

// P2 domain setup: one error mapping for the domain routes. The body carries the stable code
// (`errorCode`) and a plain message the wizard shows as it is (code USER_MESSAGE, src/lib/api.ts).
// Messages never name another workspace.
export function domainErrorResponse(error: unknown, fallback: string) {
  if (error instanceof DomainServiceError) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (error.retryAfterSeconds) headers["Retry-After"] = String(error.retryAfterSeconds);
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: DOMAIN_ERROR_MESSAGES[error.code], ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}) },
      { status: DOMAIN_ERROR_STATUS[error.code], headers },
    );
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError(fallback, error);
}

export function noStore(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
