import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { whySeesPerson, whySeesRecord } from "@/lib/server/access-review";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

type Context = { params: Promise<{ id: string }> };

// "Can this person see that person's records?" (?person=<user id>) or "Can they open this record?"
// (?lead=<id> or ?opportunity=<id>): yes or no, with the rule that decides it. Workspace admins only.
export async function GET(request: Request, { params }: Context) {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    const search = new URL(request.url).searchParams;
    const { id } = await params;
    const [person, lead, opportunity] = [search.get("person"), search.get("lead"), search.get("opportunity")];
    if (person) return NextResponse.json(await whySeesPerson(admin, id, person));
    if (lead) return NextResponse.json(await whySeesRecord(admin, id, "lead", lead));
    if (opportunity) return NextResponse.json(await whySeesRecord(admin, id, "opportunity", opportunity));
    return badRequest("Choose a person or a record");
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to answer the question", error);
  }
}
