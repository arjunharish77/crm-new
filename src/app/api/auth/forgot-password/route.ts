import { redactForLog } from "@/lib/log-redaction";
import { NextResponse } from "next/server";
import { badRequest } from "@/lib/server/http";
import { checkRateLimit, connectionFromRequest } from "@/lib/server/rate-limit";
import { requestPasswordResetByEmail } from "@/lib/server/password-policy";
// WP-12A (G-3): with PLATFORM_AUTH_EMAIL_ROUTE=intent an SES-routed reset needs no SMTP account.
import { passwordResetAvailable, passwordResetMayRun } from "@/lib/server/comm-platform-producer";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { emailKeyPart, MAX_EMAIL_LENGTH, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

// "Forgot password?" (decision 16). Public. The sign-in page asks whether it's available (the
// platform can send email); POST always gives the same answer, whether or not the email
// belongs to an account, and the email is sent after the reply.
export async function GET() {
  return NextResponse.json({ available: await passwordResetAvailable() });
}

export async function POST(request: Request) {
  const ip = connectionFromRequest(request);
  // A whole office asks from one address (AUTH-05); each email address still gets three links an hour at most.
  const byIp = await checkRateLimit({ key: `forgot-password:ip:${ip}`, limit: 20, windowSeconds: 15 * 60 });
  if (!byIp.allowed) return NextResponse.json({ message: "Too many requests. Try again in a few minutes." }, { status: 429 });
  const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
  if (tooLarge) return tooLargeResponse();
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  if (!email || !email.includes("@") || email.length > MAX_EMAIL_LENGTH) return badRequest("Enter your email address");
  const byEmail = await checkRateLimit({ key: `forgot-password:email:${emailKeyPart(email)}`, limit: 3, windowSeconds: 60 * 60 });
  if (byEmail.allowed && passwordResetMayRun()) {
    // Not awaited: the reply mustn't take longer when the account exists.
    void requestPasswordResetByEmail(email).catch((error) => {
      console.error("[forgot-password] reset email failed", redactForLog(error instanceof Error ? error.message : "unknown error"));
    });
  }
  return NextResponse.json({ ok: true, message: "If an account uses that email, we've sent it a link to reset the password. The link works for an hour." });
}
