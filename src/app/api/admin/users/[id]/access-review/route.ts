import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { reviewAccess } from "@/lib/server/access-review";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

type Context = { params: Promise<{ id: string }> };

// The access check (Settings > Users & access > Access check): what one person can see and do, as
// the server would decide it now. Workspace admins only; read-only. A person of another workspace
// is a 404.
export async function GET(request: Request, { params }: Context) {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    return NextResponse.json(await reviewAccess(admin, (await params).id));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to work out this person's access", error);
  }
}
