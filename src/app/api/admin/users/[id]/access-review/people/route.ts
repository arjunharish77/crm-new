import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { reviewPeople } from "@/lib/server/access-review";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

type Context = { params: Promise<{ id: string }> };

// The people whose records this person sees, a page at a time (?page=&limit=&q=). Workspace admins only.
export async function GET(request: Request, { params }: Context) {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    const search = new URL(request.url).searchParams;
    return NextResponse.json(await reviewPeople(admin, (await params).id, { page: Number(search.get("page")), limit: Number(search.get("limit")), search: search.get("q") }));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to list the people whose records this person sees", error);
  }
}
