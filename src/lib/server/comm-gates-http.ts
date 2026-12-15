import { logEvent } from "@/lib/server/logger";
import { noStore } from "@/lib/server/platform-comm-console-http";
import { PASSWORD_CHANGE_REQUIRED, PasswordChangeRequiredError } from "@/lib/server/password-change-required";
import { RateLimitExceededError } from "@/lib/server/rate-limit";
import { CommGateError } from "@/lib/server/comm-gates";

// Communications P2 WP-A: one error mapping for the gate routes. Codes only (the screens hold the
// texts), plus the dependency explanation, which names modules only. Unknown failures are logged as
// an operation, an error class and a SQLSTATE, never a message (it could quote a row value).
export function gateErrorResponse(error: unknown, operation: string) {
  if (error instanceof CommGateError) {
    return noStore({ code: error.code, ...(error.code === "MODULE_DEPENDENCY" && error.explanation ? { message: error.explanation } : {}) }, error.status);
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return noStore({ code: "UNAUTHORIZED" }, 401);
  if (error instanceof Error && error.message === "FORBIDDEN") return noStore({ code: "FORBIDDEN" }, 403);
  if (error instanceof Error && error.message === "TENANT_CONTEXT_REQUIRED") return noStore({ code: "TENANT_CONTEXT_REQUIRED" }, 400);
  if (error instanceof RateLimitExceededError) return noStore({ code: "RATE_LIMITED" }, 429, { "Retry-After": String(error.retryAfterSeconds) });
  if (error instanceof PasswordChangeRequiredError) return noStore({ code: PASSWORD_CHANGE_REQUIRED }, 403);
  const sqlState = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code).slice(0, 16) : null;
  logEvent("error", "comm_gates_failed", {
    operation,
    errorClass: error instanceof Error ? error.name.slice(0, 64) : typeof error,
    ...(sqlState ? { sqlState } : {}),
  });
  return noStore({ code: "INTERNAL_ERROR" }, 500);
}
