import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { SIGN_IN_VIEWS, activityRange, type SignInView } from "@/lib/security-activity";
import { listSignInActivity } from "@/lib/server/sign-in-activity";

// Settings > Security & compliance > Sign-in activity: one page of the list. Workspace admins only,
// read-only. Only this workspace's own accounts are ever in the answer (see sign-in-activity.ts).
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const params = new URL(request.url).searchParams;
    const asked = params.get("view");
    const view: SignInView = SIGN_IN_VIEWS.some((option) => option.value === asked) ? (asked as SignInView) : "failed";
    const page = await listSignInActivity(
      user,
      activityRange({ from: params.get("from"), before: params.get("before") }),
      { view, reason: params.get("reason") || null, userId: params.get("person") || null },
      { page: params.get("page"), pageSize: params.get("limit") },
    );
    return NextResponse.json(page, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to load sign-in activity", error);
  }
}
