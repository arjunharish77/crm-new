import { NextResponse } from "next/server";
import { senderErrorResponse } from "@/lib/server/comm-sender-http";
import { ROUTING_ERROR_MESSAGES, RoutingServiceError } from "@/lib/server/comm-routing-rules";

// Communications P3 WP-3J: error mapping for the routing-rule routes. Routing errors carry their stable
// code (`errorCode`) and a plain message; WP-A gate, sender and auth errors go through the WP-G mapping.
export function routingErrorResponse(error: unknown, fallback: string) {
  if (error instanceof RoutingServiceError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: ROUTING_ERROR_MESSAGES[error.code], ...(error.detail ? { detail: error.detail } : {}) },
      { status: error.status, headers: { "Cache-Control": "no-store" } },
    );
  }
  return senderErrorResponse(error, fallback);
}
