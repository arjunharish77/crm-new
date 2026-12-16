import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { deleteDispositionFieldForTenant, updateDispositionFieldForTenant } from "@/lib/server/dispositions";
import { hasDispositionAdminAccess } from "@/lib/server/disposition-admin";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasDispositionAdminAccess(user)) return forbidden("You don't have permission to manage call outcomes");
    const { id } = await params;
    const body = await request.json().catch(() => null);
    return NextResponse.json(await updateDispositionFieldForTenant(user, id, body ?? {}));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "NAME_REQUIRED") return badRequest("Give the field a name");
    return serverError("Failed to update the outcome field", error);
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasDispositionAdminAccess(user)) return forbidden("You don't have permission to manage call outcomes");
    const { id } = await params;
    await deleteDispositionFieldForTenant(user, id);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to delete the outcome field", error);
  }
}
