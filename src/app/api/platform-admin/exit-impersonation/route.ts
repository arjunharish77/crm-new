import { NextResponse } from "next/server";
import { requireCurrentUser, signAuthToken } from "@/lib/server/auth";
import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { verifyMfaLoginCode } from "@/lib/server/mfa";
import { recordAccountSecurityEvent } from "@/lib/server/password-policy";
import { isPlatformAdminMfaPending } from "@/lib/server/platform-admin-mfa";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { countSessionCheck, TooManyWrongTriesError } from "@/lib/server/session-checks";
import { ownSessionToReturnTo, revokeSession } from "@/lib/server/sessions";
import { longerThan, MAX_CODE_LENGTH, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";

const OWN_SESSION_ENDED = "Your own session ended while you were visiting. Sign in again.";
const WRONG_CODE = "That code isn't right. Check it and try again.";
const TOO_MANY_WRONG_CODES = "Too many wrong codes. The visit has ended. Sign in again.";
const COOKIE = { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" } as const;

// Five wrong codes in one visit, then it ends (a support session lasts four hours at most). Starting visit after visit
// doesn't give five more tries each time: a wrong one also counts with the admin's other wrong codes in a session
// (session-checks.ts). Both are counted before the code is checked; a right one is given back there.
const visitCount = (supportSessionId: string | null) => ({ key: `support-exit-code:session:${supportSessionId ?? "none"}`, limit: 5, windowSeconds: 4 * 60 * 60 });

// Leaving a support ("sign in as") session (audit Jan 2027, AUTH-03).
//
// It puts the platform admin back on the session they started the visit from, and on nothing else. The
// support session's signed token names that session (`impersonatorSid`, set when the visit starts). It is
// used again only while it is still good (it exists, is not revoked, expired or idle for too long,
// belongs to the same admin, and the admin's account is still active and still a platform admin), and
// only with a two-factor code of that admin (owner decision, 1 Jan 2027). Anything that can act inside a
// support session can call this route: a script in a page the admin opens while visiting, or a copied
// cookie. Neither has the admin's code. A remembered browser does not stand in for it.
//
// The body is `{ code }` or `{ endVisit: true }`. The answers, all of them 200:
//   { codeNeeded: true }            no code was sent: the visit goes on and nothing changes;
//   { codeNeeded: true, message }   a wrong code: the visit goes on, the try is counted and written to the
//                                   platform audit log (mfa.ts); neither says anything about the admin;
//   { user }                        a right code: the support session is ended, the cookie is the admin's own
//                                   session again;
//   { signedOut: true, message? }   the support session is ended and the cookie cleared; the browser goes to
//                                   the sign-in page. When the admin's own session is not good any more (no
//                                   code is asked then), after too many wrong codes, or because the admin chose
//                                   "End visit and sign in again" (`endVisit`), which needs no code.
// This route never makes a session. It used to issue a new 7-day platform-admin session to whoever the
// token named.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.isImpersonating || !user.impersonatedBy) {
      return badRequest("Not currently impersonating");
    }
    const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
    if (tooLarge) return tooLargeResponse();
    const endVisit = body?.endVisit === true;
    const sent = typeof body?.code === "string" || typeof body?.code === "number" ? String(body.code) : "";
    // As typed: the sign-in page takes the spaces out too, and backup codes are written in capitals.
    const code = longerThan(sent, MAX_CODE_LENGTH) ? sent : sent.replace(/\s/g, "").toUpperCase();

    const adminId = user.impersonatedBy;
    const sourceIp = clientIpFromHeaders(request.headers);

    const admin = await getCurrentUserById(adminId);
    const stillAdmin = !!admin && !admin.deletedAt && (admin.status ?? "ACTIVE") === "ACTIVE" && !!admin.isPlatformAdmin && !isPlatformAdminMfaPending(admin);
    const own = admin && stillAdmin ? await ownSessionToReturnTo(admin.id, user.impersonatorSessionId) : null;

    // B21: ending the support session and its platform audit row commit together, before the
    // admin gets their own session back. A session already ended elsewhere has nothing to record.
    // An admin whose platform membership was removed meanwhile still gets the session ended.
    const endSupportSession = async (how: { backToOwnSession: boolean; ended?: string }) => {
      if (!user.sessionId) return;
      const sessionId = user.sessionId;
      const end = async () => {
        // In the visited person's workspace: looking the admin up has left it.
        if (!admin?.isPlatformAdmin || !user.tenantId) return runWithTenantContext(
          { tenantId: user.tenantId, userId: user.id, roleId: null, requestId: getTenantContext()?.requestId ?? null },
          () => revokeSession(user.id, sessionId, adminId, "IMPERSONATION_EXIT"));
        await withPlatformAdminTransaction(admin, { tenantId: user.tenantId }, async (tx) => {
          await revokeSession(user.id, sessionId, admin.id, "IMPERSONATION_EXIT", tx);
          await writePlatformAuditRow(tx, {
            actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "IMPERSONATION_ENDED",
            target: { type: "USER", id: user.id, tenantId: user.tenantId }, after: { userId: user.id, sessionId },
            metadata: how, sourceIp, channel: "HTTP",
          });
        });
      };
      try {
        await end();
      } catch (error) {
        if (!(error instanceof Error && error.message === "SESSION_NOT_FOUND")) throw error;
      }
    };
    /** The visit ends with nobody signed in: the browser goes to the sign-in page. */
    const toSignIn = async (ended: string, message?: string) => {
      await endSupportSession({ backToOwnSession: false, ended });
      const response = NextResponse.json({ signedOut: true, ...(message ? { message } : {}) });
      response.cookies.set("token", "", { ...COOKIE, expires: new Date(0) });
      return response;
    };

    // The way out that needs no code. It gives nothing but the sign-in page, so a code sent with it is not looked at.
    if (endVisit) return toSignIn("WITHOUT_CODE");
    // No code can bring back a session that has ended, so none is asked for.
    if (!admin || !own) return toSignIn("OWN_SESSION_ENDED", OWN_SESSION_ENDED);
    if (!code) return NextResponse.json({ codeNeeded: true });

    // The admin's own account, never the visited person's, and outside the visited workspace: the check
    // runs as it does at sign-in, where nobody is signed in yet. It takes a code once (mfa.ts claims its
    // time step, or marks the backup code used) and writes each try to the platform audit log.
    const account = { id: admin.id, tenantId: admin.tenantId as string | null };
    const event = { sourceIp, metadata: { supportSessionId: user.sessionId } };
    const ofVisit = await checkRateLimit(visitCount(user.sessionId));
    const ofAdmin = await countSessionCheck(account, "CODE", event).catch((error) => { if (error instanceof TooManyWrongTriesError) return null; throw error; });
    if (!ofVisit.allowed || !ofAdmin) {
      await ofAdmin?.right();
      return toSignIn("TOO_MANY_WRONG_CODES", TOO_MANY_WRONG_CODES);
    }
    let valid = false;
    if (longerThan(code, MAX_CODE_LENGTH)) await recordAccountSecurityEvent(account, "MFA_VERIFICATION_FAILED", { ...event, outcome: "DENIED" });
    else {
      valid = (await runWithTenantContext(
        { tenantId: account.tenantId, userId: admin.id, roleId: null, requestId: getTenantContext()?.requestId ?? null },
        () => verifyMfaLoginCode(account, code, event),
      ).catch(async (error) => { await ofAdmin.right(); throw error; })).valid;
    }
    if (!valid) {
      const lastOfAdmin = await ofAdmin.wrong();
      if (lastOfAdmin || ofVisit.remaining <= 0) return toSignIn("TOO_MANY_WRONG_CODES", TOO_MANY_WRONG_CODES);
      return NextResponse.json({ codeNeeded: true, message: WRONG_CODE });
    }

    await ofAdmin.right();
    await endSupportSession({ backToOwnSession: true });

    // The same session row as before the visit: a token for it that ends when that session does.
    const expiresInSeconds = Math.max(1, Math.floor((new Date(own.expiresAt).getTime() - Date.now()) / 1000));
    const accessToken = await signAuthToken({
      sub: admin.id,
      email: admin.email,
      name: admin.name,
      tenantId: admin.tenantId,
      roleId: admin.roleId,
      isPlatformAdmin: admin.isPlatformAdmin,
      platformAdminId: admin.platformAdminId,
      sid: own.id,
    }, { expiresIn: expiresInSeconds });

    const response = NextResponse.json({
      user: {
        id: admin.id,
        email: admin.email,
        name: admin.name,
        tenantId: admin.tenantId,
        roleId: admin.roleId,
        isPlatformAdmin: admin.isPlatformAdmin,
        platformAdminId: admin.platformAdminId,
      },
    });
    response.cookies.set("token", accessToken, { ...COOKIE, maxAge: expiresInSeconds });
    return response;
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to exit impersonation", error);
  }
}
