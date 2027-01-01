import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { getRecordFeedForUser } from "@/lib/server/record-feed";

const ENTITIES = { lead: "LEAD", opportunity: "OPPORTUNITY" } as const;

// The Activity tab of a lead or opportunity. Read-only.
export async function GET(request: Request, { params }: { params: Promise<{ entityType: string; entityId: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { entityType, entityId } = await params;
    const entity = ENTITIES[entityType as keyof typeof ENTITIES];
    if (!entity) return badRequest("Unknown record type");
    const url = new URL(request.url);
    const page = await getRecordFeedForUser(user, entity, entityId, {
      cursor: url.searchParams.get("cursor"),
      kind: url.searchParams.get("kind") ?? "all",
      since: url.searchParams.get("since"),
      tickets: true,
      held: true,
    });
    return NextResponse.json(page);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return NextResponse.json({ message: "Record not found" }, { status: 404 });
    return serverError("Failed to load activity", error);
  }
}
