import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { assertCaseLinksVisible, createCaseForTenant, listCasesForTenant, withCreatorAsOwnerIfUnreachable } from "@/lib/repositories/cases-postgres";
import { caseFilters } from "@/lib/server/case-filters";
import { canOpenCase } from "@/lib/server/case-access";
import { maskCaseForUser } from "@/lib/server/record-privacy";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listCasesForTenant(user, caseFilters(new URL(request.url).searchParams)));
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
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service desk is not enabled for this workspace");
    return serverError("Failed to create case", error);
  }
}
