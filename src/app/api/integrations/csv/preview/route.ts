import { NextResponse } from "next/server";
import { requireCurrentUser, requireTenantAdmin } from "@/lib/server/auth";
import { serverError, unauthorized, forbidden } from "@/lib/server/http";
import { readImportBody } from "@/lib/server/import-body";
import { previewImportForTenant } from "@/lib/server/crm";

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const { body, refused } = await readImportBody(request);
    if (refused) return refused;
    const preview = await previewImportForTenant(user, body, { newOptions: true });
    return NextResponse.json(preview);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to preview import", error);
  }
}
