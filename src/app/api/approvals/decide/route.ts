import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { canUseApprovalInbox, decideApprovalItem, type ApprovalEntityType } from "@/lib/server/approval-inbox";
import { POINTS_REVIEW_NOTE_MAX } from "@/lib/approval-inbox-ui";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { SCHEDULE_CHANGED_MESSAGE } from "@/lib/server/report-schedule-approvals";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";
import { CampaignServiceError } from "@/lib/server/communication-campaigns";
import { CommGateError } from "@/lib/server/comm-gates";
import { campaignErrorResponse } from "@/lib/server/communication-campaigns-http";
import { TemplateCatalogueError } from "@/lib/server/communication-template-catalogue";
import { templateErrorResponse } from "@/lib/server/communication-template-http";

const ENTITY_TYPES: ApprovalEntityType[] = ["PAYOUT", "CAMPAIGN", "TEMPLATE", "EXPORT_REQUEST", "SCORING_MODEL_VERSION", "PARTNER_CHANGE_REQUEST", "POINTS_REVIEW"];

// Workspace admins decide every type. P3 WP-3H: a holder of "Email campaigns: Approve" may decide engine
// campaign approval levels (decideApprovalItem checks the right, the approver rule and self-approval);
// points above the review limit are also decided by somebody above the person (gamification-reviews.ts);
// every other type still needs an admin.
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    if (!canUseApprovalInbox(user)) return forbidden();
    const body = await request.json().catch(() => ({}));
    const { entityType, entityId, decision, comment } = body ?? {};
    if (!ENTITY_TYPES.includes(entityType)) return badRequest("A valid entityType is required");
    if (typeof entityId !== "string" || !entityId) return badRequest("entityId is required");
    if (decision !== "APPROVE" && decision !== "REJECT") return badRequest("decision must be APPROVE or REJECT");
    if (comment !== undefined && comment !== null && (typeof comment !== "string" || comment.length > 1000)) return badRequest("comment must be text of at most 1000 characters");
    const result = await decideApprovalItem(user, entityType, entityId, decision, comment);
    return NextResponse.json(result);
  } catch (error) {
    // Engine campaign refusals (P3 WP-3H): stable codes, no-store.
    if (error instanceof CampaignServiceError || error instanceof CommGateError) return campaignErrorResponse(error, "Failed to record approval decision");
    // Template versions without rendered/sanitized HTML can't be approved (TEMPLATE_HTML_NOT_READY, 409).
    if (error instanceof TemplateCatalogueError && error.code !== "TEMPLATE_NOT_FOUND") return templateErrorResponse(error, "Failed to record approval decision");
    // Legacy campaign refusals (P3 WP-3A): self-approval, engine campaigns, a status changed meanwhile.
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "REPORT_SCHEDULE_CHANGED") return userMessage(SCHEDULE_CHANGED_MESSAGE, 409);
    if (error instanceof Error && error.message === "PAYOUT_REJECTION_NOT_SUPPORTED") return badRequest("Payouts can't be rejected. Put them on hold on the Payout Cycles page instead.");
    if (error instanceof Error && error.message === "SCORING_MODEL_VERSION_REJECTION_NOT_SUPPORTED") return badRequest("A scoring model version can't be rejected. It just stays unused until someone approves it.");
    if (error instanceof Error && error.message === "TEMPLATE_SELF_APPROVAL") return forbidden("You can't approve a template you wrote. Ask another admin to review it.");
    if (error instanceof Error && error.message === "TEMPLATE_APPROVAL_INVALID_TRANSITION") return NextResponse.json({ message: "This template is no longer waiting for approval" }, { status: 409 });
    if (error instanceof Error && error.message === "POINTS_REVIEW_OWN") return forbidden("You can't decide on your own points. Your manager or another admin does that.");
    if (error instanceof Error && error.message === "POINTS_REVIEW_ALREADY_DECIDED") return userMessage("Somebody else has just decided on these points. Reload the page to see what is still waiting.", 409);
    if (error instanceof Error && error.message === "POINTS_REVIEW_NOTE_TOO_LONG") return badRequest(`Keep the reason to ${POINTS_REVIEW_NOTE_MAX} characters or fewer.`);
    if (error instanceof Error && error.message.endsWith("_NOT_FOUND")) return NextResponse.json({ message: "Not found" }, { status: 404 });
    if (error instanceof Error && (error.message.includes("NOT_PENDING") || error.message.startsWith("INVALID_"))) return badRequest(error.message);
    return serverError("Failed to record approval decision", error);
  }
}
