import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";
import { unlockSignInAsAdmin } from "@/lib/server/sign-in-unlock";

// Settings › Users › Unlock: only people of the admin's own workspace. Refused in a support session, like everything
// under /api/admin/users (auth.ts).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    const { id } = await params;
    await unlockSignInAsAdmin(admin, id, admin.tenantId);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "USER_NOT_FOUND") return notFound("This person isn't in the workspace any more.");
    return serverError("Failed to unlock the account", error);
  }
}
