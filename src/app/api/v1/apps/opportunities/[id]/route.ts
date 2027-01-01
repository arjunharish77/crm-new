import { NextResponse } from "next/server";
import { MarketplaceAppAuthenticationError, authenticateMarketplaceAppRequest, buildAppScopedActor, hasAppPermission } from "@/lib/server/marketplace-inbound";
import { getLeadOrOpportunityForConflictCheck, applyModuleUpdate, loadSyncContext, applyFieldMapping, resolveUpdateConflict } from "@/lib/server/marketplace-sync";
import { badRequest, forbidden, marketplaceAppAuthErrorResponse, serverError } from "@/lib/server/http";
import { addNewOptions } from "@/lib/server/new-options";
import { API_RECORD_BODY_BYTES, readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// See /api/v1/apps/leads/[id] for the same reasoning -- the missing update endpoint that gives
// "sync direction: APP_TO_CRM" and "conflict resolution" something real to apply to.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const rawBody = await readAtMost(request, API_RECORD_BODY_BYTES);
    if (rawBody === null) return tooLargeResponse();
    const auth = await authenticateMarketplaceAppRequest(request);
    if (!hasAppPermission(auth.permissions, "opportunities", "write")) return forbidden("This app does not have permission to update opportunities");
    const body = rawBody ? JSON.parse(rawBody) : {};
    // New values of its dropdowns may become options (lib/server/new-options.ts).
    const user = { ...(await buildAppScopedActor(auth)), newOptions: [] };

    const current = await getLeadOrOpportunityForConflictCheck(user, "opportunities", id);
    if (!current) return badRequest("Opportunity not found");

    const { config, mappings } = await loadSyncContext(auth.installId, "opportunities");
    const { expectedUpdatedAt, ...incoming } = body;
    const conflict = resolveUpdateConflict(config?.conflictResolution ?? "CRM_WINS", (current as any).updatedAt, expectedUpdatedAt);
    if (!conflict.allowed) return NextResponse.json({ message: conflict.reason, current }, { status: 409 });

    const translated = mappings.length ? applyFieldMapping(incoming, mappings, "toCrm") : incoming;
    const updated = await applyModuleUpdate(user, "opportunities", id, translated);
    await addNewOptions(user);
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof MarketplaceAppAuthenticationError) return marketplaceAppAuthErrorResponse(error.reason);
    if (error instanceof SyntaxError) return badRequest("Request body must be valid JSON");
    return serverError("Failed to update opportunity", error);
  }
}
