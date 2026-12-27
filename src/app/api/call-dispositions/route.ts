import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { listCallDispositionsForTenant, logCallDispositionForTenant, DispositionInputError } from "@/lib/server/dispositions";
import { CAMPAIGN_MEMBER_MESSAGES } from "@/lib/server/call-campaigns";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const url = new URL(request.url);
    const dispositions = await listCallDispositionsForTenant(user, {
      leadId: url.searchParams.get("leadId"),
      opportunityId: url.searchParams.get("opportunityId"),
      callLogId: url.searchParams.get("callLogId"),
    });
    return NextResponse.json(dispositions);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch call dispositions", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const body = await request.json().catch(() => null);
    if (!body?.dispositionOutcomeId) return badRequest("dispositionOutcomeId is required");
    const created = await logCallDispositionForTenant(user, body);
    return NextResponse.json(created);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "DISPOSITION_OUTCOME_REQUIRED") return badRequest("dispositionOutcomeId is required");
    if (error instanceof Error && error.message === "DISPOSITION_OUTCOME_NOT_FOUND") return badRequest("Disposition outcome not found");
    if (error instanceof Error && error.message === "CALL_LOG_NOT_FOUND") return badRequest("Call not found");
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("You can't log an outcome for this call");
    if (error instanceof Error && error.message === "CALL_CAMPAIGN_MEMBER_FORBIDDEN") return userMessage(CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_FORBIDDEN, 403);
    if (error instanceof Error && error.message === "CALL_CAMPAIGN_MEMBER_NOT_FOUND") return userMessage(CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_NOT_FOUND, 404);
    if (error instanceof Error && error.message === "CALL_CAMPAIGN_MEMBER_OTHER_RECORD") return userMessage(CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_OTHER_RECORD, 400);
    if (error instanceof Error && error.message === "LEAD_NOT_FOUND") return badRequest("Lead not found or not accessible");
    if (error instanceof Error && error.message === "OPPORTUNITY_NOT_FOUND") return badRequest("Opportunity not found or not accessible");
    if (error instanceof Error && error.message === "DISPOSITION_ACTIVITY_NOT_FOUND") return badRequest("Activity not found on this lead or opportunity");
    if (error instanceof DispositionInputError) return badRequest(error.userMessage);
    if (error instanceof Error && error.message === "DISPOSITION_SUB_OUTCOME_REQUIRED") return badRequest("Choose a sub-outcome for this outcome.");
    if (error instanceof Error && error.message.startsWith("DISPOSITION_FIELD_REQUIRED:")) {
      return badRequest(`This disposition requires: ${error.message.split(":")[1]}`);
    }
    return serverError("Failed to log call disposition", error);
  }
}
