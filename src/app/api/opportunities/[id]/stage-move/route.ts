import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getOpportunityForTenant } from "@/lib/server/crm";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { stageMoveQuestions } from "@/lib/server/stage-rules";
import { assertOpportunityRecordsAction } from "@/lib/server/template-access";

// What to ask before this opportunity moves to a stage (?stageId=): the stage's fields it still lacks and the
// reasons to choose from. The move itself is the normal update, which checks the same rules.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    const { id } = await params;
    await assertOpportunityRecordsAction(user, "edit", [id]);
    const opportunity = await getOpportunityForTenant(user, id);
    if (!opportunity) return NextResponse.json({ message: "Opportunity not found" }, { status: 404 });
    const questions = await stageMoveQuestions(user, opportunity, new URL(request.url).searchParams.get("stageId") ?? "");
    return questions ? NextResponse.json(questions) : badRequest("Choose a stage of this opportunity's type.");
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load what the stage asks for", error);
  }
}
