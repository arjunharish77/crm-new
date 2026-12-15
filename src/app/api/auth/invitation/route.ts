import { NextResponse } from "next/server";
import { acceptInvitationWithToken, PasswordPolicyError } from "@/lib/server/password-policy";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { checkRateLimit, clientIpFromRequest } from "@/lib/server/rate-limit";

// WP-10 (LEDGER Q6): public (no session). The invitation link's token is the credential: it sets
// the user's first password once, with the same rules as a reset link (hash lookup, one-time use
// under the user lock, workspace password policy, other links ended). The token arrives in the
// body (the link keeps it in the URL fragment), so it never appears in a URL or an access log.
// No automatic sign-in afterwards: the user signs in normally, two-factor included.
export async function POST(request: Request) {
  const ip = clientIpFromRequest(request);
  const throttle = await checkRateLimit({ key: `invitation-accept:ip:${ip}`, limit: 10, windowSeconds: 15 * 60 });
  if (!throttle.allowed) return badRequest("Too many attempts. Please try again later.");

  const body = await request.json().catch(() => null);
  const token = typeof body?.token === "string" ? body.token : "";
  const newPassword = typeof body?.newPassword === "string" ? body.newPassword : "";
  if (!token || !newPassword) return badRequest("token and newPassword are required");

  try {
    await acceptInvitationWithToken(token, newPassword);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && ["INVALID_OR_EXPIRED_TOKEN", "PASSWORD_SUBJECT_UNAVAILABLE"].includes(error.message)) return unauthorized("This invitation link is invalid or has expired");
    if (error instanceof PasswordPolicyError) return badRequest(error.errors.join(", "));
    return serverError("Failed to accept the invitation", error);
  }
}
