import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { reorderDispositionFieldsForTenant } from "@/lib/server/dispositions";
import { hasDispositionAdminAccess } from "@/lib/server/disposition-admin";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function PUT(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasDispositionAdminAccess(user)) return forbidden("You don't have permission to manage call outcomes");
    const body = await request.json().catch(() => null);
    if (!Array.isArray(body?.ids)) return badRequest("ids are required");
    await reorderDispositionFieldsForTenant(user, body.ids.map(String));
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to reorder outcome fields", error);
  }
}
