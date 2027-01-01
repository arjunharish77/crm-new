import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { changeOwnPassword, PasswordPolicyError } from "@/lib/server/password-policy";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { longerThan, MAX_PASSWORD_LENGTH, PASSWORD_TOO_LONG_MESSAGE, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
    if (tooLarge) return tooLargeResponse();
    const currentPassword = body?.currentPassword;
    const newPassword = body?.newPassword;
    if (!currentPassword || !newPassword) return badRequest("currentPassword and newPassword are required");
    if (longerThan(currentPassword, MAX_PASSWORD_LENGTH) || longerThan(newPassword, MAX_PASSWORD_LENGTH)) return badRequest(PASSWORD_TOO_LONG_MESSAGE);

    await changeOwnPassword(user, String(currentPassword), String(newPassword));
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && ["UNAUTHORIZED", "PASSWORD_SUBJECT_UNAVAILABLE"].includes(error.message)) return unauthorized();
    if (error instanceof Error && error.message === "INVALID_CURRENT_PASSWORD") return badRequest("Current password is incorrect");
    if (error instanceof PasswordPolicyError) return badRequest(error.errors.join(", "));
    return serverError("Failed to change password", error);
  }
}
