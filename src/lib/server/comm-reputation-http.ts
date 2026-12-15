import { logEvent } from "@/lib/server/logger";
import { noStore } from "@/lib/server/platform-comm-console-http";
import { PASSWORD_CHANGE_REQUIRED, PasswordChangeRequiredError } from "@/lib/server/password-change-required";
import { RateLimitExceededError } from "@/lib/server/rate-limit";
import { ReputationError } from "@/lib/server/comm-reputation";

// Communications P3 WP-3K: one error mapping for the Super Admin reputation routes. Codes only (the
// screen holds the texts) plus the settings validation sub-code. Unknown failures are logged as an
// operation, an error class and a SQLSTATE, never a message (it could quote a row value).
export function reputationErrorResponse(error: unknown, operation: string) {
  if (error instanceof ReputationError) return noStore({ code: error.code, ...(error.detail ? { detail: error.detail } : {}) }, error.status);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return noStore({ code: "UNAUTHORIZED" }, 401);
  if (error instanceof Error && error.message === "FORBIDDEN") return noStore({ code: "FORBIDDEN" }, 403);
  if (error instanceof RateLimitExceededError) return noStore({ code: "RATE_LIMITED" }, 429, { "Retry-After": String(error.retryAfterSeconds) });
  if (error instanceof PasswordChangeRequiredError) return noStore({ code: PASSWORD_CHANGE_REQUIRED }, 403);
  const sqlState = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code).slice(0, 16) : null;
  logEvent("error", "comm_reputation_route_failed", {
    operation,
    errorClass: error instanceof Error ? error.name.slice(0, 64) : typeof error,
    ...(sqlState ? { sqlState } : {}),
  });
  return noStore({ code: "INTERNAL_ERROR" }, 500);
}
