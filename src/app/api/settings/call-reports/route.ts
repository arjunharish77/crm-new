import { NextResponse } from "next/server";
import { CallReportSettingsError } from "@/lib/call-report-settings";
import { requireCurrentUser } from "@/lib/server/auth";
import { getCallReportSettingsForTenant, updateCallReportSettingsForTenant } from "@/lib/server/call-report-settings";
import { hasDispositionAdminAccess } from "@/lib/server/disposition-admin";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";

// Good conversation length, first-response and callback limits, and follow-up day limits per lead
// stage. The reports state these limits to everyone, so everyone in the workspace may read them; only
// workspace admins change them.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    return NextResponse.json(await getCallReportSettingsForTenant(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the follow-up limits", error);
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    if (!hasDispositionAdminAccess(user)) return forbidden("Only workspace admins can change these limits");
    return NextResponse.json(await updateCallReportSettingsForTenant(user, await request.json().catch(() => null)));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof CallReportSettingsError) return NextResponse.json({ code: "USER_MESSAGE", message: error.userMessage }, { status: 400 });
    return serverError("Failed to save the follow-up limits", error);
  }
}
