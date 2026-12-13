import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";
import { issueSessionForUser } from "@/lib/server/login-flow";
import { revokeSession } from "@/lib/server/sessions";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// F06 fix (WP05): replaces the previous client-side "stop impersonation" mechanism, which
// stashed the platform admin's own raw session token in sessionStorage and reapplied it
// directly -- a session token sitting in sessionStorage is exactly as XSS-exposed as one in a
// JS-readable cookie, and the token itself was never actually invalidated, just reused. This
// issues the admin a genuinely NEW session (via the same issueSessionForUser flow login uses)
// server-side, using the impersonation session's own `impersonatedBy` reference to know who to
// return to, and revokes the impersonation session so it can't be reused afterward.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.isImpersonating || !user.impersonatedBy) {
      return badRequest("Not currently impersonating");
    }

    const admin = await getCurrentUserById(user.impersonatedBy);
    if (!admin) return forbidden("The original admin account no longer exists");

    // B21: ending the impersonation session and its platform audit row commit together, before
    // the admin's own session is issued. A session already ended elsewhere has nothing to record.
    // An admin whose platform membership was removed meanwhile still gets the session ended.
    if (user.sessionId) {
      const sessionId = user.sessionId;
      const end = async () => {
        if (!admin.isPlatformAdmin || !user.tenantId) return revokeSession(user.id, sessionId, admin.id, "IMPERSONATION_EXIT");
        await withPlatformAdminTransaction(admin, { tenantId: user.tenantId }, async (tx) => {
          await revokeSession(user.id, sessionId, admin.id, "IMPERSONATION_EXIT", tx);
          await writePlatformAuditRow(tx, {
            actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "IMPERSONATION_ENDED",
            target: { type: "USER", id: user.id, tenantId: user.tenantId }, after: { userId: user.id, sessionId }, channel: "HTTP",
          });
        });
      };
      try {
        await end();
      } catch (error) {
        if (!(error instanceof Error && error.message === "SESSION_NOT_FOUND")) throw error;
      }
    }

    const { accessToken, expiresInSeconds } = await issueSessionForUser(admin, {
      isPlatformAdmin: admin.isPlatformAdmin,
      platformAdminId: admin.platformAdminId,
      userAgent: request.headers.get("user-agent"),
      ipAddress: null,
    });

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
    response.cookies.set("token", accessToken, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: expiresInSeconds,
    });
    return response;
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to exit impersonation", error);
  }
}
