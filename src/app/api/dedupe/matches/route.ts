import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { createManualDedupeMatchForTenant, listDedupeMatchesForTenant } from "@/lib/server/dedupe";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const url = new URL(request.url);
    const entityType = url.searchParams.get("entityType");
    if (entityType !== "LEAD" && entityType !== "OPPORTUNITY" && entityType !== "CASE") return badRequest("entityType must be LEAD, OPPORTUNITY, or CASE");
    const status = url.searchParams.get("status") as "PENDING" | "MERGED" | "DISMISSED" | null;
    const matches = await listDedupeMatchesForTenant(user, entityType, status ?? undefined);
    return NextResponse.json(matches);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch dedupe matches", error);
  }
}

// Two records an admin picked to merge, without waiting for a scan to find them.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    if (body?.entityType !== "LEAD" && body?.entityType !== "OPPORTUNITY") return badRequest("entityType must be LEAD or OPPORTUNITY");
    if (!Array.isArray(body.recordIds) || body.recordIds.length !== 2 || !body.recordIds.every((id: unknown) => typeof id === "string" && id)) return badRequest("Choose two records to merge");
    return NextResponse.json(await createManualDedupeMatchForTenant(user, body.entityType, body.recordIds));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "SURVIVOR_NOT_IN_MATCH") return badRequest("Choose two different records");
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return badRequest("One of these records has already been merged or deleted");
    return serverError("Failed to prepare the merge", error);
  }
}
