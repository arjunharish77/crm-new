import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { setCaseQueueMembers } from "@/lib/repositories/cases-postgres";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!Array.isArray(body?.userIds)) return badRequest("userIds must be an array");
    return NextResponse.json(await setCaseQueueMembers(user, id, body.userIds));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service desk is not enabled for this workspace");
    return serverError("Failed to update case queue members", error);
  }
}
