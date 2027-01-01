import { NextResponse } from "next/server";
import { MarketplaceAppAuthenticationError, authenticateMarketplaceAppRequest, buildAppScopedActor, hasAppPermission } from "@/lib/server/marketplace-inbound";
import { listLeadsForTenant } from "@/lib/server/crm";
import { filterVisibleLeadIds, hashIdempotentRequestBody, LEAD_CREATE_IDEMPOTENCY_SOURCE } from "@/lib/repositories/leads-postgres";
import { captureAnswer, captureStatus, leadBody } from "@/lib/server/capture/answer";
import { runCapture } from "@/lib/server/capture/capture";
import { prepareIncomingPayload } from "@/lib/server/marketplace-sync";
import { badRequest, conflict, forbidden, marketplaceAppAuthErrorResponse, serverError } from "@/lib/server/http";
import { API_RECORD_BODY_BYTES, readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// The marketplace-app counterpart to /api/v1/leads -- same underlying repo functions, but
// authenticated against a MarketplaceApp's own id+secret and TenantAppPermissionGrant scopes
// instead of an ApiKey, keeping the two credential systems fully independent per the app's
// own install-approval lifecycle rather than retrofitting the ApiKey routes with a second
// credential type.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const auth = await authenticateMarketplaceAppRequest(request);
    if (!hasAppPermission(auth.permissions, "leads", "read")) {
      return forbidden("This app does not have permission to read leads");
    }
    const page = Number(url.searchParams.get("page") ?? "1");
    const limit = Number(url.searchParams.get("limit") ?? "25");
    const result = await listLeadsForTenant(await buildAppScopedActor(auth), page, limit);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof MarketplaceAppAuthenticationError) return marketplaceAppAuthErrorResponse(error.reason);
    return serverError("Failed to list leads", error);
  }
}

export async function POST(request: Request) {
  try {
    const rawBody = await readAtMost(request, API_RECORD_BODY_BYTES);
    if (rawBody === null) return tooLargeResponse();
    const auth = await authenticateMarketplaceAppRequest(request);
    if (!hasAppPermission(auth.permissions, "leads", "write")) {
      return forbidden("This app does not have permission to create leads");
    }
    const rawParsed = rawBody ? JSON.parse(rawBody) : {};
    // Field mapping (translate the app's own field names back to real CRM fields) and default
    // ownership (fill in an owner the app didn't specify) -- both opt-in via the install's own
    // sync settings, no-ops for an app that never configured them.
    const body = await prepareIncomingPayload(auth.installId, "leads", rawParsed);
    if (!body?.name || typeof body.name !== "string" || !body.name.trim()) return badRequest("name is required");
    const idempotencyKey = request.headers.get("idempotency-key");
    // New values of its dropdowns may become options (lib/server/new-options.ts).
    const actor = { ...(await buildAppScopedActor(auth)), newOptions: [] };
    // Somebody who is a lead already is updated by the workspace's capture rules; a lead outside the app's records is
    // left alone and its owner told (docs/crm/LEAD_SOURCES_PLAN.md).
    const { answer } = await runCapture({
      actor, origin: { way: "APP" }, lead: { values: body },
      canOpenLead: async (id, tx) => (await filterVisibleLeadIds(actor as never, [id], tx)).has(id),
      ...(idempotencyKey ? { once: { source: LEAD_CREATE_IDEMPOTENCY_SOURCE, key: idempotencyKey, hash: hashIdempotentRequestBody(body) } } : {}),
      answer: ({ lead, settings }) => leadBody(lead!, settings, { connection: `APP:${auth.appId}`, mayRead: hasAppPermission(auth.permissions, "leads", "read") }),
    });
    return NextResponse.json(captureAnswer(answer), { status: captureStatus(answer) });
  } catch (error) {
    if (error instanceof Error && error.message === "LEAD_STATUS_UNKNOWN") {
      return badRequest("Unknown lead status. Use one of the workspace's lead statuses (key or label).");
    }
    if (error instanceof MarketplaceAppAuthenticationError) return marketplaceAppAuthErrorResponse(error.reason);
    if (error instanceof SyntaxError) return badRequest("Request body must be valid JSON");
    if (error instanceof Error && error.message === "IDEMPOTENCY_KEY_CONFLICT") {
      return conflict("This Idempotency-Key was already used with a different request body");
    }
    return serverError("Failed to create lead", error);
  }
}
