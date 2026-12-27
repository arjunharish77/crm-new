import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";
import { getUsedByForTenant } from "@/lib/server/used-by";
import { DELETABLE_THINGS, type DeletableThing } from "@/lib/used-by";

// What is set up with a team, a playbook, an app …, asked before it is deleted: ?thing=team&id=…
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const search = new URL(request.url).searchParams;
    const thing = search.get("thing") as DeletableThing; const id = search.get("id");
    if (!DELETABLE_THINGS.includes(thing) || !id) return badRequest("Say what to look for");
    return NextResponse.json({ uses: await getUsedByForTenant(user, thing, id) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    if (error instanceof Error && error.message === "THING_NOT_FOUND") return notFound("This doesn't exist any more");
    return serverError("Failed to check what uses this", error);
  }
}
