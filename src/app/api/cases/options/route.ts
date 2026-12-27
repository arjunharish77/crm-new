import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { listCaseCreateOptions } from "@/lib/repositories/cases-postgres";

// C10: the case dialog's Type and Priority choices, for any internal user (the admin lists at
// /api/case-types and /api/case-priorities stay admin-only).
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listCaseCreateOptions(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service desk is not enabled for this workspace");
    return serverError("Failed to load case options", error);
  }
}
