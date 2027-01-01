import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { startMfaEnrollment } from "@/lib/server/mfa";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { badRequest, conflict, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { longerThan, MAX_PASSWORD_LENGTH, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

// Step 1 of self-service two-factor set-up: needs the current password and is refused while
// two-factor is on. Safe to repeat while it's off: a re-call replaces the pending secret;
// mfaEnabled stays false until confirm/route.ts proves it.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const limit = await checkRateLimit({ key: `mfa-enroll-start:${user.id}`, limit: 5, windowSeconds: 15 * 60 });
    if (!limit.allowed) return tooManyRequests("Too many attempts. Try again in a few minutes.", limit.resetSeconds);
    const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
    if (tooLarge) return tooLargeResponse();
    const currentPassword = typeof body?.currentPassword === "string" ? body.currentPassword : "";
    if (!currentPassword) return badRequest("Enter your current password");
    if (longerThan(currentPassword, MAX_PASSWORD_LENGTH)) return badRequest("Your current password is wrong");
    const result = await startMfaEnrollment(user, user.email, currentPassword);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "INVALID_CURRENT_PASSWORD") return badRequest("Your current password is wrong");
    if (error instanceof Error && error.message === "MFA_ALREADY_ENABLED") return conflict("Two-factor is already on. To move it to a new phone, turn it off first with a code from your current app, then set it up again.");
    return serverError("Failed to start MFA enrollment", error);
  }
}
