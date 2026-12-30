import { NextResponse } from "next/server";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import {
  getOpportunityForTenant,
  deleteOpportunityForTenant,
  updateOpportunityForTenant,
} from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { portalLinkOf } from "@/lib/server/portals/record-link";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { assertOpportunityRecordsAction, assertTypedAction } from "@/lib/server/template-access";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    const { id } = await params;
    const opportunity = await getOpportunityForTenant(user, id);

    if (!opportunity) {
      return NextResponse.json(null, { status: 404 });
    }

    return NextResponse.json({ ...opportunity, portalSubmission: await portalLinkOf(user, { opportunityId: id }) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to fetch opportunity", error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const payload = await request.json().catch(() => null);
    const { id } = await params;
    // Permission template actions: Edit for its type (and Create for a new type it moves to).
    await assertOpportunityRecordsAction(user, "edit", [id]);
    if (payload?.opportunityTypeId) await assertTypedAction(user, "opportunities", "create", [payload.opportunityTypeId]);

    const opportunity = await updateOpportunityForTenant(user, id, payload ?? {}, { stageRules: true });
    if (!opportunity) return NextResponse.json(null, { status: 404 });
    return NextResponse.json(opportunity);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) {
      return badRequest("Opportunities is not enabled for this workspace");
    }

    return serverError("Failed to update opportunity", error);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(_request);
    const { id } = await params;
    await assertOpportunityRecordsAction(user, "delete", [id]);
    await deleteOpportunityForTenant(user, id);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message === "OPPORTUNITY_NOT_FOUND") {
      return NextResponse.json({ message: "Opportunity not found" }, { status: 404 });
    }
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) {
      return badRequest("Opportunities is not enabled for this workspace");
    }
    // Commission entries keep their opportunity, so it can't be deleted while they point at it
    // (was a 500). Its tasks and notes go to the recycle bin with it.
    if ((error as { code?: string })?.code === "23503") {
      return NextResponse.json({ message: "This opportunity is still linked to commission entries, so it can't be deleted." }, { status: 409 });
    }

    return serverError("Failed to delete opportunity", error);
  }
}
