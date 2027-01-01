import { apiLeadCreate, validIdempotencyKey } from "@/lib/server/create-records";
import { NextResponse } from "next/server";
import { leadListQuery } from "@/lib/server/api-list-query";
import { buildApiKeyWriteActor, ApiKeyAuthenticationError, runApiKeyRequest, hasApiKeyPermission } from "@/lib/server/api-keys";
import { listLeadsForTenant } from "@/lib/server/crm";
import { hashIdempotentRequestBody, LEAD_CREATE_IDEMPOTENCY_SOURCE } from "@/lib/repositories/leads-postgres";
import { captureAnswer, captureStatus, leadBody } from "@/lib/server/capture/answer";
import { runCapture } from "@/lib/server/capture/capture";
import { apiKeyAuthErrorResponse, badRequest, conflict, forbidden, serverError } from "@/lib/server/http";
import { API_RECORD_BODY_BYTES, readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { apiKeyFlagAccess } from "@/lib/contact-flag-intake";
import { prepareApiFlagIntake } from "@/lib/server/contact-flag-intake";

// First real endpoint in this app's new developer-facing API surface (see the "API management
// console" checklist item) -- authenticated exclusively via API key (no session/JWT fallback,
// since this namespace exists specifically for a tenant's own external systems/scripts, not
// the CRM's own frontend), permission-scoped per key, rate-limited, IP-allowlisted, and
// last-used-tracked all through the single runApiKeyRequest entry point. Reuses
// listLeadsForTenant/createLeadForTenant unchanged -- passing a pseudo-user with no `role`
// gives the key ALL-tenant record-scope by default (matching how a server-to-server credential
// should behave), with the actual permission gate enforced separately below via the key's own
// scoped `permissions`, not by inheriting anything from a real Role.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    return await runApiKeyRequest(request, { method: "GET", path: url.pathname, rawBody: "" }, async ({ apiKey, tenantId }) => {
      if (!hasApiKeyPermission(apiKey.permissions, "leads", "read")) {
        return forbidden("This API key does not have permission to read leads");
      }
      const asked = await leadListQuery(tenantId, url.searchParams);
      if ("refused" in asked) return badRequest(asked.refused);
      const result = await listLeadsForTenant({ id: apiKey.id, tenantId }, asked.page, asked.limit, null, asked.options);
      return NextResponse.json(result);
    });
  } catch (error) {
    if (error instanceof ApiKeyAuthenticationError) return apiKeyAuthErrorResponse(error.reason);
    return serverError("Failed to list leads", error);
  }
}

export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const rawBody = await readAtMost(request, API_RECORD_BODY_BYTES);
    if (rawBody === null) return tooLargeResponse();
    return await runApiKeyRequest(request, { method: "POST", path: url.pathname, rawBody }, async ({ apiKey, tenantId }) => {
      if (!hasApiKeyPermission(apiKey.permissions, "leads", "create")) {
        return forbidden("This API key does not have permission to create leads");
      }
      const body = rawBody ? JSON.parse(rawBody) : {};
      if (!body?.name || typeof body.name !== "string" || !body.name.trim()) return badRequest("name is required");
      // WP08 (F13): external API callers are the classic case for retry-on-timeout, so an
      // Idempotency-Key here (standard REST convention) lets a retried POST return the original
      // lead instead of creating a duplicate.
      const idempotencyKey = request.headers.get("idempotency-key");
      if (!validIdempotencyKey(idempotencyKey)) return badRequest("Invalid Idempotency-Key (maximum 200 printable characters)");
      const parsed = apiLeadCreate.safeParse(body);
      if (!parsed.success) return badRequest(parsed.error.issues[0].message);
      // New values of its dropdowns may become options (lib/server/new-options.ts).
      const actor = { ...(await buildApiKeyWriteActor(apiKey,tenantId)), newOptions: [] };
      // P3 WP-3M: the key's own scope decides whether it may set the do-not-contact flags (apiKeyFlagAccess).
      const flags = prepareApiFlagIntake(parsed.data, apiKeyFlagAccess(apiKey.permissions), { source: "USER", actor: { kind: "USER", userId: actor.id }, sourceRef: `api-key:${apiKey.id}` });
      if (!flags.ok) return badRequest(flags.message);
      // Somebody who is a lead already is updated by the workspace's capture rules (docs/crm/LEAD_SOURCES_PLAN.md).
      const mayRead = hasApiKeyPermission(apiKey.permissions, "leads", "read");
      const { answer } = await runCapture({
        actor, origin: { way: "API" }, lead: { values: parsed.data, ...(flags.intake ? { contactFlags: flags.intake } : {}) },
        ...(idempotencyKey ? { once: { source: LEAD_CREATE_IDEMPOTENCY_SOURCE, key: idempotencyKey, hash: hashIdempotentRequestBody(parsed.data) } } : {}),
        answer: ({ lead, settings }) => {
          const contactFlagResults = flags.results();
          return leadBody(lead!, settings, { connection: `API:${apiKey.id}`, mayRead, extra: contactFlagResults ? { contactFlagResults } : null });
        },
      });
      return NextResponse.json(captureAnswer(answer), { status: captureStatus(answer) });
    });
  } catch (error) {
    if (error instanceof Error && error.message === "LEAD_STATUS_UNKNOWN") {
      return badRequest("Unknown lead status. Use one of the workspace's lead statuses (key or label).");
    }
    if (error instanceof ApiKeyAuthenticationError) return apiKeyAuthErrorResponse(error.reason);
    if (error instanceof SyntaxError) return badRequest("Request body must be valid JSON");
    if (error instanceof Error && error.message === "IDEMPOTENCY_KEY_CONFLICT") {
      return conflict("This Idempotency-Key was already used with a different request body");
    }
    return serverError("Failed to create lead", error);
  }
}
