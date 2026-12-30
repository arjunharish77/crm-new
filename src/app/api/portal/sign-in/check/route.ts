import { checkSignInCode } from "@/lib/server/portals/accounts";
import { jsonBody } from "@/lib/server/portals/body";
import { CODE_COOKIE, cookieOf } from "@/lib/server/portals/site";
import { reply, siteRoute, withSession } from "@/lib/server/portals/site-http";

export const POST = siteRoute(async ({ request, site, ip, userAgent }) => {
  const body = await jsonBody(request, 4096) as { code?: unknown } | null;
  const result = await checkSignInCode(site, cookieOf(request.headers, CODE_COOKIE), body?.code, { ip, userAgent });
  return "signedIn" in result ? withSession(reply({ account: result.signedIn.account }), result.signedIn) : reply(result);
}, 60);
