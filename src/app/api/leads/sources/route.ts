import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import { listLeadSourcesForTenant } from "@/lib/server/lead-sources";

// GET /api/leads/sources: the sources in use on the leads this person can see, the most used first.
export async function GET(request: Request) {
  try {
    return NextResponse.json({ sources: await listLeadSourcesForTenant(await requireCurrentUser(request)) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch lead sources", error);
  }
}
