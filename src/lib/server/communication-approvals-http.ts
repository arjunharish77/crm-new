import { NextResponse } from "next/server";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { APPROVAL_POLICY_ERROR_MESSAGES, ApprovalPolicyError } from "@/lib/server/communication-approvals";

// Communications P3 WP-3H: one error mapping for /api/communications/approval-policies/**. Bodies carry the
// stable code (`errorCode`) and a plain message (code USER_MESSAGE). Every answer is no-store. Unknown
// failures go through serverError (operation + error class only, never the body).
const NO_STORE = { "Cache-Control": "no-store" };

function withNoStore(response: Response) {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export function approvalPolicyErrorResponse(error: unknown, fallback: string) {
  if (error instanceof ApprovalPolicyError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: APPROVAL_POLICY_ERROR_MESSAGES[error.code], ...(error.details?.errors ? { errors: error.details.errors } : {}), ...(error.details?.field ? { field: error.details.field } : {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return withNoStore(unauthorized());
  if (error instanceof Error && error.message === "FORBIDDEN") return withNoStore(forbidden());
  return withNoStore(serverError(fallback, error));
}

export function approvalPolicyJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}
