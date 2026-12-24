import { NextResponse } from "next/server";
import { getGovernanceHistoryForTenant } from "@/lib/server/crm";
import { getRecordHistoryForUser, RECORD_HISTORY_TYPES } from "@/lib/server/record-history";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ entityType: string; entityId: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { entityType, entityId } = await params;
    const normalized = entityType.toUpperCase();
    const recordType = RECORD_HISTORY_TYPES.find((type) => type === normalized);
    if (recordType) {
      const cursor = new URL(request.url).searchParams.get("cursor");
      return NextResponse.json(await getRecordHistoryForUser(user, recordType, entityId, cursor));
    }
    const history = await getGovernanceHistoryForTenant(user, entityType, entityId);
    return NextResponse.json(history);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    // The record doesn't exist or this user can't open it: the same answer either way.
    if (error instanceof Error && error.message === "HISTORY_NOT_FOUND") {
      return NextResponse.json({ message: "Record not found" }, { status: 404 });
    }

    return serverError("Failed to fetch governance history", error);
  }
}
