import { NextResponse } from "next/server";
import { passwordRuleForResetToken } from "@/lib/server/password-policy";
import { badRequest, serverError } from "@/lib/server/http";
import { checkRateLimit, connectionFromRequest } from "@/lib/server/rate-limit";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { longerThan, MAX_CODE_LENGTH, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

// WP-10: the invitation page asks whether its link still works and for the workspace's password
// rule. Says nothing else about the account. POST so the token stays out of URLs and logs.
export async function POST(request: Request) {
  const ip = connectionFromRequest(request);
  const throttle = await checkRateLimit({ key: `invitation-check:ip:${ip}`, limit: 30, windowSeconds: 15 * 60 });
  if (!throttle.allowed) return badRequest("Too many attempts. Please try again later.");
  const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
  if (tooLarge) return tooLargeResponse();
  const token = typeof body?.token === "string" ? body.token : "";
  if (!token) return badRequest("token is required");
  if (longerThan(token, MAX_CODE_LENGTH)) return NextResponse.json({ valid: false });
  try {
    const rule = await passwordRuleForResetToken(token, "INVITE");
    return NextResponse.json(rule ? { valid: true, passwordRule: rule } : { valid: false });
  } catch (error) {
    return serverError("Failed to check the invitation link", error);
  }
}
