import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { createDispositionFieldForTenant, listDispositionFieldsForTenant } from "@/lib/server/dispositions";
import { hasDispositionAdminAccess } from "@/lib/server/disposition-admin";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// Fields added to the Disposition form (16 Dec 2026). Everyone who logs outcomes reads them; admins manage them.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await listDispositionFieldsForTenant(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load outcome fields", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasDispositionAdminAccess(user)) return forbidden("You don't have permission to manage call outcomes");
    const body = await request.json().catch(() => null);
    return NextResponse.json(await createDispositionFieldForTenant(user, body ?? {}));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "NAME_REQUIRED") return badRequest("Give the field a name");
    return serverError("Failed to add the outcome field", error);
  }
}
