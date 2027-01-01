import { jsonBody } from "@/lib/server/portals/body";
import { reply, siteRoute, withStaff } from "@/lib/server/portals/site-http";
import { openStaffAccess } from "@/lib/server/portals/staff-access";

/** A staff member arrives from the CRM: their own session here, next to whatever this browser is signed in with. */
export const POST = siteRoute(async ({ request, site }) => {
  const { token, minutes, to } = await openStaffAccess(site, await jsonBody(request, 1024));
  return withStaff(reply({ to }), { token, minutes });
}, "sign-in");
