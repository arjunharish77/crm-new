import { reply, siteRoute, withStaff } from "@/lib/server/portals/site-http";
import { endStaffAccess } from "@/lib/server/portals/staff-access";

export const POST = siteRoute(async ({ site }) => { await endStaffAccess(site); return withStaff(reply({ ok: true }), null); }, 60);
