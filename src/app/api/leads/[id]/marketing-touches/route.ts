import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { assertRecordVisibleForUser } from "@/lib/server/crm";
import { notFound, serverError, unauthorized } from "@/lib/server/http";
import { listAttributionTouchesForRecord } from "@/lib/server/marketing-journeys";

// How marketing reached this lead: forms, website visits, journeys and links clicked in messages.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    await assertRecordVisibleForUser(user, "LEAD", id);
    return NextResponse.json(await listAttributionTouchesForRecord(user, "LEAD", id));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return notFound("Lead not found");
    return serverError("Failed to fetch the lead's marketing history", error);
  }
}
