// Communications P1 WP-10, owner decision 2 (P1_PLAN amendment, 2026-12-13): a user whose password
// was set by an administrator (a temporary password) must set their own before normal access.
//
// Enforced on the server, at the one place every session-authenticated request resolves its user
// (resolveUserFromPayload in auth.ts, shared by requireCurrentUser, getCurrentUser and
// getUserFromToken). While "User"."mustChangePassword" is true, only the requests below are let
// through; everything else is refused with PasswordChangeRequiredError (403, code
// PASSWORD_CHANGE_REQUIRED, http.ts) before tenant context is entered. A caller without a request
// to judge (getCurrentUser() with no argument) is refused too: closed by default.
//
// Not affected: sign-in itself (password, then TOTP when enabled, exactly as before: the change
// happens inside a fully authenticated session), sign-out, and impersonation sessions (a platform
// admin helping the user is not the user's own access, and impersonation can't change passwords).

export const PASSWORD_CHANGE_REQUIRED = "PASSWORD_CHANGE_REQUIRED";
export const PASSWORD_CHANGE_REQUIRED_MESSAGE = "Set a new password to continue. Your administrator gave you a temporary one.";

export class PasswordChangeRequiredError extends Error {
  readonly code = PASSWORD_CHANGE_REQUIRED;
  constructor() {
    super(PASSWORD_CHANGE_REQUIRED);
  }
}

export type RequestTarget = { method: string; pathname: string };

// Exact method + path pairs. Kept deliberately small: who am I, the password rule, the change
// itself, sign-out, own sessions, and two-factor enrolment (so a policy that requires TOTP can still
// be met; turning two-factor off is not allowed until the password is changed).
const ALLOWED: Array<{ method: string; path: RegExp }> = [
  { method: "GET", path: /^\/api\/auth\/me$/ },
  { method: "GET", path: /^\/api\/start-up$/ }, // for them only who they are (start-up.ts)
  { method: "GET", path: /^\/api\/auth\/password-policy$/ },
  { method: "POST", path: /^\/api\/auth\/change-password$/ },
  { method: "POST", path: /^\/api\/auth\/logout$/ },
  { method: "GET", path: /^\/api\/sessions$/ },
  { method: "DELETE", path: /^\/api\/sessions\/[^/]+$/ },
  { method: "POST", path: /^\/api\/sessions\/revoke-others$/ },
  { method: "GET", path: /^\/api\/mfa\/status$/ },
  { method: "POST", path: /^\/api\/mfa\/enroll\/(start|confirm)$/ },
];

export function passwordChangeAllowsRequest(target: RequestTarget | null): boolean {
  if (!target) return false;
  const method = target.method.toUpperCase();
  // Normalise only what the router itself treats as the same route; anything odd is refused.
  const pathname = target.pathname.length > 1 ? target.pathname.replace(/\/+$/, "") : target.pathname;
  if (/%2f|%5c|\/\.\.?(\/|$)|\/\//i.test(pathname)) return false;
  return ALLOWED.some((rule) => rule.method === method && rule.path.test(pathname));
}

export function requestTargetOf(request: Request | undefined | null): RequestTarget | null {
  if (!request) return null;
  try {
    return { method: request.method, pathname: new URL(request.url).pathname };
  } catch {
    return null;
  }
}
