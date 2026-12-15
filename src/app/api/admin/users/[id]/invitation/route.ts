import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, conflict, forbidden, notFound, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { OnboardingError, resendInvitation, revokeInvitation } from "@/lib/server/user-onboarding";

// WP-10 (LEDGER Q6): resend (POST) or revoke (DELETE) a user's invitation. A resend ends the previous
// link before the new one exists; a revoke ends every unused link. Workspace admins only, same
// tenant scoping as the other admin/users/[id]/* routes; read-only while impersonating (auth.ts).
// The reply never contains the link.
function onboardingError(error: unknown) {
  if (!(error instanceof OnboardingError)) return null;
  switch (error.message) {
    case "USER_NOT_FOUND": return notFound("User not found");
    case "INVITATION_NOT_FOUND": return conflict("This user wasn't invited by email. Use Generate password reset link instead.");
    case "INVITATION_ALREADY_ACCEPTED": return conflict("This user has already set a password.");
    case "INVITATION_USER_INACTIVE": return conflict("Reactivate this user before sending a new invitation.");
    case "INVITATION_NOT_PENDING": return conflict("There is no open invitation to revoke.");
    case "INVITATION_RATE_LIMITED": return tooManyRequests("Too many invitations. Try again later.", 3600);
    default: return null;
  }
}

async function handle(request: Request, params: Promise<{ id: string }>, action: "resend" | "revoke") {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    const { id } = await params;
    if (action === "resend") return NextResponse.json({ invitation: await resendInvitation(admin, id) });
    return NextResponse.json(await revokeInvitation(admin, id));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return onboardingError(error) ?? serverError(action === "resend" ? "Failed to resend the invitation" : "Failed to revoke the invitation", error);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(request, params, "resend");
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(request, params, "revoke");
}
