import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { disableMfa } from "@/lib/server/mfa";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { checkedInSession, tooManyWrongTries } from "@/lib/server/session-checks";
import { longerThan, MAX_CODE_LENGTH, SIGN_IN_BODY_BYTES, textOf } from "@/lib/server/sign-in-input";

// Self-service disable -- requires a live TOTP code or a backup code, not just the current
// session, so a hijacked-but-not-fully-compromised session can't silently strip MFA off an
// account. (Lost your phone AND your backup codes? That's the admin-reset flow instead.)
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
    if (tooLarge) return tooLargeResponse();
    const token = textOf(body, "token");
    if (!token) return badRequest("token is required");
    if (longerThan(token, MAX_CODE_LENGTH)) return badRequest("Invalid code");

    await checkedInSession(user, "CODE", "two_factor_off", () => disableMfa(user, token));
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "MFA_NOT_ENABLED") return badRequest("MFA is not enabled on this account");
    if (error instanceof Error && error.message === "INVALID_MFA_CODE") return badRequest("Invalid code");
    return tooManyWrongTries(error) ?? serverError("Failed to disable MFA", error);
  }
}
