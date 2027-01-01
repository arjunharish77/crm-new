import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { assertCaseLinksVisible, createCaseForTenant, listCasesForTenant, withCreatorAsOwnerIfUnreachable } from "@/lib/repositories/cases-postgres";
import { caseFilters } from "@/lib/server/case-filters";
import { canOpenCase } from "@/lib/server/case-access";
import { maskCaseForUser } from "@/lib/server/record-privacy";
import { caseCreate } from "@/lib/record-input";
import { route } from "@/lib/server/route";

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

export const POST = route(
  {
    guard: requireInternalUser, body: caseCreate, maxBytes: 1024 * 1024, once: "CASE_CREATE", failed: "Failed to create case",
    onError: (error) => {
      const message = error instanceof Error ? error.message : "";
      if (message === "CASE_SUBJECT_REQUIRED") return badRequest("Case subject is required");
      if (message === "CASE_CONFIG_MISSING") return badRequest("Case type, status, or priority configuration is missing");
      if (message === "CASE_CONFIG_INVALID") return badRequest("Choose a case type and priority from this workspace.");
      if (message === "CASE_LINK_NOT_ACCESSIBLE") return forbidden("You can't link a case to a lead or opportunity you can't open.");
      if (message.startsWith("MODULE_DISABLED")) return forbidden("Service desk is not enabled for this workspace");
    },
  },
  async ({ user, body }) => {
    await assertCaseLinksVisible(user, body);
    const created = await createCaseForTenant(user, await withCreatorAsOwnerIfUnreachable(user, body));
    // Put in a queue or given to someone else, the new case may not be this person's to open.
    return { ...maskCaseForUser(user, created), viewerCanOpen: await canOpenCase(user, created.id) };
  },
);
