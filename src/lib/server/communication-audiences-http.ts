import { NextResponse } from "next/server";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { CommGateError } from "@/lib/server/comm-gates";
import { campaignErrorResponse } from "@/lib/server/communication-campaigns-http";
import { AUDIENCE_ERROR_MESSAGES, AudienceServiceError } from "@/lib/server/communication-audiences";

// Communications P3 WP-3D: one error mapping for the audience routes. Bodies carry the stable code
// (`errorCode`) and a plain message (code USER_MESSAGE). A field-permission refusal lists the field keys it
// refused (configuration names such as "leads.email", never record values). Gate refusals use WP-3A's
// mapping. Every answer is no-store; unknown failures go through serverError (never the body).
const NO_STORE = { "Cache-Control": "no-store" };

export function audienceErrorResponse(error: unknown, fallback: string) {
  if (error instanceof AudienceServiceError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: AUDIENCE_ERROR_MESSAGES[error.code], ...(error.details.fields ? { fields: error.details.fields } : {}), ...(error.details.field ? { field: error.details.field } : {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  if (error instanceof CommGateError) return campaignErrorResponse(error, fallback);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return withNoStore(unauthorized());
  if (error instanceof Error && error.message === "FORBIDDEN") return withNoStore(forbidden());
  return withNoStore(serverError(fallback, error));
}

function withNoStore(response: Response) {
  response.headers.set("Cache-Control", "no-store");
  return response;
}
