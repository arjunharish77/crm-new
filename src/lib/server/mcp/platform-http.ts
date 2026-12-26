import { McpAppError } from "@/lib/mcp/app-editor";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { serverError, userMessage } from "@/lib/server/http";
import { McpPlatformError, type McpPlatformContext } from "@/lib/server/mcp/platform";
import { answer, readJsonObject } from "@/lib/server/mcp/settings-http";
import { PASSWORD_CHANGE_REQUIRED, PasswordChangeRequiredError } from "@/lib/server/password-change-required";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { checkRateLimit, RateLimitExceededError } from "@/lib/server/rate-limit";
import { assertNotImpersonating } from "@/lib/server/sessions";

// Shared by /api/platform-admin/ai-apps/*: Super Admin only, checked before the body is read, with the saved
// membership read again and a limit of its own for changes (like the job queues and email controls).

export async function requireMcpPlatformAdmin(request: Request, options: { write?: boolean } = {}) {
  const admin = await requirePlatformAdmin(request);
  assertNotImpersonating(admin, "AI_app_settings");
  await requireSavedPlatformAdmin(admin);
  if (options.write) {
    const limited = await checkRateLimit({ key: `platform-mcp:${admin.id}`, limit: 30, windowSeconds: 600 });
    if (!limited.allowed) throw new RateLimitExceededError(limited.resetSeconds);
  }
  return admin;
}

function failure(error: unknown, what: string) {
  if (error instanceof McpPlatformError) return userMessage(error.message, error.status);
  if (error instanceof McpAppError) return userMessage(error.message, 400);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return answer({ message: "Unauthorized" }, 401);
  if (error instanceof Error && error.message === "FORBIDDEN") return answer({ message: "Forbidden" }, 403);
  if (error instanceof PasswordChangeRequiredError) return answer({ code: PASSWORD_CHANGE_REQUIRED }, 403);
  return serverError(what, error);
}

export async function platformRead(request: Request, run: () => Promise<unknown>) {
  try {
    await requireMcpPlatformAdmin(request);
    return answer(await run());
  } catch (error) {
    return failure(error, "Failed to load the AI apps");
  }
}

export async function platformWrite(request: Request, run: (admin: { id: string }, body: unknown, context: McpPlatformContext) => Promise<unknown>) {
  try {
    const admin = await requireMcpPlatformAdmin(request, { write: true });
    const body = await readJsonObject(request);
    return answer(await run(admin, body, { requestId: request.headers.get("x-request-id"), sourceIp: clientIpFromHeaders(request.headers) }) ?? { saved: true });
  } catch (error) {
    return failure(error, "Failed to change the AI apps");
  }
}
