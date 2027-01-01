import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { badRequest, conflict, forbidden, notFound, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { PeopleActionError, peopleActionSchema, resendInvitationAsPlatformAdmin, resetTwoFactorAsPlatformAdmin, unlockAsPlatformAdmin } from "@/lib/server/platform-people-actions";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { OnboardingError } from "@/lib/server/user-onboarding";

// Super Admin › People: POST { action: "RESEND_INVITATION" | "RESET_TWO_FACTOR" | "UNLOCK", reason }. The answer
// never contains a link, a code or a password.
function known(error: unknown) {
  if (error instanceof PeopleActionError) {
    switch (error.code) {
      case "PERSON_NOT_FOUND": return notFound("This person isn't in a workspace any more.");
      case "PERSON_IS_PLATFORM_ADMIN": return conflict("This person is a Super Admin. Their sign-in can't be changed here.");
      case "WORKSPACE_SUSPENDED": return conflict("The workspace is suspended. Unsuspend it before sending an invitation.");
      case "TWO_FACTOR_NOT_ON": return conflict("Two-factor sign-in isn't on for this person.");
      case "REASON_REQUIRED": return badRequest("Write a reason of 5 to 500 letters.");
    }
  }
  if (error instanceof OnboardingError) {
    switch (error.message) {
      case "USER_NOT_FOUND": return notFound("This person isn't in a workspace any more.");
      case "INVITATION_NOT_FOUND": return conflict("This person wasn't invited by email.");
      case "INVITATION_ALREADY_ACCEPTED": return conflict("This person has already set a password.");
      case "INVITATION_USER_INACTIVE": return conflict("This person is switched off. An admin of the workspace can switch them on under Users.");
      case "INVITATION_RATE_LIMITED": return tooManyRequests("Too many invitations. Try again later.", 3600);
    }
  }
  return null;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request);
    await requireSavedPlatformAdmin(admin);
    const limited = await checkRateLimit({ key: `platform-people-action:${admin.id}`, limit: 30, windowSeconds: 600 });
    if (!limited.allowed) return tooManyRequests("Too many changes. Try again in a few minutes.", limited.resetSeconds);
    const parsed = peopleActionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return badRequest("Write a reason of 5 to 500 letters.");
    const { id } = await params;
    const context = { requestId: request.headers.get("x-request-id"), sourceIp: clientIpFromHeaders(request.headers) };
    if (parsed.data.action === "RESET_TWO_FACTOR") {
      await resetTwoFactorAsPlatformAdmin(admin, id, parsed.data.reason, context);
      return NextResponse.json({ ok: true });
    }
    if (parsed.data.action === "UNLOCK") {
      await unlockAsPlatformAdmin(admin, id, parsed.data.reason, context);
      return NextResponse.json({ ok: true });
    }
    const invitation = await resendInvitationAsPlatformAdmin(admin, id, parsed.data.reason, context);
    return NextResponse.json({ ok: true, delivery: invitation.delivery });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return known(error) ?? serverError("Failed to change this person's sign-in", error);
  }
}
