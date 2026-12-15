import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { logEvent } from "@/lib/server/logger";
import { PASSWORD_CHANGE_REQUIRED, PasswordChangeRequiredError } from "@/lib/server/password-change-required";
import { PlatformCommConsoleError, type ConsoleRequestContext } from "@/lib/server/platform-comm-console";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { checkRateLimit, RateLimitExceededError } from "@/lib/server/rate-limit";

// Communications P1-4.7: shared plumbing for /api/platform-admin/communications/{route-control,
// canary,messages,quarantine,suppressions}. Super Admin only, no-store, error codes only (no
// messages, no field values, never an address), and unknown failures logged as a code and an
// error class/SQLSTATE only: a database error's text can quote a row value (an address).

/** Per-admin ceiling on console writes, on top of the general per-user limit in requireCurrentUser. */
export const CONSOLE_WRITE_LIMIT = { limit: 30, windowSeconds: 600 } as const;
const MAX_BODY_BYTES = 16 * 1024;

export function noStore(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function code(status: number, value: string, headers: Record<string, string> = {}) {
  return noStore({ code: value }, status, headers);
}

/** requirePlatformAdmin (session, general rate limit) + saved active membership; writes add the console limit. */
export async function requireConsoleAdmin(request: Request, options: { write?: boolean } = {}) {
  const admin = await requirePlatformAdmin(request);
  await requireSavedPlatformAdmin(admin);
  if (options.write) {
    const limited = await checkRateLimit({ key: `platform-comm-console:${admin.id}`, ...CONSOLE_WRITE_LIMIT });
    if (!limited.allowed) throw new RateLimitExceededError(limited.resetSeconds);
  }
  return admin;
}

export function requestContext(request: Request): ConsoleRequestContext {
  return { requestId: request.headers.get("x-request-id"), sourceIp: clientIpFromHeaders(request.headers) };
}

/** JSON body or null (bad JSON, wrong type, too large). Callers validate with zod. */
export async function readJsonBody(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function consoleErrorResponse(error: unknown, operation: string) {
  if (error instanceof PlatformCommConsoleError) return code(error.status, error.code);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return code(401, "UNAUTHORIZED");
  if (error instanceof Error && error.message === "FORBIDDEN") return code(403, "FORBIDDEN");
  if (error instanceof RateLimitExceededError) return code(429, "RATE_LIMITED", { "Retry-After": String(error.retryAfterSeconds) });
  if (error instanceof PasswordChangeRequiredError) return code(403, PASSWORD_CHANGE_REQUIRED);
  const sqlState = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code).slice(0, 16) : null;
  logEvent("error", "platform_comm_console_failed", {
    operation,
    errorClass: error instanceof Error ? error.name.slice(0, 64) : typeof error,
    ...(sqlState ? { sqlState } : {}),
  });
  return code(500, "INTERNAL_ERROR");
}
