import { createHash } from "crypto";

// What the sign-in and account routes (api/auth, api/mfa) accept, checked before any other work
// (AUTH-01, audit of January 2027). A password of any length used to reach the password check, which
// copies all of it into memory before it looks at the first 72 bytes; a few very large ones at once
// stopped the server.

/** The whole body of a sign-in or account request. */
export const SIGN_IN_BODY_BYTES = 16 * 1024;
export const MAX_EMAIL_LENGTH = 320;
export const MAX_PASSWORD_LENGTH = 200;
/** One-time codes, backup codes, the setup token and the secrets of reset and invitation links. */
export const MAX_CODE_LENGTH = 200;
/** The short-lived signed tokens that join two steps of a sign-in (they are longer than 200 characters). */
export const MAX_STEP_TOKEN_LENGTH = 1000;

export const PASSWORD_TOO_LONG_MESSAGE = `Use a password of at most ${MAX_PASSWORD_LENGTH} characters.`;

/** One value of the body: its text as it was sent, or empty for anything that isn't text (CQ-04). */
export function textOf(body: unknown, name: string): string {
  const value = (body as Record<string, unknown> | null | undefined)?.[name];
  return typeof value === "string" ? value : "";
}

/** True when a value that was sent is longer than allowed. Nothing sent is not too long. */
export function longerThan(value: unknown, most: number) {
  return value !== null && value !== undefined && String(value).length > most;
}

/**
 * The part of a rate-limit key that stands for an email address: a hash, so what somebody typed never
 * becomes a key (or part of a log line about one), whatever it contains.
 */
export function emailKeyPart(email: string) {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}
