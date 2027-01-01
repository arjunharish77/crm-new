import { jsonBody } from "@/lib/server/portals/body";
import { reply, siteRoute, withSession } from "@/lib/server/portals/site-http";
import { signInWithLink } from "@/lib/server/portals/staff-access";

/** The button on the page behind a sign-in link. The secret travels in the body, never in an address. */
export const POST = siteRoute(async ({ request, site, ip, userAgent }) => {
  const result = await signInWithLink(site, await jsonBody(request, 4096), { ip, userAgent });
  return "signedIn" in result ? withSession(reply({ account: result.signedIn.account }), result.signedIn) : reply(result);
}, "sign-in");
