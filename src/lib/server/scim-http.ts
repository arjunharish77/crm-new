import { redactForLog } from "@/lib/log-redaction";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { NextResponse } from "next/server";
import { runApiKeyRequest, buildApiKeyWriteActor, hasApiKeyPermission, ApiKeyAuthenticationError } from "@/lib/server/api-keys";
import { apiKeyAuthErrorResponse } from "@/lib/server/http";
import { ScimError } from "@/lib/server/scim";
import { readAtMost } from "@/lib/server/read-at-most";

const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

export function scimJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "content-type": "application/scim+json" } });
}

function scimErrorBody(status: number, detail: string, scimType?: string) {
  return { schemas: [SCIM_ERROR_SCHEMA], status: String(status), detail, ...(scimType ? { scimType } : {}) };
}

// Every SCIM route funnels its try/catch through this so a ScimError, an
// ApiKeyAuthenticationError, and an unexpected exception all produce a spec-shaped SCIM error
// body (RFC 7644 §3.12) rather than this app's normal `{message}` JSON shape -- a real IdP's
// SCIM connector parses this specific schema for its own retry/alerting logic.
export function scimErrorResponse(error: unknown) {
  if (error instanceof ScimError) return scimJson(scimErrorBody(error.status, error.message, error.scimType), error.status);
  // Seat limit reached (Module 21): a clear SCIM 403, not an "Internal error".
  if (error instanceof Error && error.message.startsWith("USAGE_LIMIT_REACHED:")) {
    return scimJson(scimErrorBody(403, (error as Error & { explanation?: string }).explanation ?? "Usage limit reached"), 403);
  }
  if (error instanceof ApiKeyAuthenticationError) {
    const mapped = apiKeyAuthErrorResponse(error.reason);
    return scimJson(scimErrorBody(mapped.status, "Authentication failed"), mapped.status);
  }
  console.error("SCIM_UNHANDLED_ERROR", redactForLog(error));
  return scimJson(scimErrorBody(500, "Internal error"), 500);
}

// Bearer-token auth via the same ApiKey system /api/v1/* already uses, gated by a "users"
// module permission scope (read for GET, write for everything else) -- one fewer credential
// type for a tenant admin to hand an IdP, and the exact same rate-limit/IP-allowlist/
// expiry/revocation machinery every other API-key-authenticated route in this app already gets
// for free via authenticateApiKeyRequest.
/** The most a SCIM write may send (a group with a few thousand members fits). Read before the key is checked. */
export const SCIM_BODY_BYTES = 1024 * 1024;

export async function authenticateScim(request: Request, requiredAction: "read" | "write") {
  const url = new URL(request.url);
  const rawBody = requiredAction === "write" ? await readAtMost(request.clone(), SCIM_BODY_BYTES) : "";
  if (rawBody === null) throw new ScimError(413, "The request body is too large");
  return runApiKeyRequest(request, { method: request.method, path: url.pathname, rawBody }, async ({ apiKey, tenantId }) => {
    if (!hasApiKeyPermission(apiKey.permissions, "users", requiredAction)) {
      throw new ScimError(403, `This API key does not have ${requiredAction} permission on the users module`);
    }
    if (!tenantId) throw new ScimError(400, "This credential has no tenant context");
    // Reuse the existing v1 API write principal: AuditLog.userId is a real User FK, not
    // the API-key id. Keep the credential and SCIM source in metadata. Read-only sync
    // requests retain their existing behavior without requiring a write principal.
    const actor = requiredAction === "write" ? await buildApiKeyWriteActor(apiKey, tenantId) : undefined;
    return { tenantId, actorId: apiKey.id, writeActor: actor ? { ...actor, changeSource: { ...actor.changeSource, kind: "SCIM" as const } } : undefined };
  });
}

export async function runScimRequest<T>(request: Request, requiredAction: "read" | "write", work: (ctx: Awaited<ReturnType<typeof authenticateScim>>) => Promise<T>): Promise<T> {
  const ctx = await authenticateScim(request, requiredAction);
  return runWithTenantContext({ tenantId: ctx.tenantId, userId: null, roleId: null, requestId: getTenantContext()?.requestId }, () => work(ctx));
}

export function parseListParams(url: URL) {
  return {
    filter: url.searchParams.get("filter"),
    startIndex: url.searchParams.get("startIndex") ? Number(url.searchParams.get("startIndex")) : undefined,
    count: url.searchParams.get("count") ? Number(url.searchParams.get("count")) : undefined,
  };
}
