import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { assertCanLaunchJourneys, assertJourneyPermission, startNeverStartedEnrollments } from "@/lib/server/marketing-journeys";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

// The people a journey took in without starting its steps. Same right as launching it.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    assertJourneyPermission(user, "launch");
    assertCanLaunchJourneys(user);
    const { id } = await params;
    return NextResponse.json(await startNeverStartedEnrollments(user, id));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "UNAUTHORIZED") return unauthorized();
    if (code === "FORBIDDEN" || code === "JOURNEY_LAUNCH_FORBIDDEN") return forbidden();
    if (code === "MARKETING_JOURNEY_NOT_FOUND") return notFound("This journey no longer exists.");
    if (code === "MARKETING_JOURNEY_NOT_ACTIVE") return badRequest("Activate the journey first.");
    if (code === "MARKETING_JOURNEY_AUDIENCE_GONE") return badRequest("The list or view this journey takes its people from isn't there any more. Choose another audience first.");
    return serverError("The steps couldn't be started.", error);
  }
}
