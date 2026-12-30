import { NextResponse } from "next/server";
import { jsonBody } from "@/lib/server/portals/body";
import { signOut } from "@/lib/server/portals/accounts";
import { endStaffAccess } from "@/lib/server/portals/staff-access";
import { accountForSession, cookieOf, SESSION_COOKIE } from "@/lib/server/portals/site";
import { reply, siteRoute, withSession, withStaff } from "@/lib/server/portals/site-http";

export const POST = siteRoute(async ({ request, site }) => {
  const everywhere = (await jsonBody(request, 1024) as { everywhere?: unknown } | null)?.everywhere === true;
  await signOut(site, cookieOf(request.headers, SESSION_COOKIE), everywhere ? await accountForSession(site, request.headers) : null);
  return withSession(reply({ ok: true }), null);
});
/** The "Sign out" link of a menu. A link on somebody else's page can't do it: browsers say where a request comes from. */
export const GET = siteRoute(async ({ request, site }) => {
  const from = request.headers.get("sec-fetch-site"), home = NextResponse.redirect(`${site.origin}/`, 303);
  home.headers.set("Cache-Control", "no-store");
  if (from === "cross-site") return home;
  // Staff who look at somebody's part leave that; whoever else is signed in here stays signed in.
  if (site.staff) { await endStaffAccess(site); return withStaff(home, null); }
  await signOut(site, cookieOf(request.headers, SESSION_COOKIE));
  return withSession(home, null);
});
