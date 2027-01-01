import { NextResponse } from "next/server";
import { MarketplaceAppAuthenticationError, authenticateMarketplaceAppRequest, buildAppScopedActor, hasAppPermission } from "@/lib/server/marketplace-inbound";
import { leftOutWarnings } from "@/lib/capture/left-out";
import { updateLeadAsSent } from "@/lib/server/capture/sent-update";
import { getLeadOrOpportunityForConflictCheck, loadSyncContext, applyFieldMapping, resolveUpdateConflict } from "@/lib/server/marketplace-sync";
import { badRequest, forbidden, marketplaceAppAuthErrorResponse, serverError } from "@/lib/server/http";
import { addNewOptions } from "@/lib/server/new-options";
import { API_RECORD_BODY_BYTES, readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// New: apps could previously only ever CREATE leads via the inbound API, never update one that
// already exists. That's the missing piece "sync direction: APP_TO_CRM" and "conflict
// resolution" needed to mean anything real -- field mapping + conflict detection now apply
// here, not just on create.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const rawBody = await readAtMost(request, API_RECORD_BODY_BYTES);
    if (rawBody === null) return tooLargeResponse();
    const auth = await authenticateMarketplaceAppRequest(request);
    if (!hasAppPermission(auth.permissions, "leads", "write")) return forbidden("This app does not have permission to update leads");
    const body = rawBody ? JSON.parse(rawBody) : {};
    // New values of its dropdowns may become options (lib/server/new-options.ts).
    const user = { ...(await buildAppScopedActor(auth)), newOptions: [] };

    const current = await getLeadOrOpportunityForConflictCheck(user, "leads", id);
    if (!current) return badRequest("Lead not found");

    const { config, mappings } = await loadSyncContext(auth.installId, "leads");
    const { expectedUpdatedAt, ...incoming } = body;
    const conflict = resolveUpdateConflict(config?.conflictResolution ?? "CRM_WINS", (current as any).updatedAt, expectedUpdatedAt);
    if (!conflict.allowed) return NextResponse.json({ message: conflict.reason, current }, { status: 409 });

    const translated = mappings.length ? applyFieldMapping(incoming, mappings, "toCrm") : incoming;
    const { lead, left } = await updateLeadAsSent(user, "APP", id, current, translated);
    await addNewOptions(user);
    return NextResponse.json(lead && left.length ? { ...lead, warnings: leftOutWarnings(left) } : lead);
  } catch (error) {
    if (error instanceof MarketplaceAppAuthenticationError) return marketplaceAppAuthErrorResponse(error.reason);
    if (error instanceof SyntaxError) return badRequest("Request body must be valid JSON");
    return serverError("Failed to update lead", error);
  }
}
