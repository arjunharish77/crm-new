import { jsonBody } from "@/lib/server/portals/body";
import { sendEnquiry } from "@/lib/server/portals/enquiry";
import { openRoute } from "@/lib/server/portals/site-http";

export const POST = openRoute(async ({ request, site, ip }) => sendEnquiry(site, await jsonBody(request, 64 * 1024), ip), 60);
