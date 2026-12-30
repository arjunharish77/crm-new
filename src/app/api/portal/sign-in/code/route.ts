import { askSignInCode } from "@/lib/server/portals/accounts";
import { jsonBody } from "@/lib/server/portals/body";
import { reply, siteRoute, withCode } from "@/lib/server/portals/site-http";

/** Sends a one-time code. The answer is the same whether the address is known or not. */
export const POST = siteRoute(async ({ request, site, ip }) => {
  const { challenge, channel } = await askSignInCode(site, (await jsonBody(request, 4096) ?? {}) as Record<string, unknown>, ip);
  return withCode(reply({ sent: true, channel }), challenge);
}, 60);
