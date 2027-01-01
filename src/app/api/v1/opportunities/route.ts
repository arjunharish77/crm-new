import { apiOpportunityCreate, createApiRecords, validIdempotencyKey } from "@/lib/server/create-records";
import { NextResponse } from "next/server";
import { captureAnswer, captureStatus } from "@/lib/server/capture/answer";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { buildApiKeyWriteActor, ApiKeyAuthenticationError, runApiKeyRequest, hasApiKeyPermission } from "@/lib/server/api-keys";
import { opportunityListQuery } from "@/lib/server/api-list-query";
import { listOpportunitiesForTenantByType } from "@/lib/server/crm";
import { apiKeyAuthErrorResponse, badRequest, forbidden, serverError } from "@/lib/server/http";
import { API_RECORD_BODY_BYTES, readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// Second endpoint in the developer-facing API surface, alongside /api/v1/leads -- same
// API-key-only auth, permission-scoping, rate-limit, IP-allowlist, and last-used tracking via
// runApiKeyRequest, gated on the key's own "opportunities" permission scope rather
// than "leads" so the two modules are independently grantable.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    return await runApiKeyRequest(request, { method: "GET", path: url.pathname, rawBody: "" }, async ({ apiKey, tenantId }) => {
      await assertFeatureEnabled(tenantId, "opportunityEnabled");
      if (!hasApiKeyPermission(apiKey.permissions, "opportunities", "read")) {
        return forbidden("This API key does not have permission to read opportunities");
      }
      const asked = opportunityListQuery(url.searchParams);
      if ("refused" in asked) return badRequest(asked.refused);
      const result = await listOpportunitiesForTenantByType({ id: apiKey.id, tenantId }, asked.limit, null, null, asked.page, asked.options);
      return NextResponse.json(result);
    });
  } catch (error) {
    if (error instanceof ApiKeyAuthenticationError) return apiKeyAuthErrorResponse(error.reason);
    return serverError("Failed to list opportunities", error);
  }
}

export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const rawBody = await readAtMost(request, API_RECORD_BODY_BYTES);
    if (rawBody === null) return tooLargeResponse();
    return await runApiKeyRequest(request, { method: "POST", path: url.pathname, rawBody }, async ({ apiKey, tenantId }) => {
      if (!hasApiKeyPermission(apiKey.permissions, "opportunities", "create")) {
        return forbidden("This API key does not have permission to create opportunities");
      }
      await assertFeatureEnabled(tenantId, "opportunityEnabled");
      const body = rawBody ? JSON.parse(rawBody) : {};
      if (!body?.title || typeof body.title !== "string" || !body.title.trim()) return badRequest("title is required");
      const parsed = apiOpportunityCreate.safeParse(body);
      if (!parsed.success) return badRequest(parsed.error.issues[0].message);
      const key = request.headers.get("idempotency-key");
      if (!validIdempotencyKey(key)) return badRequest("Invalid Idempotency-Key (maximum 200 printable characters)");
      const opportunity = await createApiRecords({ ...(await buildApiKeyWriteActor(apiKey,tenantId)), newOptions: [] }, "opportunity", parsed.data, key, { mayRead: { opportunities: hasApiKeyPermission(apiKey.permissions, "opportunities", "read") } });
      return NextResponse.json(captureAnswer(opportunity), { status: captureStatus(opportunity) });
    });
  } catch (error) {
    if (error instanceof ApiKeyAuthenticationError) return apiKeyAuthErrorResponse(error.reason);
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) return badRequest("Opportunities are not enabled for this workspace");
    if (error instanceof SyntaxError) return badRequest("Request body must be valid JSON");
    return serverError("Failed to create opportunity", error);
  }
}
