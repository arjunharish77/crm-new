import { NextResponse } from "next/server";
import { MarketplaceAppAuthenticationError, authenticateMarketplaceAppRequest, buildAppScopedActor, hasAppPermission } from "@/lib/server/marketplace-inbound";
import { listOpportunitiesForTenant } from "@/lib/server/crm";
import { queryOne } from "@/lib/db/query";
import { captureAnswer, captureStatus, opportunityBody } from "@/lib/server/capture/answer";
import { runCapture } from "@/lib/server/capture/capture";
import { filterVisibleLeadIds } from "@/lib/repositories/leads-postgres";
import { getOpportunityForCapture } from "@/lib/repositories/opportunities-postgres";
import { prepareIncomingPayload } from "@/lib/server/marketplace-sync";
import { badRequest, forbidden, marketplaceAppAuthErrorResponse, serverError } from "@/lib/server/http";
import { API_RECORD_BODY_BYTES, readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// The marketplace-app counterpart to /api/v1/opportunities -- see /api/v1/apps/leads for why
// this is a separate route rather than a dual-credential-type fallback on the ApiKey routes.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const auth = await authenticateMarketplaceAppRequest(request);
    if (!hasAppPermission(auth.permissions, "opportunities", "read")) {
      return forbidden("This app does not have permission to read opportunities");
    }
    const limit = Number(url.searchParams.get("limit") ?? "25");
    const result = await listOpportunitiesForTenant(await buildAppScopedActor(auth), limit);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof MarketplaceAppAuthenticationError) return marketplaceAppAuthErrorResponse(error.reason);
    return serverError("Failed to list opportunities", error);
  }
}

export async function POST(request: Request) {
  try {
    const rawBody = await readAtMost(request, API_RECORD_BODY_BYTES);
    if (rawBody === null) return tooLargeResponse();
    const auth = await authenticateMarketplaceAppRequest(request);
    if (!hasAppPermission(auth.permissions, "opportunities", "write")) {
      return forbidden("This app does not have permission to create opportunities");
    }
    const rawParsed = rawBody ? JSON.parse(rawBody) : {};
    const body = await prepareIncomingPayload(auth.installId, "opportunities", rawParsed);
    if (!body?.title || typeof body.title !== "string" || !body.title.trim()) return badRequest("title is required");
    // New values of its dropdowns may become options (lib/server/new-options.ts).
    const actor = { ...(await buildAppScopedActor(auth)), newOptions: [] }, leadId = String(body.leadId ?? "");
    if (!leadId || !(await filterVisibleLeadIds(actor as never, [leadId])).has(leadId)) throw new Error("INVALID_OPPORTUNITY_REFERENCE");
    // The owner the app or its settings name, when that is somebody who works here.
    const owner = body.ownerId ? await queryOne<{ id: string }>(`select id from "User" where id = $1 and "tenantId" = $2 and status = 'ACTIVE' and "deletedAt" is null`, [String(body.ownerId), auth.tenantId]) : null;
    const { answer } = await runCapture({
      actor, origin: { way: "APP" }, ownerId: owner?.id ?? null, opportunity: { leadId, typeId: String(body.opportunityTypeId ?? ""), values: body },
      canOpenOpportunity: async (id, tx) => !!(await getOpportunityForCapture(actor as never, id, tx)),
      answer: ({ opportunity, settings }) => opportunityBody(opportunity!, settings, { connection: `APP:${auth.appId}`, mayRead: hasAppPermission(auth.permissions, "opportunities", "read") }),
    });
    return NextResponse.json(captureAnswer(answer), { status: captureStatus(answer) });
  } catch (error) {
    if (error instanceof MarketplaceAppAuthenticationError) return marketplaceAppAuthErrorResponse(error.reason);
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) return badRequest("Opportunities are not enabled for this workspace");
    if (error instanceof SyntaxError) return badRequest("Request body must be valid JSON");
    return serverError("Failed to create opportunity", error);
  }
}
