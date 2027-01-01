import { askContactCode, checkContactCode } from "@/lib/server/portals/accounts";
import { jsonBody } from "@/lib/server/portals/body";
import { CODE_COOKIE, cookieOf, SESSION_COOKIE } from "@/lib/server/portals/site";
import { personRoute, reply, withCode } from "@/lib/server/portals/site-http";

/** Another email address or phone number: it counts once its code was typed. */
export const POST = personRoute(async ({ request, site, account, ip }) => {
  const { challenge, channel } = await askContactCode(site, account, (await jsonBody(request, 4096) ?? {}) as Record<string, unknown>, ip);
  return withCode(reply({ sent: true, channel }), challenge);
}, "codes");
export const PUT = personRoute(async ({ request, site, account, ip }) => {
  const body = await jsonBody(request, 4096) as { code?: unknown } | null;
  return withCode(reply({ account: await checkContactCode(site, account, cookieOf(request.headers, CODE_COOKIE), body?.code, cookieOf(request.headers, SESSION_COOKIE), ip) }), null);
}, "codes");
