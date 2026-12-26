import { readAtMost } from "@/lib/server/mcp/http";
import { NextResponse } from "next/server";
import { MCP_MODULE_KEY } from "@/lib/module-availability";
import { requireInternalUser, requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { McpSettingsError } from "@/lib/server/mcp/settings";
import { assertModuleEnabled } from "@/lib/server/module-entitlements";
import { checkRateLimit, RateLimitExceededError } from "@/lib/server/rate-limit";
import { assertNotImpersonating } from "@/lib/server/sessions";

// What every AI apps settings address (/api/settings/ai-apps) checks, in one place so none is looser than
// the others. Requests from other sites are stopped earlier, in src/proxy.ts.

const MAX_BODY_BYTES = 64 * 1024;

export const answer = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * A workspace admin of a workspace that has the module. A Super Admin gets no way around the module check.
 * `write`: also refused while acting as someone, since the change would carry that person's name.
 */
export async function requireMcpAdmin(request: Request, options: { write?: boolean } = {}) {
  const user = await requireTenantAdmin(request);
  if (!user.tenantId || user.isPartner) throw new Error("FORBIDDEN");
  await assertModuleEnabled(user.tenantId, MCP_MODULE_KEY);
  if (options.write) {
    assertNotImpersonating(user, "AI_app_settings");
    await limitWrites(user.id);
  }
  return user as typeof user & { tenantId: string };
}

/**
 * The person themselves, for My account › AI apps. Null: this account can't use AI apps at all (P4: not
 * while a Super Admin acts as them, and not a Super Admin's own account).
 */
export async function readMcpPerson(request: Request) {
  const user = await requireInternalUser(request);
  if (!user.tenantId || user.isImpersonating || user.isPlatformAdmin || (user as { platformAdminMfaPending?: boolean }).platformAdminMfaPending) return null;
  return user as typeof user & { tenantId: string };
}

export async function limitWrites(userId: string) {
  const limited = await checkRateLimit({ key: `mcp-settings-write:${userId}`, limit: 60, windowSeconds: 600 });
  if (!limited.allowed) throw new RateLimitExceededError(limited.resetSeconds);
}

/** The JSON object sent, or null. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await readAtMost(request, MAX_BODY_BYTES);
    if (text === null) return null;
    const body = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

export function mcpSettingsFailure(error: unknown, what: string) {
  if (error instanceof McpSettingsError) return userMessage(error.message, 400);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof Error && error.message === "MCP_CONNECTION_NOT_FOUND") return userMessage("This connection is already closed.", 404);
  return serverError(what, error);
}
