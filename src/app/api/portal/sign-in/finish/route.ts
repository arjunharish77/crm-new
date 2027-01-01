import { finishSignUp } from "@/lib/server/portals/accounts";
import { jsonBody } from "@/lib/server/portals/body";
import { CODE_COOKIE, cookieOf } from "@/lib/server/portals/site";
import { reply, siteRoute, withSession } from "@/lib/server/portals/site-http";

export const POST = siteRoute(async ({ request, site, ip, userAgent }) => {
  const session = await finishSignUp(site, cookieOf(request.headers, CODE_COOKIE), await jsonBody(request, 16384), { ip, userAgent });
  return withSession(reply({ account: session.account }, 201), session);
}, "sign-in");
