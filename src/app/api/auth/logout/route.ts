import { NextResponse } from "next/server";
import { getCurrentUserForSignOut } from "@/lib/server/auth";
import { endAlerts } from "@/lib/server/push/sealed";
import { revokeSession } from "@/lib/server/sessions";
import { readJsonAtMost } from "@/lib/server/read-at-most";
import { SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

const alertsDevice = async (request: Request): Promise<string | null> => {
  const id = await readJsonAtMost(request, SIGN_IN_BODY_BYTES).then(({ body }) => body?.alertsDevice, () => null);
  return typeof id === "string" && id.length <= 100 ? id : null;
};

// F06/F05 fix (WP05): this only ever cleared the browser's cookie -- the underlying UserSession
// row (and the JWT's own validity, since it carries no other revocation check besides that row)
// stayed live until its natural 7-day expiry. A copied/leaked token would keep working after
// "logout" until it expired on its own. Now revokes the actual session server-side too.
export async function POST(request: Request) {
  const user = await getCurrentUserForSignOut(request).catch(() => null);
  if (user?.sessionId) {
    await revokeSession(user.id, user.sessionId, user.id, "USER_LOGOUT").catch(() => undefined);
    // This device gets no more alerts. The browser names it, because it may have been switched on from an earlier sign-in.
    if (user.tenantId && !user.isImpersonating) await endAlerts(user.id, { session: user.sessionId, deviceId: await alertsDevice(request) });
  }

  const response = NextResponse.json({ success: true });
  response.cookies.set("token", "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: new Date(0),
  });
  return response;
}
