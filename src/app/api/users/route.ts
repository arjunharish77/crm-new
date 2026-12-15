import { NextResponse } from "next/server";
import { requireInternalUser, requireTenantAdmin } from "@/lib/server/auth";
import { listTenantUsers } from "@/lib/server/admin";
import { badRequest, conflict, forbidden, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { createUserWithInvitation, createUserWithTemporaryPassword, OnboardingError } from "@/lib/server/user-onboarding";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { validatePasswordStrength } from "@/lib/server/password-policy";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const users = await listTenantUsers(user.tenantId);
    return NextResponse.json(users);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch users", error);
  }
}

// F02 fix (WP03): creating a user sets its initial roleId -- the same privilege-assignment
// surface as PATCH /api/users/[id], just at creation time instead of update time. Tenant Admin
// only, per the confirmed policy (this route's only real caller is the admin Users page's
// invite-user dialog).
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);

    if (!user.tenantId) {
      return forbidden("Tenant context required");
    }

    const body = await request.json().catch(() => null);
    // WP-10 (LEDGER Q6): "Email an invitation" instead of a temporary password. The reply never
    // contains the link; the user receives it by email (when sending is switched on).
    if (body?.sendInvitation === true) {
      if (!body?.name || !body?.email || !body?.roleId) return badRequest("Name, email, and role are required");
      if (body.password) return badRequest("Choose either a temporary password or an invitation, not both");
      // Only the known user fields are taken from the body (user-onboarding.ts pickUserInput).
      const result = await createUserWithInvitation(user, body);
      return NextResponse.json({ ...result.user, invitation: result.invitation });
    }
    if (!body?.name || !body?.email || !body?.password || !body?.roleId) {
      return badRequest("Name, email, password, and role are required");
    }

    // Gap checklist: "password and authentication policy controls" -- strength requirements
    // (SecurityPolicy.minPasswordLength/requireUppercase/etc) were configurable in the admin UI
    // but nothing ever enforced them anywhere, including here at the one place every password
    // in this app originates from.
    const policy = await getEffectiveSecurityPolicy(user.tenantId);
    const strengthErrors = validatePasswordStrength(body.password, policy);
    if (strengthErrors.length) return badRequest(strengthErrors.join(", "));

    // Owner decision 2: an administrator-set password is temporary; the user must set their own at
    // first sign-in (flag set by the server, never taken from the body).
    const created = await createUserWithTemporaryPassword(user, body);
    return NextResponse.json({ ...created, mustChangePassword: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "ROLE_NOT_FOUND_FOR_TENANT") return badRequest("Selected role was not found for this workspace");
    if (error instanceof Error && error.message === "INVALID_USER_STATUS") return badRequest("Select an active or inactive user status");
    if (error instanceof Error && error.message === "TEAM_NOT_FOUND_FOR_TENANT") return badRequest("Selected team was not found for this workspace");
    if (error instanceof Error && error.message === "MANAGER_NOT_FOUND_FOR_TENANT") return badRequest("Selected manager was not found for this workspace");
    if (error instanceof Error && error.message === "PERMISSION_TEMPLATE_NOT_FOUND_FOR_TENANT") return badRequest("Selected permission template was not found for this workspace");
    if (error instanceof Error && error.message === "USER_PHONE_INVALID") return badRequest("Enter a dialable phone number, such as +919876543210 or 9876543210");
    if (error instanceof OnboardingError && error.message === "INVITATION_RATE_LIMITED") return tooManyRequests("Too many invitations. Try again later.", 3600);
    if (error && typeof error === "object" && "code" in error && error.code === "23505") return conflict("A user with this email already exists");
    return serverError("Failed to create user", error);
  }
}
