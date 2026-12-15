import { logEvent } from "@/lib/server/logger";
import { noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";
import { PASSWORD_CHANGE_REQUIRED, PasswordChangeRequiredError } from "@/lib/server/password-change-required";
import { RateLimitExceededError } from "@/lib/server/rate-limit";
import {
  EmailRoutingError,
  changeEmailRoutingForPlatform,
  getEmailRoutingDetailForPlatform,
  listEmailRoutingForPlatform,
} from "@/lib/server/comm-email-routing";

// Communications P2 WP-N, Super Admin: each workspace's email route (Q14).
// GET                 every workspace's route (missing row = LEGACY).
// GET ?tenantId=...   one workspace: route, readiness (blockers and warnings) and canary health.
// PUT { tenantId, action: START_CANARY | UPDATE_CANARY | MOVE_TO_SES | ROLLBACK, reason, confirmation
//       (= the action), expectedVersion, canary?: { percent, userIds, sources }, marketingPurposeKey? }:
//       audited in PlatformAuditLog in the same transaction. Codes only in error bodies.
function errorResponse(error: unknown, operation: string) {
  if (error instanceof EmailRoutingError) return noStore({ code: error.code, ...error.details }, error.status);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return noStore({ code: "UNAUTHORIZED" }, 401);
  if (error instanceof Error && error.message === "FORBIDDEN") return noStore({ code: "FORBIDDEN" }, 403);
  if (error instanceof RateLimitExceededError) return noStore({ code: "RATE_LIMITED" }, 429, { "Retry-After": String(error.retryAfterSeconds) });
  if (error instanceof PasswordChangeRequiredError) return noStore({ code: PASSWORD_CHANGE_REQUIRED }, 403);
  const sqlState = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code).slice(0, 16) : null;
  logEvent("error", "comm_email_routing_failed", { operation, errorClass: error instanceof Error ? error.name.slice(0, 64) : typeof error, ...(sqlState ? { sqlState } : {}) });
  return noStore({ code: "INTERNAL_ERROR" }, 500);
}

export async function GET(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request);
    const tenantId = new URL(request.url).searchParams.get("tenantId");
    return noStore(tenantId ? await getEmailRoutingDetailForPlatform(admin, tenantId) : await listEmailRoutingForPlatform());
  } catch (error) {
    return errorResponse(error, "routing_read");
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    return noStore(await changeEmailRoutingForPlatform(admin, await readJsonBody(request), requestContext(request)));
  } catch (error) {
    return errorResponse(error, "routing_change");
  }
}
