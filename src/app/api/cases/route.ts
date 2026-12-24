import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { assertCaseLinksVisible, createCaseForTenant, listCasesForTenant, withCreatorAsOwnerIfUnreachable } from "@/lib/repositories/cases-postgres";
import { canOpenCase } from "@/lib/server/case-access";
import { maskCaseForUser } from "@/lib/server/record-privacy";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const { searchParams } = new URL(request.url);
    // ?sort=<column>&dir=asc|desc over a fixed list of columns, as on the leads list.
    const sortId = searchParams.get("sort");
    const result = await listCasesForTenant(user, {
      statusId: searchParams.get("statusId"),
      priorityId: searchParams.get("priorityId"),
      queueId: searchParams.get("queueId"),
      ownerId: searchParams.get("ownerId"),
      typeId: searchParams.get("typeId"),
      teamId: searchParams.get("teamId"),
      state: searchParams.get("state"),
      createdFrom: searchParams.get("from"),
      createdTo: searchParams.get("to"),
      leadId: searchParams.get("leadId"),
      opportunityId: searchParams.get("opportunityId"),
      q: searchParams.get("q"),
      sort: sortId ? { id: sortId, desc: searchParams.get("dir") !== "asc" } : null,
      page: searchParams.get("page") ? Number(searchParams.get("page")) : undefined,
      limit: searchParams.get("limit") ? Number(searchParams.get("limit")) : undefined,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch cases", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const body = await request.json().catch(() => null);
    if (!body?.subject) return badRequest("Case subject is required");
    await assertCaseLinksVisible(user, body);
    const created = await createCaseForTenant(user, await withCreatorAsOwnerIfUnreachable(user, body));
    // Put in a queue or given to someone else, the new case may not be this person's to open.
    return NextResponse.json({ ...maskCaseForUser(user, created), viewerCanOpen: await canOpenCase(user, created.id) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "CASE_SUBJECT_REQUIRED") return badRequest("Case subject is required");
    if (error instanceof Error && error.message === "CASE_CONFIG_MISSING") return badRequest("Case type, status, or priority configuration is missing");
    if (error instanceof Error && error.message === "CASE_CONFIG_INVALID") return badRequest("Choose a case type and priority from this workspace.");
    if (error instanceof Error && error.message === "CASE_LINK_NOT_ACCESSIBLE") return forbidden("You can't link a case to a lead or opportunity you can't open.");
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service Desk module is disabled for this tenant");
    return serverError("Failed to create case", error);
  }
}
