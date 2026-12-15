import { NextResponse } from "next/server";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { CreditLedgerError } from "@/lib/communication-credits/rules";
import { CREDIT_ERROR_MESSAGES, CREDIT_ERROR_STATUS } from "@/lib/server/comm-credit-admin";

// Communications P2 WP-I: one error mapping for the credit routes. The body carries the stable code
// (`errorCode`) and a plain message the screens show as they are (code USER_MESSAGE, src/lib/api.ts).
export function creditErrorResponse(error: unknown, fallback: string) {
  if (error instanceof CreditLedgerError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: CREDIT_ERROR_MESSAGES[error.code] ?? "The request couldn't be completed." },
      { status: CREDIT_ERROR_STATUS[error.code] ?? 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError(fallback, error);
}

export function creditJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function creditRequestContext(request: Request) {
  return { requestId: request.headers.get("x-request-id"), sourceIp: clientIpFromHeaders(request.headers) };
}
