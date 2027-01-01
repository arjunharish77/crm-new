import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { lockedInWorkspace } from "@/lib/server/sign-in-locks";
import { listUserAccessStatus } from "@/lib/server/user-onboarding";
import { invitationEmailAvailable } from "@/lib/server/comm-platform-producer";

// WP-10: what Settings › Users shows admins next to each user: a pending required password change
// (owner decision 2) and the latest invitation (LEDGER Q6) with its delivery state. Workspace
// admins only; never a token or a link. `invitationEmail` says whether a new invitation would be
// emailed now (PLATFORM_INVITATION_EMAIL). `locks`: who can't sign in at some place at present, and until when.
export async function GET(request: Request) {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    const [users, policy] = await Promise.all([listUserAccessStatus(admin), getEffectiveSecurityPolicy(admin.tenantId)]);
    // Only a help on the page: without it the rest is still shown.
    const locks = await lockedInWorkspace(admin.tenantId, policy.lockoutDurationMinutes).catch(() => []);
    return NextResponse.json({ invitationEmail: invitationEmailAvailable() ? "ON" : "OFF", users, locks });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to load user access status", error);
  }
}
