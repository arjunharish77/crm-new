import { NextResponse } from "next/server";
import { requireCurrentUser, requireTenantAdmin } from "@/lib/server/auth";
import { serverError, unauthorized, forbidden } from "@/lib/server/http";
import { readImportBody } from "@/lib/server/import-body";
import { listImportJobsForTenant, queueImportForTenant } from "@/lib/server/crm";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const jobs = await listImportJobsForTenant(user);
    return NextResponse.json(jobs);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch import jobs", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const { body, refused } = await readImportBody(request);
    if (refused) return refused;
    const job = await queueImportForTenant(user, body);
    return NextResponse.json(job);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to queue import", error);
  }
}
