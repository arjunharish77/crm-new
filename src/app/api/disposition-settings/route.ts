import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getDispositionSettingsForTenant, updateDispositionSettingsForTenant } from "@/lib/server/dispositions";
import { hasDispositionAdminAccess } from "@/lib/server/disposition-admin";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";

// The workspace switch: outcomes update lead status, opportunity stage and mapped fields (16 Dec 2026).
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await getDispositionSettingsForTenant(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load outcome settings", error);
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasDispositionAdminAccess(user)) return forbidden("You don't have permission to manage call outcomes");
    const body = await request.json().catch(() => null);
    return NextResponse.json(await updateDispositionSettingsForTenant(user, body ?? {}));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to save outcome settings", error);
  }
}
