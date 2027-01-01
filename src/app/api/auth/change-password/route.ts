import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { changeOwnPassword, PasswordPolicyError } from "@/lib/server/password-policy";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { checkedInSession, tooManyWrongTries } from "@/lib/server/session-checks";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { longerThan, MAX_PASSWORD_LENGTH, PASSWORD_TOO_LONG_MESSAGE, SIGN_IN_BODY_BYTES, textOf } from "@/lib/server/sign-in-input";

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
    if (tooLarge) return tooLargeResponse();
    const currentPassword = textOf(body, "currentPassword");
    const newPassword = textOf(body, "newPassword");
    if (!currentPassword || !newPassword) return badRequest("currentPassword and newPassword are required");
    if (longerThan(currentPassword, MAX_PASSWORD_LENGTH) || longerThan(newPassword, MAX_PASSWORD_LENGTH)) return badRequest(PASSWORD_TOO_LONG_MESSAGE);

    await checkedInSession(user, "PASSWORD", "change_password", () => changeOwnPassword(user, currentPassword, newPassword));
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && ["UNAUTHORIZED", "PASSWORD_SUBJECT_UNAVAILABLE"].includes(error.message)) return unauthorized();
    if (error instanceof Error && error.message === "INVALID_CURRENT_PASSWORD") return badRequest("Current password is incorrect");
    if (error instanceof PasswordPolicyError) return badRequest(error.errors.join(", "));
    return tooManyWrongTries(error) ?? serverError("Failed to change password", error);
  }
}
