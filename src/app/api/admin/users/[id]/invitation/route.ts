import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, conflict, notFound, tooManyRequests } from "@/lib/server/http";
import { Answered, route } from "@/lib/server/route";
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

async function guard(request: Request) {
  const admin = await requireTenantAdmin(request);
  if (!admin.tenantId) throw new Answered(badRequest("A tenant context is required"));
  return admin;
}

export const POST = route({ guard, params: ["id"], failed: "Failed to resend the invitation", onError: onboardingError }, async ({ user, params }) => ({ invitation: await resendInvitation(user, params.id) }));

export const DELETE = route({ guard, params: ["id"], failed: "Failed to revoke the invitation", onError: onboardingError }, ({ user, params }) => revokeInvitation(user, params.id));
